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

const LOADER_VERSION = "3";

// Sum on-disk bytes of the heavy wasm payloads (single .wasm or *.part-* chunks)
// so the injected progress bar knows the exact total before the download starts.
const loaderSizeCache = new Map();
async function loaderTotalBytes(env, slug, gen) {
  const cacheKey = `${slug}/${gen}`;
  const now = Date.now();
  const hit = loaderSizeCache.get(cacheKey);
  if (hit && now - hit.at < 10 * 60_000) return hit.total;
  let total = 0;
  try {
    let cursor;
    for (let page = 0; page < 5; page++) {
      const res = await env.APPS.list({ prefix: `apps/${slug}/${gen}/`, limit: 1000, cursor });
      for (const o of res.objects || []) {
        if (/\.wasm$/i.test(o.key) || /\.part-[a-z]+$/i.test(o.key)) total += o.size || 0;
      }
      if (!res.truncated) break;
      cursor = res.cursor;
    }
  } catch {
    total = 0;
  }
  loaderSizeCache.set(cacheKey, { at: now, total });
  return total;
}

// Injected into every app's index.html: a floating progress bar that tracks
// wasm / split-part downloads via a wrapped fetch(), fades out when the app
// removes its own loading element, and shows an error + retry button (instead of
// hanging silently) on network failures, stalls, or startup timeouts.
function buildLoaderScript(appName, totalBytes) {
  const nameJson = JSON.stringify(appName || "App");
  const total = Number(totalBytes) > 0 ? Math.round(Number(totalBytes)) : 0;
  return `<script data-maryt-loader>
(function(){
  if (window.__marytLoader) return;
  window.__marytLoader = 1;
  var NAME = ${nameJson};
  var TOTAL = ${total};
  var st = { loaded: 0, total: TOTAL, active: 0, el: null, fill: null, text: null, retry: null, host: null, obs: null, hideTimer: null, error: 0, errMsg: '', downloaded: 0, lastProgress: 0, idleSince: 0, slow: 0, removed: 0 };
  var css = document.createElement('style');
  css.textContent = [
    '.maryt-loader{position:fixed;left:50%;top:50%;transform:translateX(-50%);z-index:2147483647;width:min(320px,78vw);pointer-events:none;text-align:center;font:13px/1.5 system-ui,-apple-system,"Segoe UI","PingFang SC",sans-serif;color:#a7adba;text-shadow:0 1px 2px rgba(0,0,0,.45)}',
    '.maryt-loader-track{position:relative;height:6px;margin-top:8px;border-radius:999px;background:rgba(128,128,128,.28);overflow:hidden}',
    '.maryt-loader-fill{display:block;height:100%;width:0;border-radius:999px;background:linear-gradient(90deg,#8aa4ff,#a78bfa,#67e8f9);transition:width .16s linear}',
    '.maryt-loader.indet .maryt-loader-fill{width:38%;animation:maryt-slide 1.1s ease-in-out infinite}',
    '@keyframes maryt-slide{0%{transform:translateX(-110%)}100%{transform:translateX(300%)}}',
    '.maryt-loader.done{opacity:0;transition:opacity .25s ease}',
    '.maryt-loader.is-err .maryt-loader-fill{background:#ff8a7a}',
    '.maryt-loader.is-err .maryt-loader-text{color:#ffb4a8}',
    '.maryt-loader-retry{display:none;margin-top:10px;padding:5px 14px;border:1px solid rgba(255,255,255,.22);border-radius:999px;background:rgba(22,24,32,.92);color:#e8ebf2;font:600 12px/1.6 system-ui,-apple-system,"Segoe UI","PingFang SC",sans-serif;cursor:pointer;pointer-events:auto}',
    '.maryt-loader-retry:hover{border-color:rgba(255,255,255,.45);background:rgba(34,38,50,.95)}',
    '.maryt-loader.is-err .maryt-loader-retry,.maryt-loader.slow .maryt-loader-retry{display:inline-block}'
  ].join('');
  (document.head || document.documentElement).appendChild(css);

  function layout(){
    if (!st.el) return;
    var top = window.innerHeight / 2 + 26;
    var host = st.host && st.host.isConnected ? st.host : document.querySelector('[id$="_loading"], #loading');
    if (host) {
      try {
        var r = document.createRange();
        r.selectNodeContents(host);
        var b = r.getBoundingClientRect();
        if (b && b.height > 0) top = b.bottom + 18;
      } catch (e) {}
    }
    top = Math.max(70, Math.min(window.innerHeight - 70, top));
    st.el.style.top = Math.round(top) + 'px';
  }

  function ensure(){
    if (st.el || st.removed || !document.body) return;
    var el = document.createElement('div');
    el.className = 'maryt-loader';
    el.setAttribute('role', 'progressbar');
    el.setAttribute('aria-label', 'Loading ' + NAME);
    el.innerHTML = '<div class="maryt-loader-text"></div><div class="maryt-loader-track"><span class="maryt-loader-fill"></span></div><button type="button" class="maryt-loader-retry">点击重试</button>';
    document.body.appendChild(el);
    st.el = el;
    st.fill = el.querySelector('.maryt-loader-fill');
    st.text = el.querySelector('.maryt-loader-text');
    st.retry = el.querySelector('.maryt-loader-retry');
    st.retry.addEventListener('click', function(){ location.reload(); });
    watch();
    layout();
    render();
  }

  function render(){
    if (!st.el) return;
    var el = st.el;
    el.classList.toggle('is-err', !!st.error);
    el.classList.toggle('slow', !st.error && !!st.slow);
    el.style.pointerEvents = (st.error || st.slow) ? 'auto' : 'none';
    if (st.error) {
      el.classList.remove('indet');
      st.fill.style.width = '100%';
      st.text.textContent = st.errMsg || '加载失败，点击重试';
      return;
    }
    if (!st.total) {
      el.classList.add('indet');
      st.text.textContent = (st.active > 0 || !st.downloaded) ? '正在加载…' : '正在启动…';
      return;
    }
    el.classList.remove('indet');
    var p = Math.min(99.5, (st.loaded / st.total) * 100);
    st.fill.style.width = p.toFixed(1) + '%';
    if (st.active === 0 && st.downloaded) {
      st.text.textContent = '正在启动…';
    } else if (st.loaded === 0) {
      st.text.textContent = '正在连接…' + (st.slow ? ' · 网络较慢' : '');
    } else {
      st.text.textContent = '正在下载… ' + Math.floor(p) + '%' + (st.slow ? ' · 网络较慢' : '');
    }
  }

  function removed(){
    if (st.removed) return;
    // App removed its own loading page (e.g. its own timeout/error screen).
    // If we are already showing an error, keep our message + retry button alive.
    if (st.error) {
      if (st.hostGone) return;
      st.hostGone = 1;
      if (st.obs) { st.obs.disconnect(); st.obs = null; }
      if (st.hideTimer) { clearTimeout(st.hideTimer); st.hideTimer = null; }
      return;
    }
    st.removed = 1;
    if (st.obs) { st.obs.disconnect(); st.obs = null; }
    if (st.hideTimer) { clearTimeout(st.hideTimer); st.hideTimer = null; }
    clearInterval(tickTimer);
    if (!st.el) return;
    var el = st.el;
    st.el = null;
    el.classList.add('done');
    setTimeout(function(){ el.remove(); }, 280);
  }

  function fail(msg){
    if (st.removed || st.error) return;
    st.error = 1;
    st.errMsg = msg || '加载失败，点击重试';
    if (st.hideTimer) { clearTimeout(st.hideTimer); st.hideTimer = null; }
    if (document.body) ensure();
    render();
  }

  function watch(){
    if (st.obs || st.removed || !document.body) return;
    var host = document.querySelector('[id$="_loading"], #loading');
    st.host = host || null;
    if (!host) return;
    if (!host.isConnected) { removed(); return; }
    st.obs = new MutationObserver(function(){
      if (!host.isConnected) removed();
    });
    st.obs.observe(document.body, { childList: true, subtree: true });
  }

  function fetchDone(){
    if (st.error || st.active > 0) return;
    if (st.hideTimer) clearTimeout(st.hideTimer);
    st.hideTimer = setTimeout(function(){
      st.hideTimer = null;
      if (st.error || st.removed) return;
      // No app-owned loading element (e.g. PdfCraft) — fade out after the download settles.
      if (st.host && st.host.isConnected) return;
      removed();
    }, st.host ? 1500 : 2500);
  }

  function tick(){
    if (!st.el || st.error || st.removed) return;
    var now = Date.now();
    if (st.active > 0) {
      var waiting = now - (st.lastProgress || now);
      if (waiting > 10000 && !st.slow) { st.slow = 1; render(); }
      if (waiting > 60000) fail('加载超时，请检查网络后重试');
    } else if (st.downloaded) {
      if (st.host && st.host.isConnected && now - (st.idleSince || now) > 60000) {
        fail('启动超时，点击重试');
      }
    }
  }

  var of = window.fetch;
  if (of) {
    window.fetch = function(input, init){
      var url = '';
      try { url = typeof input === 'string' ? input : (input && input.url) || ''; } catch (e) {}
      var tracked = /\\.wasm(?:\\?|$)|\\.part-[a-z]+(?:\\?|$)/i.test(url);
      if (!tracked || st.removed) return of.apply(this, arguments);
      if (st.error) { st.error = 0; st.errMsg = ''; }
      st.active++;
      st.lastProgress = Date.now();
      ensure();
      render();
      var p;
      try {
        p = of.apply(this, arguments);
      } catch (e) {
        st.active = Math.max(0, st.active - 1);
        st.idleSince = Date.now();
        fail('加载失败，点击重试');
        throw e;
      }
      return p.then(function(res){
        if (!res || !res.ok || !res.body || !res.body.getReader) {
          st.active = Math.max(0, st.active - 1);
          st.idleSince = Date.now();
          fail(res && res.status && res.status !== 200 ? '加载失败（HTTP ' + res.status + '）' : '加载失败，点击重试');
          return res;
        }
        var len = parseInt(res.headers.get('content-length') || '', 10);
        if (TOTAL === 0 && len > 0) st.total += len;
        var reader = res.body.getReader();
        var finished = 0;
        function finish(){
          if (finished) return;
          finished = 1;
          st.active = Math.max(0, st.active - 1);
          st.idleSince = Date.now();
          render();
          fetchDone();
        }
        var stream = new ReadableStream({
          pull: function(controller){
            return reader.read().then(function(r){
              if (r.done) { finish(); controller.close(); return; }
              st.downloaded = 1;
              st.loaded += r.value ? r.value.length : 0;
              st.lastProgress = Date.now();
              if (st.slow) st.slow = 0;
              render();
              controller.enqueue(r.value);
            }, function(err){
              finish();
              fail(navigator.onLine === false ? '网络已断开，点击重试' : '下载失败，点击重试');
              controller.error(err);
            });
          },
          cancel: function(reason){ finish(); return reader.cancel(reason); }
        });
        return new Response(stream, { status: res.status, statusText: res.statusText, headers: new Headers(res.headers) });
      }, function(err){
        st.active = Math.max(0, st.active - 1);
        st.idleSince = Date.now();
        fail(navigator.onLine === false ? '网络已断开，点击重试' : '加载失败，点击重试');
        throw err;
      });
    };
  }

  function boot(){ watch(); layout(); render(); }
  var tickTimer = setInterval(tick, 1000);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
  window.addEventListener('resize', layout);
  window.addEventListener('offline', function(){ if (st.el && !st.error) { st.slow = 1; render(); } });
  window.addEventListener('online', function(){ if (st.el && !st.error) { st.slow = 0; render(); } });
  window.addEventListener('unhandledrejection', function(e){
    if (st.removed || st.error) return;
    var msg = '';
    try { msg = String((e.reason && (e.reason.message || e.reason)) || ''); } catch (err) {}
    if (/failed to fetch|networkerror|load failed|wasm|magic word|module script|importing/i.test(msg)) fail('加载失败，点击重试');
  });
  window.addEventListener('error', function(e){
    if (st.removed || st.error) return;
    var msg = String((e && e.message) || '');
    if (/wasm|module script|importing|failed to fetch/i.test(msg) || (e && e.target && e.target.tagName === 'SCRIPT')) fail('加载失败，点击重试');
  }, true);
})();
</script>`;
}

function injectLoader(html, appName, totalBytes) {
  if (html.includes("data-maryt-loader")) return html;
  const script = buildLoaderScript(appName, totalBytes);
  const idx = html.search(/<\/head\s*>/i);
  if (idx === -1) return script + html;
  return html.slice(0, idx) + script + html.slice(idx);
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

  if (servedRest === "index.html") {
    const totalBytes = await loaderTotalBytes(env, slug, app.gen);
    const html = injectLoader(await obj.text(), app.name || slug, totalBytes);
    const etag = `"${String(obj.etag || "").replace(/"/g, "")}-m${LOADER_VERSION}"`;
    const headers = new Headers({
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache",
      ETag: etag,
      ...SECURITY_HEADERS,
    });
    if (request.headers.get("If-None-Match") === etag) {
      return new Response(null, { status: 304, headers });
    }
    if (request.method === "HEAD") return new Response(null, { headers });
    return new Response(html, { headers });
  }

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