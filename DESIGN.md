# bilibili-abs-bridge 架构与需求文档

## 1. 项目目标

构建一个私人使用的 Node.js 代理服务，将多个 Bilibili 合集、收藏夹及单视频按自定义顺序合并为 **Audiobookshelf 协议下的 1 本“有声书”**，供 iOS 端「音流」App 接入收听。

## 2. 核心需求

- **客户端**：iOS 音流 App（通过 Audiobookshelf 协议接入）。
- **单合集聚合**：所有配置的 B 站来源按顺序拍平为 1 本有声书，每个视频（及多分 P）映射为独立章节（Chapter / Track）。
- **自定义排序与过滤**：每个源支持基础排序（`asc` / `desc`）、按上传日期排序、按 BV 号排除（`exclude`）、按标题关键词排除（`exclude_keywords`）、自定义置顶排序（`custom_order`）。
- **免转码直出**：提取 B 站 DASH 纯音频流（优先 `30280` 192K AAC → `30232` 132K AAC → `30216` 64K AAC，避开无损 FLAC 和杜比），伪装为 `.m4a` + `Content-Type: audio/mp4`，完整透传 `Range` 请求头以支持进度条拖动。
- **服务端断点续播**：持久化保存到 `data/progress.json`，记录全局 `currentTime` 以及当前单集 `{ bvid, cid, trackTime }`。当列表热更新导致章节偏移时，自动按 `bvid + cid` 重新校准全局 `currentTime`，防止断点错位。
- **按需 LRU 本地缓存**：`data/cache/` 目录。命中缓存直接 `res.sendFile`；未命中时一边实时转发流，一边后台异步下载完整 `.tmp` 后重命名为 `.m4a`，超过 `max_size_mb` 上限时按 `atime` 自动清理最旧文件。
- **防连接泄漏**：监听客户端 `req.on('close')`，使用 `AbortController` 及时中断上游 B 站 CDN 拉流。

## 3. 技术栈与目录结构

- **运行环境**：Node.js 20+（ESM 模块，使用内置 `fetch` 和 `stream`，依赖仅 `express`、`js-yaml`）。
- **监听地址**：`0.0.0.0:3000`（适配 Docker 映射）。
- **数据目录**：通过环境变量 `DATA_DIR` 指定（默认 `./data`），统一存放 `config.yaml`、`progress.json` 和 `cache/`。
- **核心文件**：
  - `bili.js`：Wbi 签名、合集/收藏夹/分 P 抓取、排序过滤、音频直链内存缓存（30 分钟）。
  - `server.js`：Audiobookshelf 协议模拟（`/ping`、`/login`、`/api/authorize`、`/api/libraries`、`/api/items/:id`、`/api/items/:id/play`、`/api/me/progress/:itemId`、`/api/session/:id/sync` 等）、Range 流转发、LRU 缓存、`/api/refresh` 热重载、`/api/list` 调试输出。
  - `Dockerfile` & `.dockerignore`：基于 `node:20-alpine`。
  - `.github/workflows/docker.yml`：推送 `main` 自动构建并推送到 `ghcr.io/iloveoov356/bilibili-abs-bridge:latest`。

## 4. 推荐项目结构

bilibili-abs-bridge/
├── .github/
│ └── workflows/
│ └── docker.yml # CI：先跑 npm test，通过后再打包推送 GHCR
├── src/
│ ├── bili.js # Wbi 签名、合集/收藏夹抓取、自定义排序与过滤、直链缓存
│ ├── progress.js # 断点读写、合集变动后的防断点偏移校准
│ ├── cache.js # 后台异步下载、LRU 容量上限自动清理
│ ├── app.js # 导出 createApp()：Audiobookshelf 路由与 Range 流转发
│ └── server.js # 入口文件：加载配置、初始化列表并监听 0.0.0.0:3000
├── tests/
│ ├── bili.test.js # 排序/过滤、Wbi 签名、AAC 选流测试
│ ├── progress.test.js # 断点防偏移校准测试
│ ├── cache.test.js # LRU 缓存清理测试
│ └── api.test.js # ABS 鉴权、章节结构、206 Range 转发测试
├── data/ # 本地运行数据目录（必须加入 .gitignore）
│ ├── config.yaml # 你的真实配置（含 B 站 Cookie，严禁提交到 GitHub）
│ ├── progress.json # 自动生成的断点进度
│ └── cache/ # 自动生成的 .m4a 音频缓存
├── config.example.yaml # 配置模板（脱敏后提交到仓库）
├── DESIGN.md # 架构与需求文档（供 Antigravity 参考）
├── Dockerfile # 镜像构建文件（CMD 指向 src/server.js）
├── docker-compose.yml # VPS 部署编排文件
├── .dockerignore # 排除 node_modules、data、tests 等
├── .gitignore # 排除 node_modules、data/
└── package.json # 依赖与脚本（start / test）

## 6. 关键实现细节（防坑与体验优化）

### 6.1 防断点偏移校准逻辑（`src/progress.js`）

由于 Audiobookshelf 使用全局累计秒数（`currentTime`）记录单本有声书进度，当 `config.yaml` 增删视频、调整顺序或合集更新时，直接沿用旧 `currentTime` 会导致跳转错位。

- **存储结构（`data/progress.json`）**：在标准 ABS 进度字段外，增加 `anchor` 锚点字段：
  ```json
  {
    "id": "prog_item_bilibili_merged",
    "libraryItemId": "item_bilibili_merged",
    "duration": 36000,
    "progress": 0.25,
    "currentTime": 9000,
    "isFinished": false,
    "lastUpdate": 1700000000000,
    "anchor": {
      "bvid": "BV1xx411c7mD",
      "cid": 987654321,
      "trackTime": 125.5
    }
  }
  ```

## 6. 测试规范

- **测试框架**：`vitest`（配合 `supertest` 测试 Express 路由，作为 `devDependencies` 安装）。
- **可测试性设计**：
  - 将 Express 应用实例化与启动分离（例如 `app.js` 导出 `createApp()`，`server.js` 仅负责启动监听），避免在测试环境中占用端口或自动触发真实 B 站网络请求。
  - 所有外部网络请求统一通过 `vi.stubGlobal('fetch', ...)` 进行 Mock，不依赖真实 B 站 Cookie 或网络环境。
- **核心测试用例（`tests/` 目录）**：
  - **排序与过滤（`bili.test.js`）**：测试 `asc`/`desc` 排序、`exclude` BV 号排除、`exclude_keywords` 关键词过滤、`custom_order` 置顶排序及边界情况。
  - **Wbi 签名与选流（`bili.test.js`）**：测试 Wbi 混淆签名输出一致性，以及 DASH 音频流优先级选择（确保优先选 AAC、避开 FLAC/杜比）。
  - **断点防偏移（`progress.test.js`）**：测试合集增删或重排后，按 `bvid + cid` 重新校准全局 `currentTime` 的准确性。
  - **LRU 缓存清理（`cache.test.js`）**：使用临时目录测试超出 `max_size_mb` 时按 `atime` 删除最旧 `.m4a` 文件的逻辑。
  - **ABS 协议与 Range 转发（`api.test.js`）**：测试 `/login` 鉴权、`/api/items/:id` 章节结构、`/api/me/progress/:itemId` 进度更新以及 `/api/stream` 的 `206 Partial Content` 和 `Content-Type: audio/mp4` 响应头。
- **CI 集成**：在 `.github/workflows/docker.yml` 中，先执行 `npm ci && npm test`，测试全部通过后再构建并推送 Docker 镜像。
