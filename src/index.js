/**
 * marytstudio — Cloudflare Worker
 *
 * Routes:
 *   GET /api/apps            → catalog of ArtCraft apps (from R2 `catalog.json`)
 *   GET /api/changelog       → app update history (from R2 `changelog.json`)
 *   GET /api/health          → health / sync summary
 *   GET /icons/<slug>.<ext>  → mirrored app icons (R2 `icons/…`)
 *   GET /apps/<slug>/…       → WebAssembly builds of the apps (R2 `apps/<slug>/<gen>/…`)
 *   everything else          → static portal assets (./public via ASSETS binding)
 */

const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const ICON_RE = /^[a-z0-9][a-z0-9-]*\.(webp|png|jpg|jpeg|svg)$/;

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
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
};

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
};

// Per-isolate cache for the catalog (R2 is fast, this just saves a read per asset request).
let catalogCache = { data: null, at: 0 };
const CATALOG_TTL_MS = 30_000;

function mimeFor(path) {
  const lower = path.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot === -1) return "application/octet-stream";
  return MIME[lower.slice(dot)] || "application/octet-stream";
}

function isHashed(path) {
  // Names produced by the ArtCraft web packaging carry a content hash:
  //   photocraft-web-boot-a84ceaca6ab37a7e_bg.wasm
  //   photocraft-web-546203b0e836c332.part-aa
  //   coolapp-web-b7f7b2f0a7f2a1d0.js
  return /-[0-9a-f]{8,}(?=[_.-])/.test(path) || /\.part-[a-z]+$/.test(path);
}

function cacheControlFor(path) {
  const name = path.split("/").pop() || "";
  if (name === "index.html" || name === "parts.txt" || name === "manifest.txt") return "no-cache";
  if (isHashed(path)) return "public, max-age=31536000, immutable";
  return "no-cache";
}

function textResponse(text, status = 200, extra = {}) {
  return new Response(text, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", ...SECURITY_HEADERS, ...extra },
  });
}

function jsonResponse(data, extra = {}) {
  return new Response(JSON.stringify(data), {
    headers: { "Content-Type": "application/json; charset=utf-8", ...SECURITY_HEADERS, ...extra },
  });
}

function htmlNotFound(message) {
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>404 · MARYT Studio</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0c10;color:#e8ebf2;font:16px/1.6 system-ui,-apple-system,"PingFang SC",sans-serif;text-align:center}
main{padding:32px}a{color:#8fa8ff;text-decoration:none}a:hover{text-decoration:underline}
code{color:#9aa3b2;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px}</style></head>
<body><main><h1 style="font-size:22px;margin:0 0 8px">404</h1>
<p style="color:#9aa3b2;margin:0 0 18px">${message}</p>
<p><a href="/">← 返回 MARYT Studio 工作台</a></p></main></body></html>`;
  return new Response(html, {
    status: 404,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...SECURITY_HEADERS },
  });
}

async function getCatalog(env, { fresh = false } = {}) {
  const now = Date.now();
  if (!fresh && catalogCache.data && now - catalogCache.at < CATALOG_TTL_MS) {
    return catalogCache.data;
  }
  const obj = await env.APPS.get("catalog.json");
  if (!obj) return null;
  try {
    const data = await obj.json();
    catalogCache = { data, at: now };
    return data;
  } catch {
    return null;
  }
}

async function handleAppsApi(env) {
  const catalog = await getCatalog(env, { fresh: true });
  if (!catalog) {
    return jsonResponse(
      { schema: 1, apps: [], generatedAt: null, note: "catalog.json 尚未生成，等待首次同步" },
      { "Cache-Control": "no-store" },
    );
  }
  return jsonResponse(catalog, { "Cache-Control": "public, max-age=60" });
}

async function handleChangelogApi(env) {
  const obj = await env.APPS.get("changelog.json");
  if (!obj) {
    return jsonResponse({ schema: 1, updatedAt: null, entries: [] }, { "Cache-Control": "no-store" });
  }
  try {
    const data = await obj.json();
    return jsonResponse(data, { "Cache-Control": "public, max-age=60" });
  } catch {
    return jsonResponse({ schema: 1, updatedAt: null, entries: [] }, { "Cache-Control": "no-store" });
  }
}

async function handleHealth(env) {
  const catalog = await getCatalog(env, { fresh: true });
  const apps = catalog?.apps || [];
  return jsonResponse(
    {
      ok: true,
      service: "marytstudio",
      apps: apps.length,
      webApps: apps.filter((a) => a.gen).length,
      generatedAt: catalog?.generatedAt ?? null,
    },
    { "Cache-Control": "no-store" },
  );
}

async function handleIcon(request, env, ctx, pathname) {
  const name = pathname.slice("/icons/".length);
  if (!ICON_RE.test(name)) return textResponse("Not found", 404);
  const key = `icons/${name}`;

  const cache = caches.default;
  const cacheKey = new Request(new URL(pathname, "https://marytstudio.internal").toString(), { method: "GET" });
  if (request.method === "GET") {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }

  const obj = await env.APPS.get(key);
  if (!obj) return textResponse("Icon not found", 404);
  const headers = new Headers({
    "Content-Type": mimeFor(name),
    "Cache-Control": "public, max-age=86400",
    ...SECURITY_HEADERS,
  });
  if (request.method === "HEAD") return new Response(null, { headers });
  const resp = new Response(obj.body, { headers });
  if (request.method === "GET") ctx.waitUntil(cache.put(cacheKey, resp.clone()));
  return resp;
}

async function handleApp(request, env, ctx, url) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return textResponse("Method not allowed", 405, { Allow: "GET, HEAD" });
  }
  const match = url.pathname.match(/^\/apps\/([a-z0-9][a-z0-9-]*)(\/.*)?$/);
  if (!match) return htmlNotFound("无效的应用地址");
  const slug = match[1];
  let rest = match[2];

  // /apps/<slug> → /apps/<slug>/ so relative URLs inside the app resolve correctly.
  if (!rest) return Response.redirect(`${url.origin}/apps/${slug}/${url.search}`, 308);

  rest = rest.slice(1);
  if (rest === "") rest = "index.html";
  if (rest.includes("..") || rest.includes("\\")) return textResponse("Not found", 404);

  const catalog = await getCatalog(env);
  const app = catalog?.apps?.find((a) => a.slug === slug);
  if (!app) return htmlNotFound(`没有名为 <code>${slug}</code> 的应用`);
  if (!app.gen) return htmlNotFound(`<b>${app.name || slug}</b> 目前只提供桌面版，请前往 getartcraft.com 下载安装包`);

  const cache = caches.default;
  const hashed = isHashed(rest);
  // Cache immutable, content-hashed files at the edge under their public URL.
  const cacheKey = hashed ? new Request(url.origin + url.pathname, { method: "GET" }) : null;
  if (hashed && request.method === "GET") {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }

  let servedRest = rest;
  let obj = await env.APPS.get(`apps/${slug}/${app.gen}/${rest}`);
  if (!obj && rest.startsWith("app/")) {
    // Some builds (e.g. PhotoCraft) keep shared wasm-bindgen snippets at the site root
    // while the glue inside app/ imports them as ./snippets/… — fall back to the root copy.
    const alt = rest.slice("app/".length);
    obj = await env.APPS.get(`apps/${slug}/${app.gen}/${alt}`);
    if (obj) servedRest = alt;
  }
  if (!obj) return textResponse("Not found", 404);

  const etag = obj.httpEtag;
  const headers = new Headers({
    "Content-Type": mimeFor(servedRest),
    "Cache-Control": cacheControlFor(servedRest),
    ETag: etag,
    ...SECURITY_HEADERS,
  });
  if (request.headers.get("If-None-Match") === etag) {
    return new Response(null, { status: 304, headers });
  }
  headers.set("Content-Length", String(obj.size));
  if (request.method === "HEAD") return new Response(null, { headers });

  const resp = new Response(obj.body, { headers });
  if (cacheKey) ctx.waitUntil(cache.put(cacheKey, resp.clone()));
  return resp;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;

    try {
      if (pathname === "/api/apps") return await handleAppsApi(env);
      if (pathname === "/api/changelog") return await handleChangelogApi(env);
      if (pathname === "/api/health") return await handleHealth(env);
      if (pathname.startsWith("/icons/")) return await handleIcon(request, env, ctx, pathname);
      if (pathname === "/apps" || pathname === "/apps/") return Response.redirect(`${url.origin}/`, 302);
      if (pathname.startsWith("/apps/")) return await handleApp(request, env, ctx, url);

      const resp = await env.ASSETS.fetch(request);
      if (resp.status === 404) {
        return htmlNotFound("页面不存在");
      }
      return resp;
    } catch (err) {
      return textResponse(`Internal error: ${err?.message || err}`, 500);
    }
  },
};