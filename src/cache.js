/**
 * 本地音频按需缓存与 LRU 容量管理模块
 * 支持后台异步下载完整音频（.tmp -> 原子重命名为 .m4a）、并发去重，
 * 以及超过 max_size_mb 上限时按文件 atime 自动淘汰最久未访问的缓存。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

// 仅允许安全文件名字符，防止路由参数注入路径遍历（../）
const SAFE_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;

// 记录正在下载中的音频任务，避免同一分 P 被并发重复拉取
const inFlightDownloads = new Map();

/**
 * 校验并清洗文件名片段（bvid / cid），非法字符直接抛错拦截
 */
export function sanitizeSegment(value, fieldName = 'segment') {
  const str = String(value ?? '');
  if (!SAFE_SEGMENT_RE.test(str)) {
    throw new Error(`Invalid ${fieldName}: ${str}`);
  }
  return str;
}

export function getCacheFileName(bvid, cid) {
  const safeBvid = sanitizeSegment(bvid, 'bvid');
  const safeCid = sanitizeSegment(cid, 'cid');
  return `${safeBvid}_${safeCid}.m4a`;
}

export function getCacheFilePath(cacheDir, bvid, cid) {
  return path.join(cacheDir, getCacheFileName(bvid, cid));
}

export function getTempFilePath(cacheDir, bvid, cid) {
  const safeBvid = sanitizeSegment(bvid, 'bvid');
  const safeCid = sanitizeSegment(cid, 'cid');
  return path.join(cacheDir, `${safeBvid}_${safeCid}.tmp`);
}

/**
 * 检查指定音频是否存在有效本地缓存（文件存在且字节数 > 0）
 */
export async function hasCache(cacheDir, bvid, cid) {
  const filePath = getCacheFilePath(cacheDir, bvid, cid);
  try {
    const stat = await fsp.stat(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

/**
 * 命中缓存时主动刷新文件 atime，确保在挂载 noatime/relatime 文件系统上 LRU 依然准确
 */
export async function touchCache(cacheDir, bvid, cid) {
  const filePath = getCacheFilePath(cacheDir, bvid, cid);
  try {
    const stat = await fsp.stat(filePath);
    await fsp.utimes(filePath, new Date(), stat.mtime);
  } catch {
    // 忽略并发淘汰导致的偶发 ENOENT
  }
}

/**
 * 执行 LRU 容量上限检查：若 .m4a 总大小超出 maxSizeMb，按 atime 从旧到新依次删除
 * @returns {Promise<string[]>} 本次被清理的文件名列表
 */
export async function enforceLruLimit(cacheDir, maxSizeMb) {
  if (!maxSizeMb || maxSizeMb <= 0) {
    return [];
  }

  const limitBytes = maxSizeMb * 1024 * 1024;
  let entries;
  try {
    entries = await fsp.readdir(cacheDir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }

  const files = [];
  let totalSize = 0;

  // 仅统计已完成的 .m4a 缓存，忽略正在写入中的 .tmp 文件
  for (const name of entries) {
    if (!name.endsWith('.m4a')) continue;
    const fullPath = path.join(cacheDir, name);
    try {
      const stat = await fsp.stat(fullPath);
      if (!stat.isFile()) continue;
      files.push({
        name,
        fullPath,
        size: stat.size,
        atimeMs: stat.atimeMs,
      });
      totalSize += stat.size;
    } catch {
      // 文件可能已被并发删除
    }
  }

  if (totalSize <= limitBytes) {
    return [];
  }

  // 按最后访问时间升序排列，最久未使用的文件排在最前优先淘汰
  files.sort((a, b) => a.atimeMs - b.atimeMs);

  const deleted = [];
  for (const file of files) {
    if (totalSize <= limitBytes) break;
    try {
      await fsp.unlink(file.fullPath);
      totalSize -= file.size;
      deleted.push(file.name);
    } catch {
      // 忽略单个文件删除失败，继续处理剩余文件
    }
  }

  return deleted;
}

/**
 * 后台异步下载完整音频流到 .tmp，校验非空后原子重命名为 .m4a 并触发 LRU 清理
 * 同一 bvid + cid 并发调用时复用正在进行的 Promise
 */
export function downloadToCache({ cacheDir, bvid, cid, url, headers = {}, maxSizeMb = 1024 }) {
  const key = getCacheFileName(bvid, cid);
  if (inFlightDownloads.has(key)) {
    return inFlightDownloads.get(key);
  }

  const task = (async () => {
    const finalPath = getCacheFilePath(cacheDir, bvid, cid);
    const tmpPath = getTempFilePath(cacheDir, bvid, cid);

    try {
      await fsp.mkdir(cacheDir, { recursive: true });

      // 后台缓存必须拉取完整文件，确保剔除可能混入的 Range 请求头
      const cleanHeaders = { ...headers };
      delete cleanHeaders.range;
      delete cleanHeaders.Range;

      const res = await fetch(url, { headers: cleanHeaders });
      if (!res.ok || !res.body) {
        throw new Error(`Cache download failed with HTTP ${res.status}`);
      }

      const writeStream = fs.createWriteStream(tmpPath);
      await pipeline(Readable.fromWeb(res.body), writeStream);

      const stat = await fsp.stat(tmpPath);
      if (stat.size <= 0) {
        throw new Error('Downloaded cache file is empty');
      }

      // 原子替换，保证正在读取缓存的请求不会读到半截文件
      await fsp.rename(tmpPath, finalPath);
      await enforceLruLimit(cacheDir, maxSizeMb);
      return finalPath;
    } catch (err) {
      // 下载中断或失败时立即清理临时文件
      await fsp.unlink(tmpPath).catch(() => {});
      throw err;
    } finally {
      inFlightDownloads.delete(key);
    }
  })();

  inFlightDownloads.set(key, task);
  return task;
}

export function isDownloading(bvid, cid) {
  return inFlightDownloads.has(getCacheFileName(bvid, cid));
}
