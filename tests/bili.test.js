import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applySortAndFilter,
  clearBiliCaches,
  encWbi,
  fetchAllTracks,
  getAudioStreamUrl,
  getMixinKey,
  selectAudioStream,
} from '../src/bili.js';

describe('bili.js - 排序与过滤 (applySortAndFilter)', () => {
  const sampleItems = [
    { bvid: 'BV1', title: '第1集 开篇', pubdate: 1700000100, duration: 300 },
    { bvid: 'BV2', title: '【预告】精彩抢先看', pubdate: 1700000300, duration: 60 },
    { bvid: 'BV3', title: '第2集 深入', pubdate: 1700000200, duration: 400 },
    { bvid: 'BV4', title: '第3集 番外篇 Extra', pubdate: 1700000400, duration: 200 },
    { bvid: 'BV5', title: '第4集 尾声', pubdate: 1700000050, duration: 500 },
  ];

  it('支持 asc 和 desc 基础排序', () => {
    const asc = applySortAndFilter(sampleItems, { sort: 'asc' });
    expect(asc.map((i) => i.bvid)).toEqual(['BV1', 'BV2', 'BV3', 'BV4', 'BV5']);

    const desc = applySortAndFilter(sampleItems, { sort: 'desc' });
    expect(desc.map((i) => i.bvid)).toEqual(['BV5', 'BV4', 'BV3', 'BV2', 'BV1']);
  });

  it('支持按上传日期升序与降序排列', () => {
    const dateAsc = applySortAndFilter(sampleItems, { sort: 'date_asc' });
    expect(dateAsc.map((i) => i.bvid)).toEqual(['BV5', 'BV1', 'BV3', 'BV2', 'BV4']);

    const dateDesc = applySortAndFilter(sampleItems, { sort: 'date_desc' });
    expect(dateDesc.map((i) => i.bvid)).toEqual(['BV4', 'BV2', 'BV3', 'BV1', 'BV5']);

    // 兼容 sort_by: 'date' + sort: 'asc'
    const byDateAsc = applySortAndFilter(sampleItems, { sort_by: 'date', sort: 'asc' });
    expect(byDateAsc.map((i) => i.bvid)).toEqual(['BV5', 'BV1', 'BV3', 'BV2', 'BV4']);
  });

  it('支持 exclude 按 BV 号排除以及 exclude_keywords 大小写不敏感排除', () => {
    const result = applySortAndFilter(sampleItems, {
      sort: 'asc',
      exclude: ['BV1'],
      exclude_keywords: ['预告', 'extra'],
    });
    expect(result.map((i) => i.bvid)).toEqual(['BV3', 'BV5']);
  });

  it('支持 custom_order 置顶排序并处理不存在或重复的 BV', () => {
    const result = applySortAndFilter(sampleItems, {
      sort: 'asc',
      exclude_keywords: ['预告'],
      custom_order: ['BV5', 'BV_NOT_EXIST', 'BV3', 'BV5'],
    });
    expect(result.map((i) => i.bvid)).toEqual(['BV5', 'BV3', 'BV1', 'BV4']);
  });

  it('custom_order 对同 BV 多分 P 保持连续与原有顺序', () => {
    const multiPart = [
      { bvid: 'BV_A', cid: 1, title: 'A P1', pubdate: 1 },
      { bvid: 'BV_B', cid: 2, title: 'B P1', pubdate: 2 },
      { bvid: 'BV_B', cid: 3, title: 'B P2', pubdate: 2 },
    ];
    const result = applySortAndFilter(multiPart, {
      sort: 'asc',
      custom_order: ['BV_B'],
    });
    expect(result.map((i) => `${i.bvid}_${i.cid}`)).toEqual(['BV_B_2', 'BV_B_3', 'BV_A_1']);
  });

  it('空列表与缺省配置不报错', () => {
    expect(applySortAndFilter([], { sort: 'desc' })).toEqual([]);
    expect(applySortAndFilter(null)).toEqual([]);
  });
});

describe('bili.js - Wbi 签名算法', () => {
  const imgKey = '7cd084941338484aae1ad9425b84077c';
  const subKey = '4932caff0ff746eab6f01bf08b70ac45';

  it('getMixinKey 生成确定的 32 位混淆密钥', () => {
    const mixinKey = getMixinKey(imgKey + subKey);
    expect(mixinKey).toHaveLength(32);
    expect(mixinKey).toBe('ea1db124af3c7062474693fa704f4ff8');
  });

  it('encWbi 输出确定一致的排序参数、过滤特殊字符并生成正确 w_rid', () => {
    const wts = 1702204169;
    const query1 = encWbi({ foo: '114', bar: '514', baz: "1919810!'()*" }, imgKey, subKey, wts);
    const query2 = encWbi({ baz: '1919810', bar: '514', foo: '114' }, imgKey, subKey, wts);

    expect(query1).toBe(query2);
    expect(query1.startsWith('bar=514&baz=1919810&foo=114&wts=1702204169&w_rid=')).toBe(true);

    const expectedRid = crypto
      .createHash('md5')
      .update('bar=514&baz=1919810&foo=114&wts=1702204169ea1db124af3c7062474693fa704f4ff8')
      .digest('hex');
    expect(query1).toBe(`bar=514&baz=1919810&foo=114&wts=1702204169&w_rid=${expectedRid}`);
  });
});

describe('bili.js - DASH 音频流选择 (selectAudioStream)', () => {
  it('优先选择 30280 (192K AAC)，避开 30251 (FLAC) 与 30250 (杜比)', () => {
    const streams = [
      { id: 30251, codecs: 'fLaC', bandwidth: 1500000, baseUrl: 'https://cdn/flac' },
      { id: 30250, codecs: 'ec-3', bandwidth: 800000, baseUrl: 'https://cdn/dolby' },
      { id: 30216, codecs: 'mp4a.40.2', bandwidth: 64000, baseUrl: 'https://cdn/64k' },
      { id: 30232, codecs: 'mp4a.40.2', bandwidth: 132000, baseUrl: 'https://cdn/132k' },
      { id: 30280, codecs: 'mp4a.40.2', bandwidth: 192000, baseUrl: 'https://cdn/192k' },
    ];
    const selected = selectAudioStream(streams);
    expect(selected.id).toBe(30280);
    expect(selected.baseUrl).toBe('https://cdn/192k');
  });

  it('无 30280 时降级选 30232，再降级选 30216', () => {
    const only132And64 = [
      { id: 30251, codecs: 'fLaC', baseUrl: 'https://cdn/flac' },
      { id: 30216, codecs: 'mp4a.40.2', baseUrl: 'https://cdn/64k' },
      { id: 30232, codecs: 'mp4a.40.2', baseUrl: 'https://cdn/132k' },
    ];
    expect(selectAudioStream(only132And64).id).toBe(30232);

    const only64AndDolby = [
      { id: 30250, codecs: 'ec-3', baseUrl: 'https://cdn/dolby' },
      { id: 30216, codecs: 'mp4a.40.2', baseUrl: 'https://cdn/64k' },
    ];
    expect(selectAudioStream(only64AndDolby).id).toBe(30216);
  });

  it('仅包含 FLAC 和杜比时返回 null', () => {
    const onlyUnsupported = [
      { id: 30251, codecs: 'fLaC', baseUrl: 'https://cdn/flac' },
      { id: 30250, codecs: 'ec-3', baseUrl: 'https://cdn/dolby' },
    ];
    expect(selectAudioStream(onlyUnsupported)).toBeNull();
    expect(selectAudioStream([])).toBeNull();
  });
});

describe('bili.js - 音频直链获取与多源抓取 (Mock fetch)', () => {
  beforeEach(() => {
    clearBiliCaches();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearBiliCaches();
  });

  it('getAudioStreamUrl 使用 Wbi 签名请求并缓存直链 30 分钟', async () => {
    const fetchMock = vi.fn(async (url) => {
      if (url.includes('/x/web-interface/nav')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              wbi_img: {
                img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
                sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
              },
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/x/player/wbi/playurl')) {
        expect(url).toContain('w_rid=');
        expect(url).toContain('wts=');
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              dash: {
                audio: [
                  { id: 30251, codecs: 'fLaC', baseUrl: 'https://cdn/flac.m4s' },
                  { id: 30280, codecs: 'mp4a.40.2', bandwidth: 192000, baseUrl: 'https://cdn/192k.m4s' },
                ],
              },
            },
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    vi.stubGlobal('fetch', fetchMock);

    const first = await getAudioStreamUrl('BV1test', 1001, 'SESSDATA=abc');
    expect(first.id).toBe(30280);
    expect(first.url).toBe('https://cdn/192k.m4s');
    expect(fetchMock).toHaveBeenCalledTimes(2); // nav + playurl

    // 第二次调用命中 30 分钟内存缓存，不再请求网络
    const second = await getAudioStreamUrl('BV1test', 1001, 'SESSDATA=abc');
    expect(second.url).toBe('https://cdn/192k.m4s');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fetchAllTracks 聚合来源、展开多分 P 并计算 startOffset', async () => {
    const fetchMock = vi.fn(async (url) => {
      if (url.includes('web-interface/view?bvid=BV1multi')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              bvid: 'BV1multi',
              title: '多P专辑',
              duration: 500,
              pubdate: 1700000000,
              pic: 'https://pic/cover.jpg',
              owner: { name: 'UP主' },
              pages: [
                { page: 1, cid: 101, part: '上集', duration: 200 },
                { page: 2, cid: 102, part: '预告花絮', duration: 50 },
                { page: 3, cid: 103, part: '下集', duration: 300 },
              ],
            },
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    vi.stubGlobal('fetch', fetchMock);

    const tracks = await fetchAllTracks(
      [
        {
          type: 'video',
          bvid: 'BV1multi',
          exclude_keywords: ['预告'],
        },
      ],
      'SESSDATA=test'
    );

    expect(tracks).toHaveLength(2);
    expect(tracks[0]).toMatchObject({
      index: 1,
      bvid: 'BV1multi',
      cid: 101,
      title: '多P专辑 - P1 上集',
      duration: 200,
      startOffset: 0,
    });
    expect(tracks[1]).toMatchObject({
      index: 2,
      bvid: 'BV1multi',
      cid: 103,
      title: '多P专辑 - P3 下集',
      duration: 300,
      startOffset: 200,
    });
  });
});
