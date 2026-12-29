#!/usr/bin/env node
/**
 * marytstudio — ArtCraft app sync
 *
 * Discovers every app on https://getartcraft.com/apps, finds its latest WebAssembly
 * web build on GitHub Releases, uploads it into the R2 bucket `marytstudio-apps`
 * and rewrites `catalog.json` — atomically switching the workbench to new versions.
 *
 * Usage:
 *   node scripts/sync-apps.mjs            # incremental sync (only new versions)
 *   node scripts/sync-apps.mjs --force    # re-upload every app
 *   node scripts/sync-apps.mjs --only photocraft,pdfcraft
 *   node scripts/sync-apps.mjs --dry-run  # only print what would happen
 *
 * Required env for uploads:
 *   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SITE = "https://getartcraft.com";
const APPS_PAGE = `${SITE}/apps`;
const BUCKET = process.env.R2_BUCKET || "marytstudio-apps";
const CATALOG_KEY = "catalog.json";
const CHANGELOG_KEY = "changelog.json";
const WRANGLER = process.env.WRANGLER_BIN || path.join(ROOT, "node_modules", ".bin", "wrangler");
const TMP = path.join(process.env.SYNC_TMP || os.tmpdir(), "marytstudio-sync");
const MAX_CONCURRENCY = Number(process.env.SYNC_CONCURRENCY || 3);

const argv = process.argv.slice(2);
const FORCE = argv.includes("--force") || ["1", "true", "yes"].includes(String(process.env.SYNC_FORCE || "").toLowerCase());
const DRY_RUN = argv.includes("--dry-run") || ["1", "true", "yes"].includes(String(process.env.SYNC_DRY_RUN || "").toLowerCase());
const ONLY = (() => {
  const arg = argv.find((a) => a.startsWith("--only="));
  const raw = arg ? arg.slice("--only=".length) : process.env.SYNC_ONLY || "";
  const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return list.length ? new Set(list) : null;
})();

const CATEGORY_ZH = {
  "image editor": "图像编辑",
  "vector illustration": "矢量插画",
  "video editor": "视频剪辑",
  "photo library & raw developer": "照片管理与 RAW 调色",
  "pdf workbench": "PDF 工作台",
  "motion graphics & vfx": "动态图形与特效",
  "2d vector animation": "2D 矢量动画",
  "page layout & publishing": "排版与出版",
  "interface design": "界面设计",
  "3d texture painting": "3D 贴图绘制",
  "procedural materials": "程序化材质",
  "digital audio workstation": "数字音频工作站",
  "word processing": "文字处理",
  "presentations & slide shows": "演示文稿",
  "computer-aided design & drafting": "CAD 设计制图",
  "stencil & cut preparation": "刻字与切割准备",
  "spreadsheets & data analysis": "电子表格与数据分析",
  "software exploration & creation": "软件探索与创建",
};

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".gif": "image/gif",
  ".txt": "text/plain; charset=utf-8",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function log(...args) {
  console.log(...args);
}

function mimeFor(file) {
  const lower = file.toLowerCase();
  const dot = lower.lastIndexOf(".");
  return (dot !== -1 && MIME[lower.slice(dot)]) || "application/octet-stream";
}

async function fetchText(url, { retries = 3, timeoutMs = 30_000 } = {}) {
  let lastErr;
  for (let i = 1; i <= retries; i++) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      const resp = await fetch(url, {
        signal: ctrl.signal,
        headers: { "User-Agent": "marytstudio-sync/1.0 (+https://github.com/necker14/marytstudio)" },
      });
      clearTimeout(timer);
      if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${url}`);
      return await resp.text();
    } catch (err) {
      lastErr = err;
      if (i < retries) await new Promise((r) => setTimeout(r, 1200 * i));
    }
  }
  throw lastErr;
}

async function downloadToFile(url, dest, { retries = 3 } = {}) {
  let lastErr;
  for (let i = 1; i <= retries; i++) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15 * 60_000);
      const resp = await fetch(url, {
        signal: ctrl.signal,
        redirect: "follow",
        headers: { "User-Agent": "marytstudio-sync/1.0 (+https://github.com/necker14/marytstudio)" },
      });
      clearTimeout(timer);
      if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${url}`);
      const buf = Buffer.from(await resp.arrayBuffer());
      await writeFile(dest, buf);
      return buf.length;
    } catch (err) {
      lastErr = err;
      if (i < retries) await new Promise((r) => setTimeout(r, 2000 * i));
    }
  }
  throw lastErr;
}

/* ---------- wrangler helpers ---------- */

function wranglerEnv() {
  const env = { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" };
  if (!env.CLOUDFLARE_API_TOKEN) {
    throw new Error("缺少 CLOUDFLARE_API_TOKEN 环境变量（需要 Workers R2 Storage 写权限）");
  }
  return env;
}

async function wrangler(args, { allowFail = false, quiet = true, retries = 3 } = {}) {
  if (DRY_RUN) {
    if (!quiet) log(`  [dry-run] wrangler ${args.join(" ")}`);
    return { ok: true, stdout: "", stderr: "" };
  }
  let lastErr = null;
  let lastDetail = "";
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const { stdout, stderr } = await execFileAsync(WRANGLER, args, {
        cwd: ROOT,
        env: wranglerEnv(),
        maxBuffer: 1024 * 1024 * 32,
        timeout: 10 * 60_000,
      });
      return { ok: true, stdout, stderr };
    } catch (err) {
      lastErr = err;
      const detail = (err.stderr || err.stdout || err.message || "").toString().trim().slice(0, 800);
      lastDetail = detail;
      const transient = /fetch failed|ECONNRESET|ETIMEDOUT|socket hang up|network|502|503|504|429|timeout/i.test(detail);
      if (!transient || attempt === retries) break;
      await new Promise((r) => setTimeout(r, 1500 * attempt + Math.random() * 800));
    }
  }
  if (allowFail) return { ok: false, stdout: lastErr?.stdout || "", stderr: lastErr?.stderr || String(lastErr) };
  throw new Error(`wrangler ${args.slice(0, 4).join(" ")} 失败：${lastDetail}`);
}

async function r2Put(key, file, contentType, cacheControl) {
  const args = ["r2", "object", "put", `${BUCKET}/${key}`, "--file", file, "--content-type", contentType, "--remote", "--force"];
  if (cacheControl) args.push("--cache-control", cacheControl);
  return wrangler(args);
}

async function r2Get(key, file) {
  await rm(file, { force: true });
  const res = await wrangler(["r2", "object", "get", `${BUCKET}/${key}`, "--file", file, "--remote"], { allowFail: true });
  if (!res.ok || !existsSync(file)) return null;
  return file;
}

async function r2Delete(key) {
  return wrangler(["r2", "object", "delete", `${BUCKET}/${key}`, "--remote", "--force"], { allowFail: true });
}

async function mapPool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

/* ---------- ArtCraft scraping ---------- */

function decodeEntities(s) {
  return String(s || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&#x2F;/g, "/")
    .replace(/&nbsp;/g, " ")
    .trim();
}

async function discoverApps() {
  const html = await fetchText(APPS_PAGE);
  const slugs = [];
  const categories = new Map();

  // Card pattern: data-track-app_name="photocraft" ... <p class="hud-label truncate text-faint">Image editor</p>
  const cardRe = /data-track-app_name="([a-z0-9-]+)"[\s\S]{0,1200}?<p class="hud-label truncate text-faint">([^<]+)<\/p>/g;
  for (const m of html.matchAll(cardRe)) {
    const slug = m[1];
    if (!slugs.includes(slug)) slugs.push(slug);
    if (!categories.has(slug)) categories.set(slug, decodeEntities(m[2]));
  }
  // Fallback: any /apps/<slug> link
  for (const m of html.matchAll(/href="\/apps\/([a-z0-9-]+)"/g)) {
    const slug = m[1];
    if (!slugs.includes(slug)) slugs.push(slug);
  }
  return slugs.map((slug, i) => ({ slug, order: i + 1, category: categories.get(slug) || "" }));
}

async function fetchAppMeta({ slug, order, category }) {
  const url = `${SITE}/apps/${slug}`;
  const html = await fetchText(url);
  const unescaped = html.replace(/\\\\/g, "\\").replace(/\\"/g, '"');

  // JSON-LD blocks: first is the site-level ArtCraft entry, the second is the app itself.
  let ld = {};
  for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    try {
      const data = JSON.parse(m[1]);
      if (data && data.name && data.name !== "ArtCraft") {
        ld = data;
        break;
      }
    } catch {
      /* ignore malformed block */
    }
  }

  const zipMatch = unescaped.match(
    new RegExp(`https://github\\.com/storytold/${slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/releases/download/[^"\\ ]*-web-[^"\\ ]*\\.zip`),
  );
  const repoMatch = (ld.sameAs || []).find((u) => typeof u === "string" && u.startsWith("https://github.com/storytold/"));

  let status = "";
  for (const candidate of ["Early alpha", "In development", "Beta", "Stable"]) {
    if (html.includes(`>${candidate}<`) || html.includes(candidate)) {
      status = candidate;
      break;
    }
  }

  return {
    slug,
    order,
    name: ld.name || slug,
    category: category || "",
    categoryZh: CATEGORY_ZH[(category || "").toLowerCase()] || category || "",
    description: ld.description || "",
    status,
    version: ld.softwareVersion || null,
    os: ld.operatingSystem || "",
    webZip: zipMatch ? zipMatch[0] : null,
    iconSource: `${SITE}/images/apps/${slug}/icon.webp`,
    page: url,
    repo: repoMatch || `https://github.com/storytold/${slug}`,
  };
}

/* ---------- File helpers ---------- */

async function listFiles(dir, base = "") {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...(await listFiles(path.join(dir, entry.name), rel)));
    } else if (entry.isFile()) {
      const info = await stat(path.join(dir, entry.name));
      out.push({ rel, size: info.size });
    }
  }
  return out;
}

function stampNow() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}`;
}

/* ---------- Main ---------- */

async function main() {
  const started = Date.now();
  if (!existsSync(WRANGLER)) {
    throw new Error(`找不到 wrangler：${WRANGLER}，请先在仓库根目录执行 npm install`);
  }
  if (!DRY_RUN) wranglerEnv();

  await mkdir(TMP, { recursive: true });

  log(`[1/5] 读取 getartcraft.com/apps 应用列表…`);
  let discovered = await discoverApps();
  if (ONLY) {
    const known = new Set(discovered.map((d) => d.slug));
    for (const extra of ONLY) {
      if (!known.has(extra)) discovered.push({ slug: extra, order: 999, category: "" });
    }
  }
  log(`      发现 ${discovered.length} 个应用：${discovered.map((d) => d.slug).join(", ")}`);

  log(`[2/5] 抓取各应用页元数据…`);
  const metas = await mapPool(discovered, 4, async (d) => {
    try {
      return await fetchAppMeta(d);
    } catch (err) {
      log(`      ! ${d.slug} 元数据抓取失败：${err.message}`);
      return { ...d, name: d.slug, description: "", status: "", version: null, webZip: null, page: `${SITE}/apps/${d.slug}`, repo: "", iconSource: `${SITE}/images/apps/${d.slug}/icon.webp` };
    }
  });

  log(`[3/5] 读取线上 catalog.json…`);
  const prevCatalogPath = path.join(TMP, "catalog.prev.json");
  let prevCatalog = null;
  const got = await r2Get(CATALOG_KEY, prevCatalogPath);
  if (got) {
    try {
      prevCatalog = JSON.parse(await readFile(got, "utf8"));
    } catch {
      prevCatalog = null;
    }
  }
  const prevApps = new Map((prevCatalog?.apps || []).map((a) => [a.slug, a]));
  log(`      线上已有 ${prevApps.size} 个应用记录`);

  const stamp = stampNow();
  const nextApps = [];
  const changed = [];
  const removed = [];

  for (const meta of metas) {
    if (ONLY && !ONLY.has(meta.slug)) {
      // keep untouched entries exactly as they were
      if (prevApps.has(meta.slug)) nextApps.push(prevApps.get(meta.slug));
      continue;
    }
    const prev = prevApps.get(meta.slug) || null;
    const base = {
      slug: meta.slug,
      order: meta.order,
      name: meta.name,
      category: meta.category,
      categoryZh: meta.categoryZh,
      description: meta.description,
      status: meta.status,
      version: meta.version,
      os: meta.os,
      web: Boolean(meta.webZip),
      webZip: meta.webZip,
      page: meta.page,
      repo: meta.repo,
      icon: prev?.icon || `/icons/${meta.slug}.webp`,
      gen: null,
      files: [],
      fileCount: 0,
      size: 0,
      updatedAt: prev?.updatedAt || null,
    };

    if (!meta.webZip) {
      log(`  · ${meta.slug.padEnd(16)} 无 Web 构建（仅桌面版）`);
      // Still mirror the icon so desktop-only cards look right in the portal.
      if (!DRY_RUN && (FORCE || !prev?.iconUploaded)) {
        try {
          const iconPath = path.join(TMP, `${meta.slug}-icon.webp`);
          await downloadToFile(meta.iconSource, iconPath, { retries: 2 });
          await r2Put(`icons/${meta.slug}.webp`, iconPath, "image/webp");
          base.iconUploaded = true;
        } catch (err) {
          log(`      ! ${meta.slug} 图标下载失败：${err.message}`);
          base.iconUploaded = prev?.iconUploaded || false;
        }
      } else if (!DRY_RUN) {
        base.iconUploaded = true;
      }
      nextApps.push(base);
      if (prev && prev.gen) changed.push({ slug: meta.slug, action: "removed-web" });
      continue;
    }

    const unchanged =
      !FORCE &&
      prev &&
      prev.gen &&
      prev.version === meta.version &&
      prev.webZip === meta.webZip &&
      Array.isArray(prev.files) &&
      prev.files.length > 0;

    if (unchanged) {
      log(`  · ${meta.slug.padEnd(16)} v${meta.version} 已是最新（${prev.files.length} 个文件）`);
      nextApps.push({
        ...base,
        gen: prev.gen,
        files: prev.files,
        fileCount: prev.fileCount ?? prev.files.length,
        size: prev.size ?? 0,
        updatedAt: prev.updatedAt || prevCatalog?.generatedAt || null,
        icon: prev.icon || `/icons/${meta.slug}.webp`,
        iconUploaded: prev.iconUploaded ?? true,
      });
      continue;
    }

    // New version → download, unpack, upload under a fresh generation prefix.
    const gen = `${meta.version}-${stamp}-${createHash("sha1").update(meta.webZip).digest("hex").slice(0, 4)}`;
    const zipPath = path.join(TMP, `${meta.slug}.zip`);
    const extractDir = path.join(TMP, `extract-${meta.slug}`);

    log(`  · ${meta.slug.padEnd(16)} v${meta.version} → 新版本，开始下载 ${meta.webZip.split("/").pop()}`);
    await rm(extractDir, { recursive: true, force: true });
    await mkdir(extractDir, { recursive: true });

    const zipBytes = await downloadToFile(meta.webZip, zipPath);
    await execFileAsync("unzip", ["-q", "-o", zipPath, "-d", extractDir], { maxBuffer: 1024 * 1024 * 64 });

    // The zip usually contains a single top-level folder.
    let siteRoot = extractDir;
    const top = await readdir(extractDir, { withFileTypes: true });
    if (top.length === 1 && top[0].isDirectory()) siteRoot = path.join(extractDir, top[0].name);

    const files = await listFiles(siteRoot);
    if (!files.some((f) => f.rel === "index.html")) {
      throw new Error(`${meta.slug} 的 Web 构建里没有 index.html（zip=${meta.webZip}）`);
    }
    const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
    const biggest = files.reduce((m, f) => (f.size > m.size ? f : m), { rel: "", size: 0 });
    log(`      解包得到 ${files.length} 个文件 / ${(totalBytes / 1048576).toFixed(1)} MB（最大：${biggest.rel} ${(biggest.size / 1048576).toFixed(1)} MB）`);

    if (!DRY_RUN) {
      let done = 0;
      await mapPool(files, MAX_CONCURRENCY, async (f) => {
        const key = `apps/${meta.slug}/${gen}/${f.rel}`;
        await r2Put(key, path.join(siteRoot, f.rel), mimeFor(f.rel));
        done++;
        if (done % 5 === 0 || done === files.length) {
          log(`      上传 ${meta.slug}：${done}/${files.length}`);
        }
      });

      // Mirror the icon as well.
      try {
        const iconPath = path.join(TMP, `${meta.slug}-icon.webp`);
        await downloadToFile(meta.iconSource, iconPath, { retries: 2 });
        await r2Put(`icons/${meta.slug}.webp`, iconPath, "image/webp");
      } catch (err) {
        log(`      ! ${meta.slug} 图标下载失败（保留旧图标）：${err.message}`);
      }
    }

    // Remove the zip/extracted copy to keep runner disk usage small.
    await rm(zipPath, { force: true });
    await rm(extractDir, { recursive: true, force: true });

    const entry = {
      ...base,
      gen,
      files: files.map((f) => f.rel),
      fileCount: files.length,
      size: totalBytes,
      zipBytes,
      updatedAt: new Date().toISOString(),
      iconUploaded: true,
    };
    nextApps.push(entry);
    changed.push({ slug: meta.slug, action: prev?.gen ? "updated" : "added", from: prev?.version || null, to: meta.version, gen, oldGen: prev?.gen || null, oldFiles: prev?.files || [] });
  }

  // Preserve apps that disappeared upstream? Drop them from catalog (site is source of truth).
  for (const [slug, prev] of prevApps) {
    if (!nextApps.some((a) => a.slug === slug)) {
      removed.push({ slug, oldGen: prev.gen, oldFiles: prev.files || [] });
    }
  }

  const catalog = {
    schema: 1,
    generatedAt: new Date().toISOString(),
    source: APPS_PAGE,
    site: "https://maryt.indevs.in",
    repo: "https://github.com/necker14/marytstudio",
    apps: nextApps,
  };

  log(`[4/5] 写入 catalog.json…`);
  const catalogPath = path.join(TMP, "catalog.json");
  await writeFile(catalogPath, JSON.stringify(catalog, null, 2) + "\n");
  await r2Put(CATALOG_KEY, catalogPath, "application/json; charset=utf-8", "no-cache");

  log(`[5/5] 清理旧版本文件…`);
  const toClean = [];
  for (const c of changed) {
    if (c.action === "updated" && c.oldGen) {
      for (const f of c.oldFiles) toClean.push(`apps/${c.slug}/${c.oldGen}/${f}`);
    }
    if (c.action === "updated" && c.oldGen && c.slug) {
      // also drop any old files that disappeared from the new build (covered by oldFiles)
    }
  }
  for (const r of removed) {
    if (r.oldGen) for (const f of r.oldFiles) toClean.push(`apps/${r.slug}/${r.oldGen}/${f}`);
  }
  let cleaned = 0;
  if (!DRY_RUN) {
    await mapPool(toClean, 4, async (key) => {
      const res = await r2Delete(key);
      if (res.ok) cleaned++;
    });
  }
  log(`      清理 ${cleaned}/${toClean.length} 个旧文件`);

  // Keep an append-only changelog in R2 so the /changelog page always reflects app updates.
  try {
    const changelogPrevPath = path.join(TMP, "changelog.prev.json");
    let prevChangelog = null;
    if (await r2Get(CHANGELOG_KEY, changelogPrevPath)) {
      try {
        prevChangelog = JSON.parse(await readFile(changelogPrevPath, "utf8"));
      } catch {
        prevChangelog = null;
      }
    }
    const nowIso = catalog.generatedAt;
    const newEntries = [];
    for (const c of changed) {
      const app = nextApps.find((a) => a.slug === c.slug);
      // Forced re-upload with the same version is not a real app update.
      if (c.action === "updated" && c.from === c.to) continue;
      newEntries.push({
        at: nowIso,
        slug: c.slug,
        name: app?.name || c.slug,
        action: c.action === "removed-web" ? "web-removed" : c.action,
        from: c.from || null,
        to: c.to || null,
        version: c.to || null,
        categoryZh: app?.categoryZh || "",
      });
    }
    for (const r of removed) {
      const old = prevApps.get(r.slug);
      newEntries.push({
        at: nowIso,
        slug: r.slug,
        name: old?.name || r.slug,
        action: "removed",
        from: old?.version || null,
        to: null,
        version: null,
        categoryZh: old?.categoryZh || "",
      });
    }
    let entries;
    if (prevChangelog && Array.isArray(prevChangelog.entries)) {
      entries = [...newEntries, ...prevChangelog.entries];
    } else {
      // First time: seed with every web app currently available on the workbench.
      const seeded = [...nextApps]
        .filter((a) => a.gen)
        .sort((x, y) => (x.order || 999) - (y.order || 999))
        .map((a) => ({
          at: a.updatedAt || catalog.generatedAt,
          slug: a.slug,
          name: a.name || a.slug,
          action: "initial",
          from: null,
          to: a.version || null,
          version: a.version || null,
          categoryZh: a.categoryZh || "",
        }));
      entries = [...newEntries, ...seeded];
    }
    entries = entries.slice(0, 200);
    if (!prevChangelog || newEntries.length > 0) {
      const changelog = {
        schema: 1,
        updatedAt: newEntries.length ? nowIso : prevChangelog?.updatedAt || nowIso,
        entries,
      };
      const changelogPath = path.join(TMP, "changelog.json");
      await writeFile(changelogPath, JSON.stringify(changelog, null, 2) + "\n");
      await r2Put(CHANGELOG_KEY, changelogPath, "application/json; charset=utf-8", "no-cache");
      log(`      更新日志：${prevChangelog ? `新增 ${newEntries.length} 条` : `首次生成（${entries.length} 条）`}`);
    } else {
      log(`      更新日志：无新变化`);
    }
  } catch (err) {
    log(`      ! 更新日志写入失败（不影响同步）：${err.message}`);
  }

  const webCount = nextApps.filter((a) => a.gen).length;
  log("");
  log(`完成：${nextApps.length} 个应用（${webCount} 个 Web 版），本次变更 ${changed.length} 项，移除 ${removed.length} 项，用时 ${((Date.now() - started) / 1000).toFixed(1)}s${DRY_RUN ? "（dry-run，未真正上传）" : ""}`);
  for (const c of changed) {
    log(`  - ${c.slug}: ${c.action}${c.from && c.to ? ` v${c.from} → v${c.to}` : ""}`);
  }
  for (const r of removed) log(`  - ${r.slug}: removed`);

  // Machine-readable report for CI step summaries.
  const report = {
    generatedAt: catalog.generatedAt,
    total: nextApps.length,
    web: webCount,
    changed,
    removed,
    apps: nextApps.map((a) => ({ slug: a.slug, name: a.name, version: a.version, gen: a.gen, fileCount: a.fileCount, size: a.size })),
  };
  await writeFile(path.join(TMP, "sync-report.json"), JSON.stringify(report, null, 2));
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = [
      "### marytstudio 应用同步",
      "",
      `- 应用总数：**${nextApps.length}**（Web 在线 **${webCount}**）`,
      `- 本次变更：**${changed.length}**`,
      ...changed.map((c) => `  - \`${c.slug}\`: ${c.action}${c.from && c.to ? ` v${c.from} → v${c.to}` : ""}`),
      ...(removed.length ? [`- 下架：${removed.map((r) => `\`${r.slug}\``).join(", ")}`] : []),
      "",
    ];
    await writeFile(process.env.GITHUB_STEP_SUMMARY, lines.join("\n"), { flag: "a" });
  }
}

main().catch((err) => {
  console.error("同步失败：", err);
  process.exit(1);
});