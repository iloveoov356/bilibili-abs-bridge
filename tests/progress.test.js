import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  calculateAnchor,
  calibrateProgress,
  loadProgress,
  saveProgress,
  updateProgressState,
} from '../src/progress.js';

function makeTracks(items) {
  let offset = 0;
  return items.map((item, idx) => {
    const track = {
      index: idx + 1,
      bvid: item.bvid,
      cid: item.cid,
      title: item.title || item.bvid,
      duration: item.duration,
      startOffset: offset,
    };
    offset += item.duration;
    return track;
  });
}

describe('progress.js - 断点锚点与防偏移校准', () => {
  const tempDirs = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('calculateAnchor 根据全局 currentTime 精确计算单集与 trackTime', () => {
    const tracks = makeTracks([
      { bvid: 'BV1', cid: 11, duration: 300 },
      { bvid: 'BV2', cid: 22, duration: 600 },
      { bvid: 'BV3', cid: 33, duration: 400 },
    ]);

    expect(calculateAnchor(0, tracks)).toEqual({ bvid: 'BV1', cid: 11, trackTime: 0 });
    expect(calculateAnchor(425.5, tracks)).toEqual({ bvid: 'BV2', cid: 22, trackTime: 125.5 });
    expect(calculateAnchor(900, tracks)).toEqual({ bvid: 'BV3', cid: 33, trackTime: 0 });
    expect(calculateAnchor(9999, tracks)).toEqual({ bvid: 'BV3', cid: 33, trackTime: 400 });
  });

  it('合集头部插入新视频后，按 bvid + cid 自动校准全局 currentTime', () => {
    const oldTracks = makeTracks([
      { bvid: 'BV1', cid: 11, duration: 300 },
      { bvid: 'BV2', cid: 22, duration: 600 },
    ]);

    // 用户听到了 BV2 的第 125.5 秒（旧全局时间 425.5）
    const saved = updateProgressState(null, { currentTime: 425.5 }, oldTracks);
    expect(saved.anchor).toEqual({ bvid: 'BV2', cid: 22, trackTime: 125.5 });

    // 热更新：列表最前面新增了一个 500 秒的视频 BV0
    const newTracks = makeTracks([
      { bvid: 'BV0', cid: 10, duration: 500 },
      { bvid: 'BV1', cid: 11, duration: 300 },
      { bvid: 'BV2', cid: 22, duration: 600 },
    ]);

    const calibrated = calibrateProgress(saved, newTracks);
    // 新偏移 = 500 + 300 + 125.5 = 925.5
    expect(calibrated.currentTime).toBe(925.5);
    expect(calibrated.duration).toBe(1400);
    expect(calibrated.anchor).toEqual({ bvid: 'BV2', cid: 22, trackTime: 125.5 });
    expect(calibrated.progress).toBeCloseTo(925.5 / 1400, 3);
  });

  it('合集删除前置视频并重新排序后，仍精确锁定原单集位置', () => {
    const saved = {
      id: 'prog_item_bilibili_merged',
      libraryItemId: 'item_bilibili_merged',
      duration: 1200,
      progress: 0.5,
      currentTime: 600,
      isFinished: false,
      lastUpdate: 1700000000000,
      anchor: { bvid: 'BV_TARGET', cid: 987654321, trackTime: 80 },
    };

    // 重排后 BV_TARGET 移到了第一位（startOffset = 0）
    const reorderedTracks = makeTracks([
      { bvid: 'BV_TARGET', cid: 987654321, duration: 400 },
      { bvid: 'BV_OTHER', cid: 111, duration: 500 },
    ]);

    const calibrated = calibrateProgress(saved, reorderedTracks);
    expect(calibrated.currentTime).toBe(80);
    expect(calibrated.duration).toBe(900);
    expect(calibrated.anchor).toEqual({ bvid: 'BV_TARGET', cid: 987654321, trackTime: 80 });
  });

  it('若原锚点对应视频已被删除，安全截断 currentTime 并重建锚点', () => {
    const saved = {
      id: 'prog_item_bilibili_merged',
      libraryItemId: 'item_bilibili_merged',
      duration: 1000,
      progress: 0.9,
      currentTime: 900,
      isFinished: false,
      lastUpdate: 1700000000000,
      anchor: { bvid: 'BV_DELETED', cid: 999, trackTime: 50 },
    };

    const shorterTracks = makeTracks([
      { bvid: 'BV_KEEP', cid: 100, duration: 300 },
    ]);

    const calibrated = calibrateProgress(saved, shorterTracks);
    expect(calibrated.currentTime).toBe(300);
    expect(calibrated.duration).toBe(300);
    expect(calibrated.anchor).toEqual({ bvid: 'BV_KEEP', cid: 100, trackTime: 300 });
  });

  it('支持将进度原子持久化读写到 progress.json', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'abs-progress-'));
    tempDirs.push(tmpDir);

    // 不存在时返回默认初始结构
    const initial = await loadProgress(tmpDir);
    expect(initial.currentTime).toBe(0);
    expect(initial.anchor).toBeNull();

    const tracks = makeTracks([{ bvid: 'BV1', cid: 101, duration: 500 }]);
    const updated = updateProgressState(initial, { currentTime: 123.45 }, tracks);
    await saveProgress(tmpDir, updated);

    const reloaded = await loadProgress(tmpDir);
    expect(reloaded.currentTime).toBe(123.45);
    expect(reloaded.anchor).toEqual({ bvid: 'BV1', cid: 101, trackTime: 123.45 });
  });
});
