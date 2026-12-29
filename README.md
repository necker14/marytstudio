# marytstudio

**一个入口，打开 [ArtCraft](https://getartcraft.com/apps) 全套开源创作应用。** 纯 Web 工作台，托管在 Cloudflare Workers + R2，访问地址 → **https://maryt.indevs.in**

<div align="left">
  <img alt="Cloudflare Workers" src="https://img.shields.io/badge/Cloudflare-Workers%20%2B%20R2-f38020?logo=cloudflare&logoColor=white">
  <img alt="GitHub Actions" src="https://img.shields.io/badge/Auto%20Sync-GitHub%20Actions-2088ff?logo=githubactions&logoColor=white">
  <img alt="Pure Web" src="https://img.shields.io/badge/Apps-WebAssembly-654ff0?logo=webassembly&logoColor=white">
</div>

## 它是什么

[getartcraft.com](https://getartcraft.com/apps) 的 18 个 Crafting Apps（PhotoCraft、VectorCraft、LightCraft、PdfCraft、EffectCraft、DesignCraft、FigCraft、TextureCraft、MaterialCraft、SoundCraft、WordCraft、DeckCraft、CADCraft、GridCraft、Craft Anything、FilmCraft 等）多数官方提供 WebAssembly 构建。marytstudio 把它们聚合到一个工作台：

- **深色工作台门户**：应用网格、搜索、筛选（在线可用 / 仅桌面版）、版本与状态徽标，点击「打开」直接在**新窗口**运行应用，卡片简介完整显示。
- **应用直链**：`https://maryt.indevs.in/apps/<slug>/`（例如 `/apps/photocraft/`），也可直接嵌入其它页面。
- **自动更新**：定时任务每日 4 次抓取 getartcraft.com 应用页 → 发现新版本 → 下载最新 Web 构建 → 上传 R2 → 原子切换 `catalog.json`。
- **更新日志**：`/changelog` 页面自动记录每次应用同步变化（更新 / 上架 / 下架），由同步脚本写入 R2 的 `changelog.json`。
- **自动部署**：工作台代码推送到 `main` 分支后，GitHub Actions 自动 `wrangler deploy` 到 Cloudflare。

## 架构

```
GitHub Repo (necker14/marytstudio)
│
├── push to main ──────────────► GitHub Actions: deploy.yml ──► wrangler deploy
│                                                               │
│                                                               ▼
│                                              Cloudflare Worker `marytstudio`
│                                               ├─ 静态门户 ./public (ASSETS)
│                                               ├─ /api/apps      ← R2 catalog.json
│                                               ├─ /api/changelog ← R2 changelog.json
│                                               ├─ /apps/<slug>/… ← R2 apps/<slug>/<gen>/…
│                                               └─ /icons/<slug>.webp ← R2 icons/
│                                                               ▲
└── cron 每 6 小时 ────────────► GitHub Actions: sync-apps.yml ─┤
                                   scripts/sync-apps.mjs       │
                                   ├─ 抓取 getartcraft.com/apps（发现新应用）
                                   ├─ 抓取各应用页（名称/描述/版本/状态/Web zip 链接）
                                   ├─ 下载最新 *-web-*.zip → 解包
                                   └─ 上传 R2（wrangler r2 object put）──┘
```

### 为什么是 R2 而不是静态资产

16 个 Web 应用打包后约 560 MB（解包后约 1 GB+），超过 Workers/Pages 静态资产单文件 25 MiB 与总量限制，因此应用二进制放在 **R2 桶 `marytstudio-apps`**，由 Worker 按路径流式返回，并：

- 按扩展名设置 `Content-Type`（`.wasm` → `application/wasm`，`.part-*` → `application/octet-stream`）；
- 带内容哈希的文件（`*-<hash>.js`、`*-<hash>_bg.wasm`、`*.part-aa`）设置 `Cache-Control: immutable` 并缓存在边缘 Cache API；
- `index.html`、`parts.txt`、`app/<slug>-web.js` 设置 `no-cache` + `ETag` 协商缓存；
- 每次同步把新版本写到独立前缀 `apps/<slug>/<version>-<timestamp>-<hash>/`，全部上传成功后才更新 `catalog.json` 切换，失败不会影响线上旧版本；切换后再清理旧前缀。

### R2 对象布局

```
catalog.json                          # 应用目录（/api/apps 返回它）
changelog.json                        # 应用更新日志（/api/changelog 返回它）
icons/<slug>.webp                     # 应用图标（自 getartcraft.com 镜像）
apps/<slug>/<gen>/index.html          # 单个应用的 Web 构建（原始 zip 内容）
apps/<slug>/<gen>/app/…               # 如 photocraft 的 wasm 分片 part-aa / part-ab
```

## 目录结构

```
├── public/                   # 工作台门户（index.html / styles.css / app.js / changelog/ 更新日志 / brand/ 品牌素材）
├── src/index.js              # Cloudflare Worker：路由、R2 代理、缓存、目录与更新日志 API
├── scripts/sync-apps.mjs     # 应用同步脚本（抓取 → 下载 → 解包 → 上传 R2 → 写 catalog.json / changelog.json）
├── .github/workflows/
│   ├── deploy.yml            # push main → wrangler deploy
│   └── sync-apps.yml         # 每 6 小时 / 手动触发 → 同步 ArtCraft 应用
├── wrangler.jsonc            # Worker 配置（assets、R2 绑定、自定义域名 maryt.indevs.in）
└── package.json
```

## 本地开发

```bash
npm install
npm run dev            # wrangler dev（本地模拟 R2；线上数据需 npm run dev:remote）
npm run deploy         # 部署 Worker（需 CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID）
npm run sync           # 同步应用（增量）
npm run sync:force     # 强制重传全部应用
node scripts/sync-apps.mjs --only=photocraft   # 只同步指定应用
node scripts/sync-apps.mjs --dry-run           # 只探测，不上传
```

## GitHub Actions 所需 Secrets

| Secret | 说明 |
|---|---|
| `CLOUDFLARE_API_TOKEN` | Cloudflare API Token：Workers Scripts:Edit、Workers R2 Storage:Edit/Read、Workers Routes:Edit、Zone:Read（限定 `maryt.indevs.in` 区域） |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare Account ID |

## 手动触发同步

仓库 **Actions → Sync ArtCraft apps → Run workflow**：
- `force`：强制重新下载全部应用的 Web 构建；
- `only`：逗号分隔的 slug，如 `photocraft,pdfcraft`。

## 许可

工作台代码：MIT。各 ArtCraft 应用本身为各自开源许可（MIT / Apache-2.0 等），原始版权归 ArtCraft（storytold）所有；本仓库仅托管其官方发布的 Web 构建。