/**
 * Express 应用与 Audiobookshelf 协议模拟层
 * 导出 createApp() 工厂函数（与监听解耦，便于单元测试），提供：
 * - ABS 登录、鉴权、媒体库、书目章节、播放会话与断点同步路由
 * - 免转码音频流代理（伪装 .m4a + audio/mp4、透传 Range、按需 LRU 缓存、AbortController 防连接泄漏）
 * - /api/refresh 配置热重载与 /api/list 调试输出
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { Readable } from 'node:stream';
import express from 'express';
import {
  buildBiliHeaders,
  clearBiliCaches,
  fetchAllTracks,
  getAudioStreamUrl,
} from './bili.js';
import {
  downloadToCache,
  getCacheFilePath,
  hasCache,
  touchCache,
} from './cache.js';
import {
  DEFAULT_ITEM_ID,
  calibrateProgress,
  createDefaultProgress,
  getTotalDuration,
  saveProgress,
  updateProgressState,
} from './progress.js';

const LIBRARY_ID = 'lib_bilibili';
const USER_ID = 'user_bilibili_owner';
const SERVER_VERSION = '2.15.0';

/**
 * 常量时间字符串比对，用于密码与 Bearer Token 校验以防范时序侧信道攻击
 */
function safeEqual(a, b) {
  const bufA = Buffer.from(String(a ?? ''), 'utf-8');
  const bufB = Buffer.from(String(b ?? ''), 'utf-8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * 归一化配置对象并补全安全默认值
 */
function normalizeConfig(raw = {}) {
  const server = raw.server || {};
  const book = raw.book || {};
  const bilibili = raw.bilibili || {};
  const cache = raw.cache || {};

  return {
    server: {
      port: Number(server.port || process.env.PORT || 3000),
      username: server.username || 'admin',
      password: server.password ?? '',
      token: server.token || server.password || 'bilibili-abs-token',
    },
    book: {
      id: book.id || DEFAULT_ITEM_ID,
      title: book.title || 'Bilibili 有声书',
      author: book.author || 'Bilibili 合集',
      description: book.description || '由 bilibili-abs-bridge 聚合的 B 站音频合集',
      cover: book.cover || '',
    },
    bilibili: {
      cookie: bilibili.cookie || '',
    },
    cache: {
      enabled: cache.enabled !== false,
      max_size_mb: Number(cache.max_size_mb ?? 1024),
    },
    sources: Array.isArray(raw.sources) ? raw.sources : [],
  };
}

/**
 * 创建 Express 应用实例
 * @param {object} [options] 注入配置、数据目录、初始列表及可替换的抓取/配置函数（便于测试 Mock）
 */
export function createApp(options = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json());

  const dataDir = path.resolve(options.dataDir || process.env.DATA_DIR || './data');
  const cacheDir = path.join(dataDir, 'cache');
  const fetchTracksFn = options.fetchTracksFn || fetchAllTracks;
  const getStreamUrlFn = options.getStreamUrlFn || getAudioStreamUrl;
  const loadConfigFn = options.loadConfigFn || null;
  const persistProgress = options.persistProgress !== false;

  // 服务运行时核心状态（配置、拍平后的章节列表、当前断点进度、活跃播放会话）
  const state = {
    config: normalizeConfig(options.config),
    tracks: Array.isArray(options.initialTracks) ? options.initialTracks : [],
    progress: null,
    sessions: new Map(),
    updatedAt: Date.now(),
  };

  // 启动即执行一次锚点校准，保证进度与当前章节列表严格一致
  state.progress = calibrateProgress(
    options.initialProgress || createDefaultProgress(state.config.book.id, 0),
    state.tracks,
    state.config.book.id
  );

  function getBookId() {
    return state.config.book.id;
  }

  /**
   * 优先使用配置中的自定义封面，留空时回退取第一个带封面视频的缩略图
   */
  function getCoverSourceUrl() {
    if (state.config.book.cover) return state.config.book.cover;
    const firstWithPic = state.tracks.find((t) => t.pic);
    return firstWithPic ? firstWithPic.pic : '';
  }

  /**
   * 生成 ABS 协议 audioTracks 数组，伪装为 .m4a + audio/mp4 并在 URL 附带 token 兼容 iOS 播放器
   */
  function buildAudioTracks() {
    const token = state.config.server.token;
    const tokenQuery = token ? `?token=${encodeURIComponent(token)}` : '';

    return state.tracks.map((track, idx) => ({
      index: idx + 1,
      startOffset: track.startOffset,
      duration: track.duration,
      title: track.title,
      contentUrl: `/api/stream/${encodeURIComponent(track.bvid)}/${encodeURIComponent(track.cid)}.m4a${tokenQuery}`,
      mimeType: 'audio/mp4',
      codec: 'aac',
      bitRate: 192000,
      metadata: {
        filename: `${track.bvid}_${track.cid}.m4a`,
        ext: '.m4a',
        path: `/audio/${track.bvid}_${track.cid}.m4a`,
        relPath: `${track.bvid}_${track.cid}.m4a`,
        bvid: track.bvid,
        cid: track.cid,
      },
    }));
  }

  /**
   * 生成 ABS 协议 chapters 章节列表（每个视频/分 P 对应一个独立章节）
   */
  function buildChapters() {
    return state.tracks.map((track, idx) => ({
      id: idx,
      start: track.startOffset,
      end: track.startOffset + track.duration,
      title: track.title,
    }));
  }

  /**
   * 构造 ABS 协议 libraryItem 对象（expanded=true 时附带完整音轨与章节明细）
   */
  function buildBookItem({ expanded = false, includeProgress = false } = {}) {
    const bookId = getBookId();
    const totalDuration = getTotalDuration(state.tracks);
    const audioTracks = buildAudioTracks();
    const chapters = buildChapters();
    const hasCover = Boolean(getCoverSourceUrl());
    const now = state.updatedAt;

    const media = {
      id: `media_${bookId}`,
      libraryItemId: bookId,
      metadata: {
        title: state.config.book.title,
        titleIgnorePrefix: state.config.book.title,
        subtitle: null,
        authors: [
          {
            id: 'author_bilibili',
            name: state.config.book.author,
          },
        ],
        narrators: [],
        series: [],
        genres: ['Bilibili'],
        publishedYear: null,
        publishedDate: null,
        publisher: 'Bilibili',
        description: state.config.book.description,
        isbn: null,
        asin: null,
        language: 'zh-CN',
        explicit: false,
        authorName: state.config.book.author,
        authorNameLF: state.config.book.author,
        narratorName: '',
        seriesName: '',
      },
      coverPath: hasCover ? `/api/items/${bookId}/cover` : null,
      tags: ['bilibili'],
      numTracks: audioTracks.length,
      numAudioFiles: audioTracks.length,
      numChapters: chapters.length,
      duration: totalDuration,
      size: 0,
      ebookFormat: null,
    };

    if (expanded) {
      media.tracks = audioTracks;
      media.audioFiles = audioTracks.map((t, idx) => ({
        index: t.index,
        ino: `${state.tracks[idx].bvid}_${state.tracks[idx].cid}`,
        metadata: t.metadata,
        addedAt: now,
        updatedAt: now,
        trackNumFromMeta: t.index,
        discNumFromMeta: 1,
        format: 'mp4',
        duration: t.duration,
        bitRate: t.bitRate,
        codec: t.codec,
        mimeType: t.mimeType,
        exclude: false,
      }));
      media.chapters = chapters;
    }

    const item = {
      id: bookId,
      ino: bookId,
      libraryId: LIBRARY_ID,
      folderId: 'folder_bilibili',
      path: '/bilibili',
      relPath: 'bilibili',
      isFile: false,
      mtimeMs: now,
      ctimeMs: now,
      birthtimeMs: now,
      addedAt: now,
      updatedAt: now,
      isMissing: false,
      isInvalid: false,
      mediaType: 'book',
      media,
      numFiles: audioTracks.length,
      size: 0,
    };

    if (includeProgress || expanded) {
      item.userMediaProgress = state.progress;
    }

    return item;
  }

  /**
   * 构造 ABS 用户对象（内含 mediaProgress，供客户端启动时恢复收听进度）
   */
  function buildUserResponse() {
    return {
      id: USER_ID,
      username: state.config.server.username,
      type: 'root',
      token: state.config.server.token,
      mediaProgress: state.progress ? [state.progress] : [],
      seriesHideFromContinueListening: [],
      bookmarks: [],
      isActive: true,
      isLocked: false,
      lastSeen: Date.now(),
      createdAt: state.updatedAt,
      permissions: {
        download: true,
        update: true,
        delete: false,
        upload: false,
        accessAllLibraries: true,
        accessAllTags: true,
        accessExplicitContent: true,
      },
      librariesAccessible: [],
      itemTagsSelected: [],
    };
  }

  function buildAuthPayload() {
    return {
      user: buildUserResponse(),
      userDefaultLibraryId: LIBRARY_ID,
      serverSettings: {
        id: 'server-settings',
        version: SERVER_VERSION,
      },
      Source: 'bilibili-abs-bridge',
    };
  }

  /**
   * 从 Authorization: Bearer 或 query ?token= 提取鉴权令牌
   */
  function extractRequestToken(req) {
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ')) {
      return authHeader.slice(7).trim();
    }
    if (typeof req.query.token === 'string' && req.query.token) {
      return req.query.token;
    }
    return '';
  }

  /**
   * 统一鉴权中间件（保护所有 /api/* 接口）
   */
  function requireAuth(req, res, next) {
    const expected = state.config.server.token;
    if (!expected) {
      return next();
    }
    const provided = extractRequestToken(req);
    if (!provided || !safeEqual(provided, expected)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    return next();
  }

  /**
   * 更新内存断点进度并原子持久化到 progress.json
   */
  async function applyAndSaveProgress(patch) {
    state.progress = updateProgressState(state.progress, patch, state.tracks, getBookId());
    if (persistProgress) {
      await saveProgress(dataDir, state.progress);
    }
    return state.progress;
  }

  /**
   * 热重载配置、重新抓取 B 站来源并按旧 anchor 自动校准断点
   */
  async function refreshTracksAndCalibrate() {
    if (loadConfigFn) {
      const nextRaw = await loadConfigFn();
      if (nextRaw) {
        state.config = normalizeConfig(nextRaw);
      }
    }

    clearBiliCaches();
    state.tracks = await fetchTracksFn(state.config.sources, state.config.bilibili.cookie);
    state.updatedAt = Date.now();
    state.progress = calibrateProgress(state.progress, state.tracks, getBookId());
    if (persistProgress) {
      await saveProgress(dataDir, state.progress);
    }

    return {
      tracksCount: state.tracks.length,
      duration: getTotalDuration(state.tracks),
      progress: state.progress,
    };
  }

  // ==================== 基础健康检查与登录鉴权 ====================

  app.get('/ping', (_req, res) => {
    res.json({ success: true });
  });

  app.get('/status', (_req, res) => {
    res.json({
      isInit: true,
      language: 'zh-cn',
      serverVersion: SERVER_VERSION,
    });
  });

  app.post('/login', (req, res) => {
    const { username = '', password = '' } = req.body || {};
    const expectedUser = state.config.server.username;
    const expectedPass = state.config.server.password;

    const userValid = !expectedUser || safeEqual(username, expectedUser);
    const passValid = !expectedPass || safeEqual(password, expectedPass);

    if (!userValid || !passValid) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    return res.json(buildAuthPayload());
  });

  app.post('/api/authorize', requireAuth, (_req, res) => {
    res.json(buildAuthPayload());
  });

  // ==================== 媒体库、书目与封面代理 ====================

  app.get('/api/libraries', requireAuth, (_req, res) => {
    res.json({
      libraries: [
        {
          id: LIBRARY_ID,
          name: 'Bilibili 有声书',
          folders: [{ id: 'folder_bilibili', fullPath: '/bilibili', libraryId: LIBRARY_ID }],
          displayOrder: 1,
          icon: 'audiobookshelf',
          mediaType: 'book',
          provider: 'audible',
          settings: {
            coverAspectRatio: 1,
            disableWatcher: true,
          },
          createdAt: state.updatedAt,
          lastUpdate: state.updatedAt,
        },
      ],
    });
  });

  app.get('/api/libraries/:id', requireAuth, (req, res) => {
    if (req.params.id !== LIBRARY_ID) {
      return res.status(404).json({ error: 'Library not found' });
    }
    return res.json({
      id: LIBRARY_ID,
      name: 'Bilibili 有声书',
      folders: [{ id: 'folder_bilibili', fullPath: '/bilibili', libraryId: LIBRARY_ID }],
      displayOrder: 1,
      icon: 'audiobookshelf',
      mediaType: 'book',
      settings: {},
    });
  });

  app.get('/api/libraries/:id/items', requireAuth, (req, res) => {
    if (req.params.id !== LIBRARY_ID) {
      return res.status(404).json({ error: 'Library not found' });
    }
    const item = buildBookItem({ expanded: false, includeProgress: true });
    return res.json({
      results: [item],
      total: 1,
      limit: Number(req.query.limit) || 50,
      page: Number(req.query.page) || 0,
      minified: req.query.minified === '1',
      collapseseries: false,
      include: req.query.include || '',
    });
  });

  // 音流首页“继续收听 / 最近添加”推荐栏
  app.get('/api/libraries/:id/personalized', requireAuth, (req, res) => {
    if (req.params.id !== LIBRARY_ID) {
      return res.status(404).json({ error: 'Library not found' });
    }
    const item = buildBookItem({ expanded: false, includeProgress: true });
    return res.json([
      {
        id: 'continue-listening',
        label: 'Continue Listening',
        labelStringKey: 'LabelContinueListening',
        type: 'book',
        entities: [item],
        total: 1,
      },
      {
        id: 'recently-added',
        label: 'Recently Added',
        labelStringKey: 'LabelRecentlyAdded',
        type: 'book',
        entities: [item],
        total: 1,
      },
    ]);
  });

  app.get('/api/items/:id', requireAuth, (req, res) => {
    if (req.params.id !== getBookId()) {
      return res.status(404).json({ error: 'Item not found' });
    }
    const includeParam = String(req.query.include || '');
    const includeProgress = includeParam.includes('progress');
    return res.json(buildBookItem({ expanded: true, includeProgress }));
  });

  // 代理转发 B 站封面图片并附带 Referer，避免客户端直连触发防盗链 403
  app.get('/api/items/:id/cover', async (req, res) => {
    if (req.params.id !== getBookId()) {
      return res.status(404).json({ error: 'Item not found' });
    }
    const coverUrl = getCoverSourceUrl();
    if (!coverUrl) {
      return res.status(404).end();
    }

    const controller = new AbortController();
    req.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      const normalizedUrl = coverUrl.startsWith('//') ? `https:${coverUrl}` : coverUrl;
      const upstream = await fetch(normalizedUrl, {
        headers: buildBiliHeaders(state.config.bilibili.cookie),
        signal: controller.signal,
      });
      if (!upstream.ok || !upstream.body) {
        return res.status(502).end();
      }
      res.setHeader('Content-Type', upstream.headers.get('content-type') || 'image/jpeg');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      const readable = Readable.fromWeb(upstream.body);
      readable.on('error', () => {
        if (!res.writableEnded) res.end();
      });
      readable.pipe(res);
    } catch (err) {
      if (err.name === 'AbortError') return;
      if (!res.headersSent) res.status(502).end();
    }
  });

  // ==================== 播放会话与断点进度同步 ====================

  app.post('/api/items/:id/play', requireAuth, (req, res) => {
    if (req.params.id !== getBookId()) {
      return res.status(404).json({ error: 'Item not found' });
    }

    const sessionId = crypto.randomUUID();
    const audioTracks = buildAudioTracks();
    const chapters = buildChapters();
    const totalDuration = getTotalDuration(state.tracks);
    const currentTime = state.progress?.currentTime || 0;
    const now = Date.now();

    const session = {
      id: sessionId,
      userId: USER_ID,
      libraryId: LIBRARY_ID,
      libraryItemId: getBookId(),
      episodeId: null,
      mediaType: 'book',
      mediaMetadata: buildBookItem().media.metadata,
      chapters,
      displayTitle: state.config.book.title,
      displayAuthor: state.config.book.author,
      coverPath: getCoverSourceUrl() ? `/api/items/${getBookId()}/cover` : null,
      duration: totalDuration,
      playMethod: 0, // 0 = DirectPlay（免转码直出）
      mediaPlayer: req.body?.mediaPlayer || 'ios',
      deviceInfo: req.body?.deviceInfo || {},
      serverVersion: SERVER_VERSION,
      startTime: currentTime,
      currentTime,
      timeListening: 0,
      startedAt: now,
      updatedAt: now,
      audioTracks,
      libraryItem: buildBookItem({ expanded: true, includeProgress: true }),
    };

    state.sessions.set(sessionId, session);
    return res.json(session);
  });

  app.post('/api/session/:id/sync', requireAuth, async (req, res) => {
    try {
      const session = state.sessions.get(req.params.id);
      const { currentTime, timeListened, duration } = req.body || {};

      if (session) {
        if (currentTime !== undefined) session.currentTime = Number(currentTime);
        if (timeListened !== undefined) session.timeListening += Number(timeListened) || 0;
        session.updatedAt = Date.now();
      }

      if (currentTime !== undefined) {
        await applyAndSaveProgress({ currentTime, duration });
      }

      return res.status(200).json({
        success: true,
        progress: state.progress,
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/session/:id/close', requireAuth, async (req, res) => {
    try {
      const { currentTime, duration } = req.body || {};
      if (currentTime !== undefined) {
        await applyAndSaveProgress({ currentTime, duration });
      }
      state.sessions.delete(req.params.id);
      return res.status(200).json({ success: true });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/me', requireAuth, (_req, res) => {
    res.json(buildUserResponse());
  });

  app.get('/api/me/items-in-progress', requireAuth, (_req, res) => {
    const items =
      state.progress && state.progress.currentTime > 0 && !state.progress.isFinished
        ? [buildBookItem({ expanded: false, includeProgress: true })]
        : [];
    res.json({ libraryItems: items });
  });

  app.get('/api/me/progress/:itemId', requireAuth, (req, res) => {
    if (req.params.itemId !== getBookId()) {
      return res.status(404).json({ error: 'Progress not found' });
    }
    return res.json(state.progress);
  });

  app.patch('/api/me/progress/:itemId', requireAuth, async (req, res) => {
    if (req.params.itemId !== getBookId()) {
      return res.status(404).json({ error: 'Item not found' });
    }
    try {
      const updated = await applyAndSaveProgress(req.body || {});
      return res.json(updated);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ==================== 音频流转发与按需 LRU 缓存 ====================

  /**
   * 处理音频流请求：
   * 1. 命中本地缓存 -> 更新 atime 后直接 res.sendFile（Express 原生支持 206 Range）
   * 2. 未命中缓存 -> 后台异步下载缓存，同时携带 Range 实时透传上游 B 站流并用 AbortController 防泄漏
   */
  async function handleStreamRequest(req, res) {
    const rawBvid = String(req.params.bvid || '');
    // 兼容 URL 末尾伪装的 .m4a 扩展名
    const rawCid = String(req.params.cid || '').replace(/\.m4a$/i, '');

    if (!/^[A-Za-z0-9_-]+$/.test(rawBvid) || !/^\d+$/.test(rawCid)) {
      return res.status(400).json({ error: 'Invalid bvid or cid' });
    }

    const cacheEnabled = state.config.cache.enabled;
    const maxSizeMb = state.config.cache.max_size_mb;

    // 1. 命中本地缓存直接由磁盘提供服务
    if (cacheEnabled && (await hasCache(cacheDir, rawBvid, rawCid))) {
      await touchCache(cacheDir, rawBvid, rawCid);
      const cachedPath = getCacheFilePath(cacheDir, rawBvid, rawCid);
      res.setHeader('Content-Type', 'audio/mp4');
      res.setHeader('Accept-Ranges', 'bytes');
      return res.sendFile(path.resolve(cachedPath));
    }

    // 2. 监听客户端提前断开（拖动进度条、切集、暂停等），及时中断上游 B 站拉流防止连接泄漏
    const controller = new AbortController();
    req.on('close', () => {
      if (!res.writableEnded) {
        controller.abort();
      }
    });

    try {
      const streamInfo = await getStreamUrlFn(rawBvid, rawCid, state.config.bilibili.cookie);
      const baseHeaders = buildBiliHeaders(state.config.bilibili.cookie);

      // 后台异步落盘缓存，静默吞掉异常以免影响当前在线播放
      if (cacheEnabled) {
        downloadToCache({
          cacheDir,
          bvid: rawBvid,
          cid: rawCid,
          url: streamInfo.url,
          headers: baseHeaders,
          maxSizeMb,
        }).catch(() => {});
      }

      // 透传客户端 Range 头以支持进度条精准拖动
      const upstreamHeaders = { ...baseHeaders };
      if (req.headers.range) {
        upstreamHeaders.Range = req.headers.range;
      }

      const upstreamRes = await fetch(streamInfo.url, {
        headers: upstreamHeaders,
        signal: controller.signal,
      });

      if (!upstreamRes.ok && upstreamRes.status !== 206) {
        if (!res.headersSent) {
          return res.status(502).json({ error: `Upstream returned HTTP ${upstreamRes.status}` });
        }
        return;
      }

      // 透传状态码（200 / 206）与 Range 响应头，并将 MIME 统一伪装为 audio/mp4
      res.status(upstreamRes.status);
      res.setHeader('Content-Type', 'audio/mp4');
      res.setHeader('Accept-Ranges', upstreamRes.headers.get('accept-ranges') || 'bytes');

      const contentLength = upstreamRes.headers.get('content-length');
      if (contentLength) {
        res.setHeader('Content-Length', contentLength);
      }

      const contentRange = upstreamRes.headers.get('content-range');
      if (contentRange) {
        res.setHeader('Content-Range', contentRange);
      }

      if (!upstreamRes.body) {
        return res.end();
      }

      const nodeStream = Readable.fromWeb(upstreamRes.body);
      nodeStream.on('error', (streamErr) => {
        if (streamErr.name !== 'AbortError' && !res.writableEnded) {
          res.destroy(streamErr);
        }
      });
      nodeStream.pipe(res);
    } catch (err) {
      if (err.name === 'AbortError') {
        return;
      }
      if (!res.headersSent) {
        return res.status(502).json({ error: err.message });
      }
    }
  }

  app.get('/api/stream/:bvid/:cid', requireAuth, handleStreamRequest);

  // ==================== 热重载与调试接口 ====================

  const handleRefresh = async (_req, res) => {
    try {
      const result = await refreshTracksAndCalibrate();
      return res.json({
        success: true,
        ...result,
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  };

  app.post('/api/refresh', requireAuth, handleRefresh);
  app.get('/api/refresh', requireAuth, handleRefresh);

  app.get('/api/list', requireAuth, async (_req, res) => {
    const items = await Promise.all(
      state.tracks.map(async (track) => ({
        index: track.index,
        bvid: track.bvid,
        cid: track.cid,
        title: track.title,
        duration: track.duration,
        startOffset: track.startOffset,
        pubdate: track.pubdate,
        cached: state.config.cache.enabled
          ? await hasCache(cacheDir, track.bvid, track.cid)
          : false,
      }))
    );

    res.json({
      bookId: getBookId(),
      title: state.config.book.title,
      totalTracks: items.length,
      totalDuration: getTotalDuration(state.tracks),
      progress: state.progress,
      tracks: items,
    });
  });

  // 挂载内部状态访问与刷新方法，供 server.js 或测试脚本调用
  app.locals.bridge = {
    getState: () => state,
    refresh: refreshTracksAndCalibrate,
  };

  return app;
}
