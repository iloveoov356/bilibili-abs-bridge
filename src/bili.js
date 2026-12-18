/**
 * Bilibili 接口适配与数据处理模块
 * 负责 Wbi 签名、合集/系列/收藏夹/单视频（含多分 P）抓取、自定义排序过滤、
 * DASH 纯音频流优选及音频直链 30 分钟内存缓存。
 */
import crypto from 'node:crypto';

export const BILI_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const BILI_REFERER = 'https://www.bilibili.com';

// B 站 Wbi 签名官方固定混淆索引表（用于对 imgKey + subKey 重排并截取前 32 位）
const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

// DASH 纯音频流优先级：192K AAC -> 132K AAC -> 64K AAC
// 显式排除杜比全景声 (30250) 与无损 FLAC (30251)，确保 iOS 原生 AVPlayer 免转码兼容
const PREFERRED_AUDIO_IDS = [30280, 30232, 30216];
const EXCLUDED_AUDIO_IDS = new Set([30250, 30251]);

const AUDIO_URL_TTL_MS = 30 * 60 * 1000; // 音频直链内存缓存 30 分钟（B 站直链一般 1~2 小时过期）
const WBI_KEY_TTL_MS = 60 * 60 * 1000;   // Wbi 密钥缓存 1 小时

const audioUrlCache = new Map();
let wbiKeyCache = null;

/**
 * 清空模块内的 Wbi 密钥与音频直链内存缓存（用于热重载或单元测试隔离）
 */
export function clearBiliCaches() {
  audioUrlCache.clear();
  wbiKeyCache = null;
}

/**
 * 构造访问 B 站接口与 CDN 所需的标准请求头（必须携带 Referer 避免 403）
 */
export function buildBiliHeaders(cookie = '', extraHeaders = {}) {
  const headers = {
    'User-Agent': BILI_USER_AGENT,
    Referer: BILI_REFERER,
    Origin: BILI_REFERER,
    ...extraHeaders,
  };
  if (cookie) {
    headers.Cookie = cookie;
  }
  return headers;
}

/**
 * 按 MIXIN_KEY_ENC_TAB 对 imgKey + subKey 进行混淆重排，返回前 32 位 mixinKey
 */
export function getMixinKey(orig) {
  return MIXIN_KEY_ENC_TAB.map((idx) => orig[idx] || '')
    .join('')
    .slice(0, 32);
}

/**
 * 为请求参数生成 B 站 Wbi 签名（追加 wts 与 w_rid），返回 URL 查询字符串
 * @param {Record<string, string|number>} params 原始业务参数
 * @param {string} imgKey nav 接口返回的 imgKey
 * @param {string} subKey nav 接口返回的 subKey
 * @param {number} [wts] 秒级时间戳（允许测试传入固定值验证确定性）
 */
export function encWbi(params, imgKey, subKey, wts = Math.floor(Date.now() / 1000)) {
  const mixinKey = getMixinKey(`${imgKey}${subKey}`);
  const signedParams = { ...params, wts };
  // B 站 Wbi 规范要求过滤参数值中的特殊字符 !'()*
  const chrFilter = /[!'()*]/g;

  const query = Object.keys(signedParams)
    .sort()
    .map((key) => {
      const value = String(signedParams[key] ?? '').replace(chrFilter, '');
      return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
    })
    .join('&');

  const wRid = crypto
    .createHash('md5')
    .update(query + mixinKey)
    .digest('hex');

  return `${query}&w_rid=${wRid}`;
}

/**
 * 通用 B 站 JSON 接口请求封装，统一校验 HTTP 状态与业务 code === 0
 */
async function fetchBiliJson(url, cookie = '') {
  const res = await fetch(url, {
    headers: buildBiliHeaders(cookie),
  });
  if (!res.ok) {
    throw new Error(`Bilibili API HTTP ${res.status}: ${url}`);
  }
  const json = await res.json();
  if (json.code !== 0) {
    throw new Error(`Bilibili API error (${json.code}): ${json.message || 'unknown error'}`);
  }
  return json.data;
}

/**
 * 从 /x/web-interface/nav 获取并缓存 Wbi 签名所需的 imgKey 与 subKey
 */
export async function getWbiKeys(cookie = '') {
  const now = Date.now();
  if (wbiKeyCache && wbiKeyCache.expiresAt > now) {
    return wbiKeyCache;
  }

  const res = await fetch('https://api.bilibili.com/x/web-interface/nav', {
    headers: buildBiliHeaders(cookie),
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch Wbi keys: HTTP ${res.status}`);
  }
  const json = await res.json();
  const wbiImg = json?.data?.wbi_img;
  if (!wbiImg?.img_url || !wbiImg?.sub_url) {
    throw new Error('Failed to extract wbi_img from nav API');
  }

  // 从图片 URL 中提取不含扩展名的文件名作为 key
  const extractKey = (u) => {
    const file = u.slice(u.lastIndexOf('/') + 1);
    const dotIdx = file.indexOf('.');
    return dotIdx === -1 ? file : file.slice(0, dotIdx);
  };

  wbiKeyCache = {
    imgKey: extractKey(wbiImg.img_url),
    subKey: extractKey(wbiImg.sub_url),
    expiresAt: now + WBI_KEY_TTL_MS,
  };
  return wbiKeyCache;
}

/**
 * 从 DASH audio 列表中优选最兼容的 AAC 音频流
 * 优先级：30280 (192K) -> 30232 (132K) -> 30216 (64K)，显式避开 FLAC 与杜比格式
 */
export function selectAudioStream(dashAudioList) {
  if (!Array.isArray(dashAudioList) || dashAudioList.length === 0) {
    return null;
  }

  const isDisallowed = (stream) => {
    if (!stream) return true;
    if (EXCLUDED_AUDIO_IDS.has(Number(stream.id))) return true;
    const codecs = String(stream.codecs || '').toLowerCase();
    const mime = String(stream.mimeType || stream.mime_type || '').toLowerCase();
    if (codecs.includes('flac') || codecs.includes('ec-3') || codecs.includes('ac-3')) {
      return true;
    }
    if (mime.includes('flac')) {
      return true;
    }
    return false;
  };

  // 先按固定音质优先级精准匹配
  for (const preferredId of PREFERRED_AUDIO_IDS) {
    const found = dashAudioList.find(
      (s) => Number(s?.id) === preferredId && !isDisallowed(s)
    );
    if (found) return found;
  }

  // 回退策略：在其余合法流中选择带宽最高的一路
  const candidates = dashAudioList
    .filter((s) => !isDisallowed(s))
    .sort((a, b) => (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0));

  return candidates[0] || null;
}

/**
 * 获取指定视频分 P 的纯音频直链（内置 30 分钟内存缓存）
 */
export async function getAudioStreamUrl(bvid, cid, cookie = '') {
  const cacheKey = `${bvid}_${cid}`;
  const now = Date.now();
  const cached = audioUrlCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached;
  }

  const { imgKey, subKey } = await getWbiKeys(cookie);
  // fnval=16 表示请求 DASH 分离流，从而直接获取纯音频轨
  const query = encWbi(
    {
      bvid,
      cid,
      fnval: 16,
      fnver: 0,
      fourk: 1,
    },
    imgKey,
    subKey
  );

  const data = await fetchBiliJson(
    `https://api.bilibili.com/x/player/wbi/playurl?${query}`,
    cookie
  );

  const audioList = data?.dash?.audio || [];
  const selected = selectAudioStream(audioList);
  if (!selected) {
    throw new Error(`No compatible AAC audio stream found for ${bvid} (cid=${cid})`);
  }

  const url = selected.baseUrl || selected.base_url;
  if (!url) {
    throw new Error(`Selected audio stream missing baseUrl for ${bvid} (cid=${cid})`);
  }

  const result = {
    id: Number(selected.id),
    url,
    backupUrls: selected.backupUrl || selected.backup_url || [],
    bandwidth: Number(selected.bandwidth) || 192000,
    codecs: selected.codecs || 'mp4a.40.2',
    expiresAt: now + AUDIO_URL_TTL_MS,
  };

  audioUrlCache.set(cacheKey, result);
  return result;
}

/**
 * 对单个来源的视频列表执行过滤、基础排序与自定义置顶排序
 * 执行顺序：exclude/exclude_keywords 过滤 -> sort 基础排序 -> custom_order 置顶
 */
export function applySortAndFilter(items, sourceConfig = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    return [];
  }

  const excludeSet = new Set(sourceConfig.exclude || []);
  const excludeKeywords = (sourceConfig.exclude_keywords || [])
    .filter(Boolean)
    .map((kw) => String(kw).toLowerCase());

  // 1. 过滤：按 BV 号精确排除 + 按标题关键词（忽略大小写）排除
  const filtered = items.filter((item) => {
    if (!item || !item.bvid) return false;
    if (excludeSet.has(item.bvid)) return false;
    if (excludeKeywords.length > 0) {
      const lowerTitle = String(item.title || '').toLowerCase();
      if (excludeKeywords.some((kw) => lowerTitle.includes(kw))) {
        return false;
      }
    }
    return true;
  });

  // 2. 基础排序：支持原序 asc/desc 以及按上传日期 date_asc/date_desc（兼容 sort_by: 'date'）
  const rawSort = String(sourceConfig.sort || 'asc').toLowerCase();
  const sortBy = String(sourceConfig.sort_by || '').toLowerCase();

  const sorted = [...filtered];
  if (rawSort === 'date_asc' || (sortBy === 'date' && rawSort === 'asc')) {
    sorted.sort((a, b) => (Number(a.pubdate) || 0) - (Number(b.pubdate) || 0));
  } else if (rawSort === 'date_desc' || (sortBy === 'date' && rawSort === 'desc')) {
    sorted.sort((a, b) => (Number(b.pubdate) || 0) - (Number(a.pubdate) || 0));
  } else if (rawSort === 'desc') {
    sorted.reverse();
  }

  // 3. 自定义置顶排序（custom_order）：命中的 BV 按配置顺序置顶，同 BV 多分 P 保持连续
  const customOrder = Array.isArray(sourceConfig.custom_order)
    ? sourceConfig.custom_order
    : [];

  if (customOrder.length === 0) {
    return sorted;
  }

  const orderIndexMap = new Map();
  customOrder.forEach((bvid, idx) => {
    if (!orderIndexMap.has(bvid)) {
      orderIndexMap.set(bvid, idx);
    }
  });

  const pinnedGroups = new Map();
  const rest = [];

  for (const item of sorted) {
    if (orderIndexMap.has(item.bvid)) {
      const bucket = pinnedGroups.get(item.bvid) || [];
      bucket.push(item);
      pinnedGroups.set(item.bvid, bucket);
    } else {
      rest.push(item);
    }
  }

  const pinned = [];
  for (const bvid of customOrder) {
    const bucket = pinnedGroups.get(bvid);
    if (bucket && bucket.length > 0) {
      pinned.push(...bucket);
      pinnedGroups.delete(bvid); // 防止配置中重复填写同一 BV 导致重复输出
    }
  }

  return [...pinned, ...rest];
}

/**
 * 分页抓取 UP 主合集（collection / season）下的全部视频
 */
export async function fetchCollection(mid, seasonId, cookie = '') {
  const videos = [];
  let pageNum = 1;
  const pageSize = 30;

  while (true) {
    const url =
      `https://api.bilibili.com/x/polymer/web-space/seasons_archives_list` +
      `?mid=${encodeURIComponent(mid)}&season_id=${encodeURIComponent(seasonId)}` +
      `&sort_reverse=false&page_num=${pageNum}&page_size=${pageSize}`;
    const data = await fetchBiliJson(url, cookie);
    const archives = data?.archives || [];

    for (const item of archives) {
      videos.push({
        bvid: item.bvid,
        title: item.title,
        duration: Number(item.duration) || 0,
        pubdate: Number(item.pubdate) || 0,
        pic: item.pic || '',
        author: data?.meta?.name || '',
      });
    }

    const total = Number(data?.page?.total) || 0;
    if (archives.length === 0 || videos.length >= total || archives.length < pageSize) {
      break;
    }
    pageNum += 1;
  }

  return videos;
}

/**
 * 分页抓取 UP 主视频系列（series）下的全部视频
 */
export async function fetchSeries(mid, seriesId, cookie = '') {
  const videos = [];
  let pn = 1;
  const ps = 30;

  while (true) {
    const url =
      `https://api.bilibili.com/x/series/archives` +
      `?mid=${encodeURIComponent(mid)}&series_id=${encodeURIComponent(seriesId)}` +
      `&only_normal=true&sort=asc&pn=${pn}&ps=${ps}`;
    const data = await fetchBiliJson(url, cookie);
    const archives = data?.archives || [];

    for (const item of archives) {
      videos.push({
        bvid: item.bvid,
        title: item.title,
        duration: Number(item.duration) || 0,
        pubdate: Number(item.pubdate) || 0,
        pic: item.pic || '',
        author: '',
      });
    }

    const total = Number(data?.page?.total) || 0;
    if (archives.length === 0 || videos.length >= total || archives.length < ps) {
      break;
    }
    pn += 1;
  }

  return videos;
}

/**
 * 分页抓取收藏夹（favorite）视频，自动剔除已失效视频
 */
export async function fetchFavorite(mediaId, cookie = '') {
  const videos = [];
  let pn = 1;
  const ps = 20;

  while (true) {
    const url =
      `https://api.bilibili.com/x/v3/fav/resource/list` +
      `?media_id=${encodeURIComponent(mediaId)}&pn=${pn}&ps=${ps}&platform=web`;
    const data = await fetchBiliJson(url, cookie);
    const medias = data?.medias || [];

    for (const item of medias) {
      // attr === 9 表示收藏夹中已被删除或隐藏的失效视频
      if (item.attr === 9 || item.title === '已失效视频' || !item.bvid) {
        continue;
      }
      videos.push({
        bvid: item.bvid,
        title: item.title,
        duration: Number(item.duration) || 0,
        pubdate: Number(item.pubtime || item.pubdate) || 0,
        pic: item.cover || '',
        author: item.upper?.name || '',
      });
    }

    if (!data?.has_more || medias.length === 0) {
      break;
    }
    pn += 1;
  }

  return videos;
}

/**
 * 获取单个视频的完整元数据与分 P（pages）信息
 */
export async function fetchVideoView(bvid, cookie = '') {
  const url = `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`;
  const data = await fetchBiliJson(url, cookie);
  return {
    bvid: data.bvid || bvid,
    title: data.title || bvid,
    duration: Number(data.duration) || 0,
    pubdate: Number(data.pubdate) || 0,
    pic: data.pic || '',
    author: data.owner?.name || '',
    cid: data.cid,
    pages: Array.isArray(data.pages) ? data.pages : [],
  };
}

/**
 * 将单个视频展开为 1 个或多个独立分 P 章节对象
 */
export async function expandVideoPages(video, cookie = '') {
  let detail = video;
  if (!Array.isArray(detail.pages) || detail.pages.length === 0) {
    detail = await fetchVideoView(video.bvid, cookie);
  }

  const pages = detail.pages || [];
  if (pages.length <= 1) {
    const single = pages[0];
    return [
      {
        bvid: detail.bvid,
        cid: Number(single?.cid || detail.cid),
        title: detail.title,
        duration: Number(single?.duration || detail.duration) || 0,
        pubdate: Number(detail.pubdate) || 0,
        pic: detail.pic || video.pic || '',
        author: detail.author || video.author || '',
        page: 1,
      },
    ];
  }

  // 多分 P 视频拼接分 P 编号与分 P 标题，便于客户端章节列表辨识
  return pages.map((p) => ({
    bvid: detail.bvid,
    cid: Number(p.cid),
    title: p.part ? `${detail.title} - P${p.page} ${p.part}` : `${detail.title} - P${p.page}`,
    duration: Number(p.duration) || 0,
    pubdate: Number(detail.pubdate) || 0,
    pic: detail.pic || video.pic || '',
    author: detail.author || video.author || '',
    page: Number(p.page) || 1,
  }));
}

/**
 * 按配置顺序抓取并聚合所有来源，拍平为包含全局 index 与累计 startOffset 的章节数组
 */
export async function fetchAllTracks(sources = [], cookie = '') {
  const flatTracks = [];

  for (const source of sources) {
    const type = String(source.type || '').toLowerCase();
    let videos = [];

    if (type === 'collection' || type === 'season') {
      videos = await fetchCollection(source.mid, source.season_id, cookie);
    } else if (type === 'series') {
      videos = await fetchSeries(source.mid, source.series_id, cookie);
    } else if (type === 'favorite') {
      videos = await fetchFavorite(source.media_id, cookie);
    } else if (type === 'video') {
      const bvids = source.bvids || (source.bvid ? [source.bvid] : []);
      for (const bvid of bvids) {
        const view = await fetchVideoView(bvid, cookie);
        videos.push(view);
      }
    } else {
      continue;
    }

    // 先在视频粒度完成排序、去重与 custom_order 置顶
    const orderedVideos = applySortAndFilter(videos, source);

    const excludeKeywords = (source.exclude_keywords || [])
      .filter(Boolean)
      .map((kw) => String(kw).toLowerCase());

    // 展开分 P，并对分 P 标题再次执行关键词过滤
    for (const video of orderedVideos) {
      const pages = await expandVideoPages(video, cookie);
      for (const pageTrack of pages) {
        if (excludeKeywords.length > 0) {
          const lowerTitle = String(pageTrack.title || '').toLowerCase();
          if (excludeKeywords.some((kw) => lowerTitle.includes(kw))) {
            continue;
          }
        }
        flatTracks.push(pageTrack);
      }
    }
  }

  // 计算每条章节的全局序号（从 1 开始）及在整本有声书中的起始秒数
  let offset = 0;
  return flatTracks.map((track, idx) => {
    const duration = Math.max(0, Number(track.duration) || 0);
    const enriched = {
      ...track,
      index: idx + 1,
      duration,
      startOffset: offset,
    };
    offset += duration;
    return enriched;
  });
}
