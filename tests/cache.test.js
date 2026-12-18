import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  downloadToCache,
  enforceLruLimit,
  getCacheFilePath,
  hasCache,
  sanitizeSegment,
} from '../src/cache.js';

describe('cache.js - 按需下载与 LRU 缓存清理', () => {
  const tempDirs = [];

  async function createTempDir() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'abs-cache-'));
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

  it('超出 max_size_mb 时按 atime 升序删除最旧的 .m4a 文件', async () => {
    const cacheDir = await createTempDir();

    const oneMb = 1024 * 1024;
    const files = [
      { name: 'BV1_101.m4a', size: oneMb, atime: new Date('2025-01-01T00:00:00Z') }, // 最旧
      { name: 'BV2_102.m4a', size: oneMb, atime: new Date('2025-01-03T00:00:00Z') }, // 最新
      { name: 'BV3_103.m4a', size: oneMb, atime: new Date('2025-01-02T00:00:00Z') }, // 次旧
      { name: 'BV4_104.tmp', size: oneMb, atime: new Date('2024-01-01T00:00:00Z') }, // 临时文件不应被清理
    ];

    for (const f of files) {
      const fullPath = path.join(cacheDir, f.name);
      await fs.writeFile(fullPath, Buffer.alloc(f.size, 1));
      await fs.utimes(fullPath, f.atime, f.atime);
    }

    // 总大小 3MB，上限设为 1.5MB -> 应依次删除 BV1_101.m4a 和 BV3_103.m4a，保留 BV2_102.m4a
    const deleted = await enforceLruLimit(cacheDir, 1.5);
    expect(deleted).toEqual(['BV1_101.m4a', 'BV3_103.m4a']);

    const remaining = (await fs.readdir(cacheDir)).sort();
    expect(remaining).toEqual(['BV2_102.m4a', 'BV4_104.tmp']);
  });

  it('未超过上限时不删除任何文件', async () => {
    const cacheDir = await createTempDir();
    await fs.writeFile(path.join(cacheDir, 'BV1_101.m4a'), Buffer.alloc(1024, 1));

    const deleted = await enforceLruLimit(cacheDir, 10);
    expect(deleted).toEqual([]);
    expect(await hasCache(cacheDir, 'BV1', 101)).toBe(true);
  });

  it('downloadToCache 写入 .tmp 后原子重命名为 .m4a', async () => {
    const cacheDir = await createTempDir();
    const audioBytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(audioBytes);
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      })
    );

    const savedPath = await downloadToCache({
      cacheDir,
      bvid: 'BV1dl',
      cid: 202,
      url: 'https://cdn.example.com/audio.m4s',
      maxSizeMb: 100,
    });

    expect(savedPath).toBe(getCacheFilePath(cacheDir, 'BV1dl', 202));
    expect(await hasCache(cacheDir, 'BV1dl', 202)).toBe(true);

    const content = await fs.readFile(savedPath);
    expect(Buffer.compare(content, Buffer.from(audioBytes))).toBe(0);

    const entries = await fs.readdir(cacheDir);
    expect(entries).toEqual(['BV1dl_202.m4a']);
  });

  it('下载失败时自动清理残留 .tmp 文件', async () => {
    const cacheDir = await createTempDir();

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 403 }))
    );

    await expect(
      downloadToCache({
        cacheDir,
        bvid: 'BV1fail',
        cid: 303,
        url: 'https://cdn.example.com/forbidden.m4s',
        maxSizeMb: 100,
      })
    ).rejects.toThrow(/403/);

    const entries = await fs.readdir(cacheDir);
    expect(entries).toEqual([]);
  });

  it('拒绝非法路径字符防止路径遍历攻击', () => {
    expect(() => sanitizeSegment('../etc/passwd', 'bvid')).toThrow();
    expect(() => sanitizeSegment('123/456', 'cid')).toThrow();
  });
});
