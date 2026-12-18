import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { getCacheFilePath } from '../src/cache.js';

describe('api.test.js - Audiobookshelf 协议与 Range 流转发', () => {
  const tempDirs = [];

  async function createTempDir() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'abs-api-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    vi.unstubAllGlobals();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  const sampleTracks = [
    {
      index: 1,
      bvid: 'BV1first',
      cid: 10001,
      title: '第一章 引言',
      duration: 300,
      startOffset: 0,
      pubdate: 1700000001,
      pic: 'https://pic/1.jpg',
    },
    {
      index: 2,
      bvid: 'BV1second',
      cid: 10002,
      title: '第二章 正文',
      duration: 600,
      startOffset: 300,
      pubdate: 1700000002,
      pic: 'https://pic/2.jpg',
    },
  ];

  const baseConfig = {
    server: {
      username: 'admin',
      password: 'secret-password',
      token: 'secret-token',
    },
    book: {
      id: 'item_bilibili_merged',
      title: '测试 B 站有声书',
      author: '测试作者',
    },
    bilibili: {
      cookie: 'SESSDATA=mock',
    },
    cache: {
      enabled: true,
      max_size_mb: 50,
    },
    sources: [],
  };

  it('/ping 与 /login 及 /api/authorize 鉴权流程', async () => {
    const dataDir = await createTempDir();
    const app = createApp({ config: baseConfig, dataDir, initialTracks: sampleTracks });

    const pingRes = await request(app).get('/ping');
    expect(pingRes.status).toBe(200);
    expect(pingRes.body).toEqual({ success: true });

    // 错误密码拒绝登录
    const badLogin = await request(app)
      .post('/login')
      .send({ username: 'admin', password: 'wrong' });
    expect(badLogin.status).toBe(401);

    // 正确登录返回 token 与默认库 ID
    const okLogin = await request(app)
      .post('/login')
      .send({ username: 'admin', password: 'secret-password' });
    expect(okLogin.status).toBe(200);
    expect(okLogin.body.user.token).toBe('secret-token');
    expect(okLogin.body.userDefaultLibraryId).toBe('lib_bilibili');

    // 未携带 Token 访问 /api/authorize 返回 401
    const unauth = await request(app).post('/api/authorize');
    expect(unauth.status).toBe(401);

    // 携带 Bearer Token 通过鉴权
    const authRes = await request(app)
      .post('/api/authorize')
      .set('Authorization', 'Bearer secret-token');
    expect(authRes.status).toBe(200);
    expect(authRes.body.user.username).toBe('admin');
  });

  it('/api/libraries 与 /api/items/:id 返回完整章节结构与伪装 .m4a 链接', async () => {
    const dataDir = await createTempDir();
    const app = createApp({ config: baseConfig, dataDir, initialTracks: sampleTracks });

    const libsRes = await request(app)
      .get('/api/libraries')
      .set('Authorization', 'Bearer secret-token');
    expect(libsRes.status).toBe(200);
    expect(libsRes.body.libraries).toHaveLength(1);
    expect(libsRes.body.libraries[0].id).toBe('lib_bilibili');

    const itemRes = await request(app)
      .get('/api/items/item_bilibili_merged?expanded=1&include=progress')
      .set('Authorization', 'Bearer secret-token');

    expect(itemRes.status).toBe(200);
    expect(itemRes.body.id).toBe('item_bilibili_merged');
    expect(itemRes.body.media.duration).toBe(900);
    expect(itemRes.body.media.numTracks).toBe(2);
    expect(itemRes.body.media.tracks).toHaveLength(2);
    expect(itemRes.body.media.tracks[0]).toMatchObject({
      index: 1,
      startOffset: 0,
      duration: 300,
      mimeType: 'audio/mp4',
    });
    expect(itemRes.body.media.tracks[0].contentUrl).toContain('/api/stream/BV1first/10001.m4a');
    expect(itemRes.body.media.chapters).toEqual([
      { id: 0, start: 0, end: 300, title: '第一章 引言' },
      { id: 1, start: 300, end: 900, title: '第二章 正文' },
    ]);
  });

  it('/api/me/progress/:itemId 与 /api/session/:id/sync 更新断点并记录 anchor，/api/refresh 自动校准', async () => {
    const dataDir = await createTempDir();

    // 模拟刷新后在头部插入一个新的 400 秒视频
    const refreshedTracks = [
      {
        index: 1,
        bvid: 'BV1new',
        cid: 10000,
        title: '序章 新增',
        duration: 400,
        startOffset: 0,
      },
      {
        index: 2,
        bvid: 'BV1first',
        cid: 10001,
        title: '第一章 引言',
        duration: 300,
        startOffset: 400,
      },
      {
        index: 3,
        bvid: 'BV1second',
        cid: 10002,
        title: '第二章 正文',
        duration: 600,
        startOffset: 700,
      },
    ];

    const app = createApp({
      config: baseConfig,
      dataDir,
      initialTracks: sampleTracks,
      fetchTracksFn: vi.fn(async () => refreshedTracks),
    });

    // 通过 PATCH 更新到第 2 章第 150 秒（全局 450 秒）
    const patchRes = await request(app)
      .patch('/api/me/progress/item_bilibili_merged')
      .set('Authorization', 'Bearer secret-token')
      .send({ currentTime: 450 });

    expect(patchRes.status).toBe(200);
    expect(patchRes.body.currentTime).toBe(450);
    expect(patchRes.body.anchor).toEqual({
      bvid: 'BV1second',
      cid: 10002,
      trackTime: 150,
    });

    // 创建播放会话并通过 session sync 更新到全局 480 秒（第 2 章第 180 秒）
    const playRes = await request(app)
      .post('/api/items/item_bilibili_merged/play')
      .set('Authorization', 'Bearer secret-token')
      .send({ mediaPlayer: 'ios' });
    expect(playRes.status).toBe(200);
    expect(playRes.body.playMethod).toBe(0);

    const sessionId = playRes.body.id;
    const syncRes = await request(app)
      .post(`/api/session/${sessionId}/sync`)
      .set('Authorization', 'Bearer secret-token')
      .send({ currentTime: 480, timeListened: 30 });
    expect(syncRes.status).toBe(200);
    expect(syncRes.body.progress.anchor).toEqual({
      bvid: 'BV1second',
      cid: 10002,
      trackTime: 180,
    });

    // 触发 /api/refresh，头部插入 400 秒视频，断点应自动校准为 700 + 180 = 880
    const refreshRes = await request(app)
      .post('/api/refresh')
      .set('Authorization', 'Bearer secret-token');
    expect(refreshRes.status).toBe(200);
    expect(refreshRes.body.tracksCount).toBe(3);
    expect(refreshRes.body.progress.currentTime).toBe(880);
    expect(refreshRes.body.progress.anchor).toEqual({
      bvid: 'BV1second',
      cid: 10002,
      trackTime: 180,
    });

    // 验证 progress.json 已持久化到磁盘
    const persisted = JSON.parse(
      await fs.readFile(path.join(dataDir, 'progress.json'), 'utf-8')
    );
    expect(persisted.currentTime).toBe(880);
  });

  it('/api/stream 透传 Range 请求并返回 206 Partial Content 和 audio/mp4', async () => {
    const dataDir = await createTempDir();
    const fullBuffer = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');

    const fetchMock = vi.fn(async (_url, init) => {
      const rangeHeader = init?.headers?.Range || init?.headers?.range;
      if (rangeHeader === 'bytes=0-9') {
        const slice = fullBuffer.subarray(0, 10);
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(slice));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 206,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Range': `bytes 0-9/${fullBuffer.length}`,
            'Content-Length': String(slice.length),
            'Accept-Ranges': 'bytes',
          },
        });
      }

      // 后台缓存下载请求（不带 Range）
      const fullStream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(fullBuffer));
          controller.close();
        },
      });
      return new Response(fullStream, {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(fullBuffer.length),
        },
      });
    });

    vi.stubGlobal('fetch', fetchMock);

    const app = createApp({
      config: baseConfig,
      dataDir,
      initialTracks: sampleTracks,
      getStreamUrlFn: vi.fn(async () => ({
        id: 30280,
        url: 'https://cdn.bilivideo.com/test.m4s',
      })),
    });

    const streamRes = await request(app)
      .get('/api/stream/BV1first/10001.m4a?token=secret-token')
      .set('Range', 'bytes=0-9');

    expect(streamRes.status).toBe(206);
    expect(streamRes.headers['content-type']).toContain('audio/mp4');
    expect(streamRes.headers['accept-ranges']).toBe('bytes');
    expect(streamRes.headers['content-range']).toBe(`bytes 0-9/${fullBuffer.length}`);
    expect(Buffer.from(streamRes.body).toString('utf-8')).toBe('0123456789');
  });

  it('/api/stream 命中本地缓存时直接返回 206 Range 且不请求上游', async () => {
    const dataDir = await createTempDir();
    const cacheDir = path.join(dataDir, 'cache');
    await fs.mkdir(cacheDir, { recursive: true });

    const cachedContent = Buffer.from('ABCDEFGHIJKLMNOPQRST');
    await fs.writeFile(getCacheFilePath(cacheDir, 'BV1cached', 20001), cachedContent);

    const getStreamUrlMock = vi.fn();
    const app = createApp({
      config: baseConfig,
      dataDir,
      initialTracks: sampleTracks,
      getStreamUrlFn: getStreamUrlMock,
    });

    const res = await request(app)
      .get('/api/stream/BV1cached/20001.m4a')
      .set('Authorization', 'Bearer secret-token')
      .set('Range', 'bytes=2-5');

    expect(res.status).toBe(206);
    expect(res.headers['content-type']).toContain('audio/mp4');
    expect(res.headers['content-range']).toBe('bytes 2-5/20');
    expect(Buffer.from(res.body).toString('utf-8')).toBe('CDEF');
    expect(getStreamUrlMock).not.toHaveBeenCalled();
  });

  it('/api/list 输出当前聚合章节列表与缓存状态', async () => {
    const dataDir = await createTempDir();
    const app = createApp({ config: baseConfig, dataDir, initialTracks: sampleTracks });

    const res = await request(app)
      .get('/api/list')
      .set('Authorization', 'Bearer secret-token');

    expect(res.status).toBe(200);
    expect(res.body.totalTracks).toBe(2);
    expect(res.body.totalDuration).toBe(900);
    expect(res.body.tracks[0]).toMatchObject({
      index: 1,
      bvid: 'BV1first',
      cid: 10001,
      cached: false,
    });
  });
});
