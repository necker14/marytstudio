/* marytstudio portal — loads /api/apps and opens ArtCraft web apps directly in a new window. */

const $ = (sel) => document.querySelector(sel);

const els = {
  grid: $("#grid"),
  empty: $("#empty"),
  error: $("#error"),
  search: $("#search"),
  chips: $("#chips"),
  syncBadge: $("#sync-badge"),
  syncText: $("#sync-text"),
  heroSub: $("#hero-sub"),
};

const state = {
  apps: [],
  query: "",
  filter: "all",
};

const STATUS_ZH = {
  "early alpha": "早期内测",
  "in development": "开发中",
  beta: "公测",
  stable: "稳定版",
};

function safeExternalUrl(value, allowedHosts) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return null;
    if (allowedHosts && !allowedHosts.some((h) => url.hostname === h || url.hostname.endsWith(`.${h}`))) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function formatSize(bytes) {
  if (!bytes || bytes < 0) return "";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function formatDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function statusLabel(status) {
  if (!status) return "";
  return STATUS_ZH[String(status).toLowerCase()] || status;
}

function statusClass(status) {
  const s = String(status || "").toLowerCase();
  if (s.includes("alpha")) return "pill-early";
  if (s.includes("develop")) return "pill-dev";
  return "";
}

function isWebApp(app) {
  return Boolean(app.gen);
}

function appSearchText(app) {
  return [app.name, app.slug, app.category, app.categoryZh, app.description, app.status]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function visibleApps() {
  const q = state.query.trim().toLowerCase();
  const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
  return state.apps.filter((app) => {
    if (state.filter === "web" && !isWebApp(app)) return false;
    if (state.filter === "desktop" && isWebApp(app)) return false;
    if (!tokens.length) return true;
    const hay = appSearchText(app);
    return tokens.every((t) => hay.includes(t));
  });
}

function appHref(app) {
  return `/apps/${app.slug}/`;
}

/* ---------- Rendering ---------- */

function renderChips() {
  const counts = {
    all: state.apps.length,
    web: state.apps.filter(isWebApp).length,
    desktop: state.apps.filter((a) => !isWebApp(a)).length,
  };
  const defs = [
    ["all", "全部"],
    ["web", "在线可用"],
    ["desktop", "仅桌面版"],
  ];
  els.chips.replaceChildren();
  for (const [key, label] of defs) {
    if (key === "desktop" && counts.desktop === 0) continue;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "chip";
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", String(state.filter === key));
    btn.append(document.createTextNode(label));
    const c = document.createElement("span");
    c.className = "count";
    c.textContent = String(counts[key]);
    btn.append(c);
    btn.addEventListener("click", () => {
      state.filter = key;
      renderChips();
      renderGrid();
    });
    els.chips.append(btn);
  }
}

function renderIcon(app) {
  const img = document.createElement("img");
  img.className = "app-icon";
  img.alt = `${app.name || app.slug} 图标`;
  img.loading = "lazy";
  img.decoding = "async";
  img.width = 54;
  img.height = 54;
  const iconUrl = app.icon ? safeExternalUrl(app.icon, null) || app.icon : null;
  if (iconUrl) {
    img.src = iconUrl;
    img.addEventListener("error", () => {
      const fb = document.createElement("div");
      fb.className = "app-icon fallback";
      fb.textContent = (app.name || app.slug || "?").slice(0, 1).toUpperCase();
      img.replaceWith(fb);
    });
    return img;
  }
  const fb = document.createElement("div");
  fb.className = "app-icon fallback";
  fb.textContent = (app.name || app.slug || "?").slice(0, 1).toUpperCase();
  return fb;
}

function renderCard(app) {
  const web = isWebApp(app);
  const card = document.createElement("article");
  card.className = "card" + (web ? " is-clickable" : "");
  card.dataset.slug = app.slug;

  const top = document.createElement("div");
  top.className = "card-top";
  top.append(renderIcon(app));

  const badges = document.createElement("div");
  badges.className = "badges";
  const topPill = document.createElement("span");
  topPill.className = `pill ${web ? "pill-web" : "pill-desktop"}`;
  topPill.textContent = web ? "Web 在线" : "仅桌面版";
  badges.append(topPill);
  if (app.status) {
    const sp = document.createElement("span");
    sp.className = `pill ${statusClass(app.status)}`;
    sp.textContent = statusLabel(app.status);
    badges.append(sp);
  }
  if (app.version) {
    const vp = document.createElement("span");
    vp.className = "pill pill-version";
    vp.textContent = `v${app.version}`;
    badges.append(vp);
  }
  top.append(badges);
  card.append(top);

  const h2 = document.createElement("h2");
  h2.textContent = app.name || app.slug;
  card.append(h2);

  if (app.categoryZh || app.category) {
    const cat = document.createElement("p");
    cat.className = "category";
    cat.textContent = app.categoryZh || app.category;
    card.append(cat);
  }

  if (app.description) {
    const desc = document.createElement("p");
    desc.className = "desc";
    desc.textContent = app.description;
    card.append(desc);
  }

  const foot = document.createElement("div");
  foot.className = "card-foot";

  const meta = document.createElement("span");
  meta.className = "meta";
  const parts = [];
  if (app.version) parts.push(`v${app.version}`);
  if (app.size) parts.push(formatSize(app.size));
  meta.textContent = parts.join(" · ") || "ArtCraft";
  foot.append(meta);

  if (web) {
    // A real link so the browser opens the app in a new tab/window (no iframe),
    // and middle-click / "copy link" work as expected.
    const link = document.createElement("a");
    link.className = "btn btn-primary";
    link.textContent = "打开 ↗";
    link.href = appHref(app);
    link.target = "_blank";
    link.rel = "noopener";
    link.setAttribute("aria-label", `在新窗口打开 ${app.name || app.slug}`);
    link.addEventListener("click", (e) => e.stopPropagation());
    foot.append(link);

    card.tabIndex = 0;
    card.setAttribute("role", "link");
    card.setAttribute("aria-label", `在新窗口打开 ${app.name || app.slug}`);
    card.addEventListener("click", () => window.open(appHref(app), "_blank", "noopener"));
    card.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        window.open(appHref(app), "_blank", "noopener");
      }
    });
  } else {
    const page = safeExternalUrl(app.page || "", ["getartcraft.com"]);
    const link = document.createElement("a");
    link.className = "btn btn-outline";
    link.textContent = "官网查看 ↗";
    link.href = page || "https://getartcraft.com/apps";
    link.target = "_blank";
    link.rel = "noopener";
    foot.append(link);
  }

  card.append(foot);
  return card;
}

function renderGrid() {
  const apps = visibleApps();
  els.grid.replaceChildren(...apps.map(renderCard));
  els.empty.hidden = apps.length > 0;
  els.grid.hidden = apps.length === 0;
}

function renderSummary(catalog) {
  const apps = state.apps;
  const webCount = apps.filter(isWebApp).length;
  const desktopCount = apps.length - webCount;
  if (apps.length) {
    els.heroSub.textContent =
      `图像、矢量、视频、PDF、音频、CAD、表格……共 ${apps.length} 个应用，` +
      `${webCount} 个可直接在浏览器运行` +
      (desktopCount ? `，${desktopCount} 个提供桌面版入口` : "") +
      `。点击「打开」在新窗口直接启动，Web 构建自动跟随官方版本更新。`;
  }
  const when = formatDate(catalog?.generatedAt);
  els.syncBadge.classList.remove("err");
  if (apps.length) {
    els.syncBadge.classList.add("ok");
    els.syncText.textContent = when ? `已同步 ${webCount} 个 Web 应用 · ${when}` : `已同步 ${webCount} 个 Web 应用`;
    els.syncBadge.title = `目录生成时间：${when || "未知"}（数据来源 getartcraft.com）`;
  } else {
    els.syncBadge.classList.remove("ok");
    els.syncText.textContent = "应用目录为空，等待首次同步";
  }
}

/* ---------- Navigation ---------- */

function findApp(slug) {
  return state.apps.find((a) => a.slug === slug) || null;
}

// Older links used #/app/<slug> for the in-page iframe launcher; send them straight to the app.
function redirectLegacyDeepLink() {
  const m = location.hash.match(/^#\/app\/([a-z0-9][a-z0-9-]*)$/);
  if (!m) return;
  const app = findApp(m[1]);
  if (app && isWebApp(app)) {
    location.replace(appHref(app));
  } else {
    history.replaceState(null, "", location.pathname + location.search);
  }
}

function bindPortal() {
  let timer = null;
  els.search.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      state.query = els.search.value;
      renderGrid();
    }, 80);
  });
  $("#empty-reset").addEventListener("click", () => {
    state.query = "";
    state.filter = "all";
    els.search.value = "";
    renderChips();
    renderGrid();
    els.search.focus();
  });
  $("#retry").addEventListener("click", () => loadCatalog());

  window.addEventListener("keydown", (e) => {
    if (e.key === "/" && document.activeElement !== els.search) {
      e.preventDefault();
      els.search.focus();
    }
  });
  window.addEventListener("hashchange", redirectLegacyDeepLink);
}

/* ---------- Data loading ---------- */

async function loadCatalog() {
  els.error.hidden = true;
  els.syncBadge.classList.remove("ok", "err");
  els.syncText.textContent = "正在读取应用目录…";
  try {
    const resp = await fetch("/api/apps", { cache: "no-store" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const catalog = await resp.json();
    const apps = Array.isArray(catalog.apps) ? catalog.apps.slice() : [];
    apps.sort((a, b) => (a.order ?? 999) - (b.order ?? 999) || String(a.name || "").localeCompare(String(b.name || "")));
    state.apps = apps;
    renderChips();
    renderSummary(catalog);
    renderGrid();
    redirectLegacyDeepLink();
  } catch (err) {
    console.error("loadCatalog failed", err);
    els.syncBadge.classList.add("err");
    els.syncText.textContent = "目录加载失败";
    if (!state.apps.length) {
      els.grid.hidden = true;
      els.error.hidden = false;
    }
  }
}

bindPortal();
loadCatalog();