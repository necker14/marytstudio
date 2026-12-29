/* marytstudio — app changelog page. Reads /api/changelog (R2 changelog.json). */

const $ = (sel) => document.querySelector(sel);

const els = {
  sub: $("#cl-sub"),
  loading: $("#cl-loading"),
  error: $("#cl-error"),
  errorText: $("#cl-error-text"),
  retry: $("#cl-retry"),
  empty: $("#cl-empty"),
  list: $("#cl-list"),
};

const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const WEEKDAYS = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
const DEFAULT_SUB = "每次有应用更新，这里都会自动同步一条记录。";

const ACTIONS = {
  updated: { label: "更新", cls: "updated" },
  added: { label: "上架", cls: "added" },
  initial: { label: "收录", cls: "initial" },
  "web-removed": { label: "Web 下架", cls: "web-removed" },
  removed: { label: "下架", cls: "removed" },
};

function parseDate(value) {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function dayKey(d) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function formatDay(d) {
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${WEEKDAYS[d.getDay()]}`;
}

function formatTime(d) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatFull(iso) {
  const d = parseDate(iso);
  if (!d) return "";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${formatTime(d)}`;
}

function versionText(entry) {
  const from = entry.from ? String(entry.from) : "";
  const to = entry.to ? String(entry.to) : entry.version ? String(entry.version) : "";
  if (entry.action === "updated") {
    if (from && to && from !== to) return `v${from} → v${to}`;
    return to ? `v${to}` : from ? `v${from}` : "";
  }
  if (entry.action === "added" || entry.action === "initial") return to ? `v${to}` : "";
  if (entry.action === "removed" || entry.action === "web-removed") return from ? `v${from}` : "";
  return to ? `v${to}` : "";
}

function buildApp(entry) {
  const slug = typeof entry.slug === "string" && SLUG_RE.test(entry.slug) ? entry.slug : null;
  const linkable = Boolean(slug) && entry.action !== "removed" && entry.action !== "web-removed";
  const tag = linkable ? "a" : "span";
  const app = document.createElement(tag);
  app.className = "cl-app";
  if (linkable) {
    app.href = `/apps/${slug}/`;
    app.target = "_blank";
    app.rel = "noopener";
  }

  const icon = document.createElement("span");
  icon.className = "cl-icon";
  const fallback = document.createElement("span");
  fallback.className = "cl-fallback";
  fallback.textContent = String(entry.name || entry.slug || "?").trim().charAt(0).toUpperCase() || "?";
  icon.appendChild(fallback);
  if (slug) {
    const img = document.createElement("img");
    img.src = `/icons/${slug}.webp`;
    img.alt = "";
    img.width = 38;
    img.height = 38;
    img.loading = "lazy";
    img.decoding = "async";
    img.addEventListener("error", () => {
      img.remove();
      icon.classList.add("no-img");
    });
    icon.appendChild(img);
  } else {
    icon.classList.add("no-img");
  }

  const text = document.createElement("span");
  text.className = "cl-app-text";
  const name = document.createElement("span");
  name.className = "cl-name";
  name.textContent = entry.name || entry.slug || "未知应用";
  text.appendChild(name);
  if (entry.categoryZh) {
    const cat = document.createElement("span");
    cat.className = "cl-cat";
    cat.textContent = entry.categoryZh;
    text.appendChild(cat);
  }

  app.append(icon, text);
  return app;
}

function buildItem(entry, d) {
  const li = document.createElement("li");
  li.className = "cl-item";

  const action = ACTIONS[entry.action] || { label: entry.action || "变更", cls: "initial" };
  li.dataset.action = action.cls;

  li.appendChild(buildApp(entry));

  const meta = document.createElement("div");
  meta.className = "cl-meta";

  const badge = document.createElement("span");
  badge.className = `cl-badge cl-badge-${action.cls}`;
  badge.textContent = action.label;
  meta.appendChild(badge);

  const ver = versionText(entry);
  if (ver) {
    const verEl = document.createElement("span");
    verEl.className = "cl-ver";
    if (ver.includes("→")) {
      const parts = ver.split("→").map((s) => s.trim());
      verEl.append(document.createTextNode(parts[0] + " "));
      const arrow = document.createElement("span");
      arrow.className = "cl-arrow";
      arrow.textContent = "→";
      verEl.append(arrow, document.createTextNode(" " + parts[1]));
    } else {
      verEl.textContent = ver;
    }
    meta.appendChild(verEl);
  }

  const time = document.createElement("time");
  time.className = "cl-time";
  time.dateTime = d.toISOString();
  time.textContent = formatTime(d);
  meta.appendChild(time);

  li.appendChild(meta);
  return li;
}

function render(data) {
  const raw = Array.isArray(data?.entries) ? data.entries : [];
  const entries = raw
    .map((e) => ({ entry: e, date: parseDate(e?.at) }))
    .filter((x) => x.date && typeof x.entry === "object")
    .sort((a, b) => b.date - a.date);

  els.loading.hidden = true;
  els.error.hidden = true;
  els.list.replaceChildren();

  if (!entries.length) {
    els.empty.hidden = false;
    els.list.hidden = true;
    els.sub.textContent = DEFAULT_SUB;
    return;
  }
  els.empty.hidden = true;
  els.list.hidden = false;

  const groups = [];
  for (const item of entries) {
    const key = dayKey(item.date);
    let group = groups[groups.length - 1];
    if (!group || group.key !== key) {
      group = { key, date: item.date, items: [] };
      groups.push(group);
    }
    group.items.push(item);
  }

  for (const group of groups) {
    const section = document.createElement("section");
    section.className = "cl-day";
    const heading = document.createElement("h2");
    heading.className = "cl-date";
    heading.textContent = formatDay(group.date);
    const ul = document.createElement("ul");
    ul.className = "cl-items";
    for (const item of group.items) {
      ul.appendChild(buildItem(item.entry, item.date));
    }
    section.append(heading, ul);
    els.list.appendChild(section);
  }

  const latest = formatFull(data?.updatedAt || entries[0].entry.at);
  els.sub.textContent = `共 ${entries.length} 条记录${latest ? ` · 最近同步 ${latest}` : ""}`;
}

async function load() {
  els.loading.hidden = false;
  els.error.hidden = true;
  els.empty.hidden = true;
  els.list.hidden = true;
  els.sub.textContent = DEFAULT_SUB;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const resp = await fetch("/api/changelog", { cache: "no-store", signal: ctrl.signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    render(data);
  } catch (err) {
    els.loading.hidden = true;
    let msg = "更新日志加载失败，请检查网络后重试。";
    if (err?.name === "AbortError") msg = "加载超时，请检查网络后重试。";
    else if (/HTTP \d+/.test(String(err?.message))) msg = `更新日志加载失败（${String(err.message)}）。`;
    els.errorText.textContent = msg;
    els.error.hidden = false;
  } finally {
    clearTimeout(timer);
  }
}

els.retry?.addEventListener("click", load);
load();