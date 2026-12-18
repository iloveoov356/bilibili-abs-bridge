/**
 * 服务启动入口文件
 * 负责读取 DATA_DIR/config.yaml、加载并校准断点进度、初始化 B 站章节列表，
 * 以及在 0.0.0.0:3000 上启动 HTTP 监听。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import yaml from 'js-yaml';
import { createApp } from './app.js';
import { fetchAllTracks } from './bili.js';
import {
  DEFAULT_ITEM_ID,
  calibrateProgress,
  loadProgress,
  saveProgress,
} from './progress.js';

const DATA_DIR = path.resolve(process.env.DATA_DIR || './data');
const CONFIG_PATH = path.join(DATA_DIR, 'config.yaml');

/**
 * 读取并解析 YAML 配置文件
 */
export async function loadConfigFile(configPath = CONFIG_PATH) {
  const raw = await fs.readFile(configPath, 'utf-8');
  return yaml.load(raw) || {};
}

/**
 * 启动服务主流程：加载配置 -> 抓取来源 -> 校准断点 -> 启动监听
 */
async function start() {
  let config;
  try {
    config = await loadConfigFile();
  } catch (err) {
    if (err.code === 'ENOENT') {
      console.error(
        `[bilibili-abs-bridge] 配置文件不存在: ${CONFIG_PATH}\n` +
          `请参考 config.example.yaml 创建 ${CONFIG_PATH} 后重新启动。`
      );
      process.exit(1);
    }
    throw err;
  }

  const itemId = config?.book?.id || DEFAULT_ITEM_ID;
  const savedProgress = await loadProgress(DATA_DIR, itemId);

  // 初始化抓取所有配置的 B 站来源；若网络异常则降级为空列表启动，后续可通过 /api/refresh 重试
  console.log('[bilibili-abs-bridge] 正在初始化 B 站媒体列表...');
  let initialTracks = [];
  try {
    initialTracks = await fetchAllTracks(config.sources || [], config?.bilibili?.cookie || '');
    console.log(`[bilibili-abs-bridge] 已加载 ${initialTracks.length} 个章节`);
  } catch (err) {
    console.error('[bilibili-abs-bridge] 初始化拉取 B 站列表失败，将以空列表启动:', err.message);
  }

  // 启动时按最新列表校准持久化断点，避免上次关机后配置变更造成进度错位
  const calibratedProgress = calibrateProgress(savedProgress, initialTracks, itemId);
  await saveProgress(DATA_DIR, calibratedProgress);

  const app = createApp({
    config,
    dataDir: DATA_DIR,
    initialTracks,
    initialProgress: calibratedProgress,
    loadConfigFn: () => loadConfigFile(CONFIG_PATH),
  });

  // 固定监听 0.0.0.0 以适配 Docker 容器端口映射
  const port = Number(process.env.PORT || config?.server?.port || 3000);
  const host = '0.0.0.0';

  app.listen(port, host, () => {
    console.log(`[bilibili-abs-bridge] 服务已启动: http://${host}:${port}`);
    console.log(`[bilibili-abs-bridge] 数据目录: ${DATA_DIR}`);
  });
}

start().catch((err) => {
  console.error('[bilibili-abs-bridge] 启动失败:', err);
  process.exit(1);
});
