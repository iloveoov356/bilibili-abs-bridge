/**
 * 服务端播放断点持久化与防偏移校准模块
 * 在 Audiobookshelf 标准全局进度字段之外维护 anchor ({ bvid, cid, trackTime })，
 * 当配置变更或合集更新导致章节偏移时，依据锚点自动重算全局 currentTime。
 */
import fs from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_ITEM_ID = 'item_bilibili_merged';

/**
 * 保留 3 位小数，避免浮点数运算产生长尾精度误差
 */
function roundTime(value) {
  return Math.round((Number(value) || 0) * 1000) / 1000;
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

/**
 * 计算全部章节累计总时长（秒）
 */
export function getTotalDuration(tracks = []) {
  return tracks.reduce((sum, t) => sum + Math.max(0, Number(t.duration) || 0), 0);
}

/**
 * 创建初始空进度对象（符合 Audiobookshelf mediaProgress 结构）
 */
export function createDefaultProgress(itemId = DEFAULT_ITEM_ID, duration = 0) {
  return {
    id: `prog_${itemId}`,
    libraryItemId: itemId,
    duration: roundTime(duration),
    progress: 0,
    currentTime: 0,
    isFinished: false,
    lastUpdate: Date.now(),
    anchor: null,
  };
}

/**
 * 将全局累计秒数 currentTime 映射为具体单集锚点 { bvid, cid, trackTime }
 */
export function calculateAnchor(currentTime, tracks = []) {
  if (!Array.isArray(tracks) || tracks.length === 0) {
    return null;
  }

  const totalDuration = getTotalDuration(tracks);
  const clampedTime = clamp(Number(currentTime) || 0, 0, totalDuration);

  // 顺序定位当前时间落入的章节区间 [start, start + duration)
  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i];
    const start = Number(track.startOffset) || 0;
    const duration = Math.max(0, Number(track.duration) || 0);
    const end = start + duration;
    const isLast = i === tracks.length - 1;

    if (clampedTime < end || isLast) {
      return {
        bvid: track.bvid,
        cid: Number(track.cid),
        trackTime: roundTime(clamp(clampedTime - start, 0, duration)),
      };
    }
  }

  const first = tracks[0];
  return {
    bvid: first.bvid,
    cid: Number(first.cid),
    trackTime: 0,
  };
}

/**
 * 列表加载或热更新后，依据旧 anchor (bvid + cid + trackTime) 重新校准全局 currentTime
 * 若原单集仍在列表中，则精准对齐到其新的 startOffset + trackTime；
 * 若原单集已被删除，则将旧 currentTime 截断到合法区间并重新生成锚点。
 */
export function calibrateProgress(savedProgress, tracks = [], itemId = DEFAULT_ITEM_ID) {
  const totalDuration = getTotalDuration(tracks);
  const base = savedProgress
    ? { ...savedProgress }
    : createDefaultProgress(itemId, totalDuration);

  base.id = base.id || `prog_${itemId}`;
  base.libraryItemId = base.libraryItemId || itemId;

  if (!Array.isArray(tracks) || tracks.length === 0) {
    return {
      ...base,
      duration: 0,
      currentTime: 0,
      progress: 0,
      isFinished: false,
      anchor: null,
    };
  }

  let newCurrentTime = clamp(Number(base.currentTime) || 0, 0, totalDuration);
  let newAnchor = null;

  // 优先按 bvid + cid 匹配原单集，防止增删改顺序导致的进度错位
  if (base.anchor && base.anchor.bvid && base.anchor.cid != null) {
    const matched = tracks.find(
      (t) => t.bvid === base.anchor.bvid && Number(t.cid) === Number(base.anchor.cid)
    );
    if (matched) {
      const trackTime = clamp(
        Number(base.anchor.trackTime) || 0,
        0,
        Math.max(0, Number(matched.duration) || 0)
      );
      newCurrentTime = roundTime((Number(matched.startOffset) || 0) + trackTime);
      newAnchor = {
        bvid: matched.bvid,
        cid: Number(matched.cid),
        trackTime: roundTime(trackTime),
      };
    }
  }

  // 兜底逻辑：原锚点对应视频已移除或无历史锚点时，基于安全区间重建锚点
  if (!newAnchor) {
    newCurrentTime = roundTime(clamp(newCurrentTime, 0, totalDuration));
    newAnchor = calculateAnchor(newCurrentTime, tracks);
  }

  const progressRatio = totalDuration > 0 ? clamp(newCurrentTime / totalDuration, 0, 1) : 0;
  const isFinished =
    Boolean(base.isFinished && progressRatio >= 0.999) ||
    (totalDuration > 0 && newCurrentTime >= totalDuration);

  return {
    ...base,
    duration: roundTime(totalDuration),
    currentTime: newCurrentTime,
    progress: roundTime(progressRatio),
    isFinished,
    anchor: newAnchor,
  };
}

/**
 * 合并客户端上报的进度补丁（currentTime / isFinished），并同步刷新 anchor 与 lastUpdate
 */
export function updateProgressState(currentProgress, patch = {}, tracks = [], itemId = DEFAULT_ITEM_ID) {
  const totalDuration = getTotalDuration(tracks);
  const base = currentProgress || createDefaultProgress(itemId, totalDuration);

  const effectiveDuration = totalDuration > 0 ? totalDuration : Number(patch.duration ?? base.duration) || 0;

  let nextTime =
    patch.currentTime !== undefined ? Number(patch.currentTime) : Number(base.currentTime) || 0;

  // 客户端直接标记为已听完且未传 currentTime 时，自动将进度置为总时长
  if (patch.isFinished === true && patch.currentTime === undefined) {
    nextTime = effectiveDuration;
  }

  nextTime = roundTime(clamp(nextTime, 0, effectiveDuration || Math.max(nextTime, 0)));

  const progressRatio =
    effectiveDuration > 0
      ? clamp(nextTime / effectiveDuration, 0, 1)
      : clamp(Number(patch.progress) || 0, 0, 1);

  const isFinished =
    patch.isFinished !== undefined
      ? Boolean(patch.isFinished)
      : effectiveDuration > 0 && nextTime >= effectiveDuration;

  const anchor = calculateAnchor(nextTime, tracks);

  return {
    id: base.id || `prog_${itemId}`,
    libraryItemId: base.libraryItemId || itemId,
    duration: roundTime(effectiveDuration),
    progress: roundTime(progressRatio),
    currentTime: nextTime,
    isFinished,
    lastUpdate: Date.now(),
    anchor,
  };
}

export function getProgressFilePath(dataDir) {
  return path.join(dataDir, 'progress.json');
}

/**
 * 从数据目录读取 progress.json，文件不存在时返回默认初始进度
 */
export async function loadProgress(dataDir, itemId = DEFAULT_ITEM_ID) {
  const filePath = getProgressFilePath(dataDir);
  try {
    const raw = await fs.readFile(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    return parsed;
  } catch (err) {
    if (err.code === 'ENOENT') {
      return createDefaultProgress(itemId, 0);
    }
    throw err;
  }
}

/**
 * 以原子方式将进度写入 progress.json（先写 .tmp 再 rename，防止进程异常退出写坏文件）
 */
export async function saveProgress(dataDir, progressData) {
  await fs.mkdir(dataDir, { recursive: true });
  const filePath = getProgressFilePath(dataDir);
  const tmpPath = `${filePath}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(progressData, null, 2), 'utf-8');
  await fs.rename(tmpPath, filePath);
  return progressData;
}
