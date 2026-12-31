/**
 * TikTok 的纯数据处理：识别链接、整理网页里的作品和主页数据、选画质、直播流、文件名。
 * 不联网、不依赖 Electron。
 *
 * 用户名与作品 id 的识别、登录 Cookie 名、数量文字换算、媒体地址判断、直播状态与流地址的选择
 * 移植自「TikTok 下载器」（111330.com，MIT 许可）的 tiktokWebPure.js。
 */

'use strict';

const ORIGIN = 'https://www.tiktok.com';
const REFERER = `${ORIGIN}/`;
const LOGIN_COOKIE_NAMES = ['sessionid', 'sessionid_ss', 'sid_tt'];
const PRIORITY_COOKIE_NAMES = [
  'tt_chain_token',
  'sessionid',
  'sessionid_ss',
  'sid_tt',
  'uid_tt',
  'uid_tt_ss',
  'sid_guard',
  'ttwid',
  'msToken',
  'odin_tt',
  's_v_web_id',
  'passport_csrf_token',
  'tt_csrf_token',
  'csrf_session_id',
  'tt_webid',
  'tt_webid_v2'
];
const ID_RE = /^\d{15,25}$/;
const HANDLE_RE = /^[A-Za-z0-9._]{2,30}$/;
const SHORT_CODE_RE = /^[A-Za-z0-9]{5,20}$/;
const URL_RE = /(?:https?:\/\/)?(?:[a-z0-9-]+\.)*tiktok\.com\/[^\s"'<>，。；、）】》」』]*/gi;
const TRAILING_RE = /[.,;:!?'"”’)\]}>，。；：！？、）】》」』]+$/;

const QUALITY_OPTIONS = ['best', '1080', '720', '540'];
const LIVE_QUALITIES = [
  ['origin', '原画'],
  ['uhd', '蓝光'],
  ['hd', '超清'],
  ['sd', '高清'],
  ['ld', '标清'],
  ['ao', '仅声音']
];
const LIVE_STATUS_LIVE = 2;

function str(v) {
  return v === undefined || v === null ? '' : String(v);
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function httpUrl(u) {
  const s = str(u).trim();
  return /^https?:\/\//i.test(s) ? s : '';
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function validId(id) {
  return ID_RE.test(str(id));
}

/** 真实的用户名；全是点或下划线的占位名（如 @_）不算 */
function validHandle(handle) {
  const h = str(handle);
  return HANDLE_RE.test(h) && /[A-Za-z0-9]/.test(h);
}

// ---------------- 链接 ----------------

function videoUrl(id, handle, type) {
  return `${ORIGIN}/@${validHandle(handle) ? handle : '_'}/${type === 'photo' ? 'photo' : 'video'}/${id}`;
}

function profileUrl(handle) {
  return `${ORIGIN}/@${handle}`;
}

function liveUrl(handle) {
  return `${ORIGIN}/@${handle}/live`;
}

function roomApiUrl(handle) {
  return `${ORIGIN}/api-live/user/room/?aid=1988&uniqueId=${encodeURIComponent(handle)}&sourceType=54`;
}

function videoTarget(id, handle, input, type) {
  const kind = type === 'photo' ? 'photo' : 'video';
  const h = validHandle(handle) ? handle : '';
  return { type: kind, id, handle: h, key: `video:${id}`, url: videoUrl(id, h, kind), input };
}

function profileTarget(handle, input) {
  return { type: 'profile', handle, key: `profile:${handle.toLowerCase()}`, url: profileUrl(handle), input };
}

function liveTarget(handle, input) {
  return { type: 'live', handle, key: `live:${handle.toLowerCase()}`, url: liveUrl(handle), input };
}

/** 一个 tiktok.com 地址是什么：作品 / 图文 / 短链 / 主页 / 直播间；其它 TikTok 页面返回 type=unknown，不是 TikTok 返回 null */
function classifyUrl(input) {
  const raw = str(input).trim();
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch (e) {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (!/(^|\.)tiktok\.com$/.test(host)) return null;
  let path = u.pathname;
  try {
    path = decodeURIComponent(path);
  } catch (e) { /* 保留原样 */ }
  if (/^(vm|vt)\.tiktok\.com$/.test(host)) {
    const code = path.split('/').filter(Boolean)[0] || '';
    if (!SHORT_CODE_RE.test(code)) return { type: 'unknown', key: `unknown:${raw}`, url: raw, input };
    return { type: 'short', key: `short:${code}`, url: `https://${host}/${code}/`, input };
  }
  let m = path.match(/^\/t\/([A-Za-z0-9]{5,20})\/?$/);
  if (m) return { type: 'short', key: `short:${m[1]}`, url: `${ORIGIN}/t/${m[1]}/`, input };
  m = path.match(/^\/@([^/]*)\/(video|photo)\/(\d{15,25})(?:\/|$)/);
  if (m) return videoTarget(m[3], m[1], input, m[2]);
  m = path.match(/^\/v\/(\d{15,25})(?:\.html)?\/?$/) || path.match(/^\/embed(?:\/v2)?\/(\d{15,25})\/?$/);
  if (m) return videoTarget(m[1], '', input, 'video');
  m = path.match(/^\/@([A-Za-z0-9._]{2,30})\/live\/?$/);
  if (m && validHandle(m[1])) return liveTarget(m[1], input);
  m = path.match(/^\/@([A-Za-z0-9._]{2,30})\/?$/);
  if (m && validHandle(m[1])) return profileTarget(m[1], input);
  return { type: 'unknown', key: `unknown:${raw}`, url: raw, input };
}

/**
 * 从一段文字里找出所有 TikTok 目标：链接（可以夹在分享文案里）、@用户名、纯作品 id。按出现顺序去重。
 */
function extractTargets(text) {
  const out = [];
  const seen = new Set();
  const push = (t) => {
    if (!t || seen.has(t.key)) return;
    seen.add(t.key);
    out.push(t);
  };
  const s = str(text);
  for (const m of s.match(URL_RE) || []) {
    const cleaned = m.replace(TRAILING_RE, '');
    push(classifyUrl(cleaned));
  }
  const rest = s.replace(URL_RE, ' ');
  for (const token of rest.split(/[\s,，;；、]+/)) {
    const t = token.replace(/^[\s　]*(?:\d+[.、)）]|[-*•·])\s*/, '').replace(TRAILING_RE, '').trim();
    if (!t) continue;
    if (/^@[A-Za-z0-9._]{2,30}$/.test(t) && validHandle(t.slice(1))) push(profileTarget(t.slice(1), t));
    else if (ID_RE.test(t)) push(videoTarget(t, '', t, 'video'));
  }
  return out;
}

/** 主页 / 直播输入里的用户名：@name、name、主页或直播间链接 */
function handleFrom(input) {
  const s = str(input).trim().replace(TRAILING_RE, '');
  if (!s) return '';
  const t = classifyUrl(s);
  if (t && (t.type === 'profile' || t.type === 'live')) return t.handle;
  if (t && (t.type === 'video' || t.type === 'photo') && t.handle) return t.handle;
  const h = s.replace(/^@/, '');
  return validHandle(h) ? h : '';
}

// ---------------- 数量、时间、文件名 ----------------

/** 95.9M、1.2K、3.4万 这类文字换成数字 */
function parseCount(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
  const s = str(value).trim().replace(/,/g, '');
  const m = s.match(/^(\d+(?:\.\d+)?)\s*([KkMmBbWw万亿]?)/);
  if (!m) return 0;
  const mul = { k: 1e3, m: 1e6, b: 1e9, w: 1e4, '万': 1e4, '亿': 1e8 }[m[2].toLowerCase()] || 1;
  return Math.round(parseFloat(m[1]) * mul);
}

function dateText(sec) {
  const n = num(sec);
  if (!n) return '';
  const d = new Date(n * 1000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function timeText(sec) {
  const n = num(sec);
  if (!n) return '';
  const d = new Date(n * 1000);
  return `${dateText(n)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 文件名可用的文字；按字符截断，不会切坏 emoji */
function cleanName(value, max) {
  let t = str(value)
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '');
  const chars = Array.from(t);
  if (max && chars.length > max) t = chars.slice(0, max).join('').trim().replace(/[.\s]+$/, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(t)) t = `_${t}`;
  return t;
}

/** 用文案第一行做标题，去掉 #话题 和 @提及；没有文案时用作品 id */
function titleOf(desc, id) {
  const first = str(desc).split(/\r?\n/).map((s) => s.trim()).find(Boolean) || '';
  const plain = first.replace(/(^|\s)[#@][^\s#@]+/g, ' ').replace(/\s+/g, ' ').trim();
  return plain || first || `TikTok ${id}`;
}

function authorFolder(detail) {
  const a = (detail && detail.author) || {};
  return cleanName(a.name, 40) || cleanName(a.handle, 40) || '未知作者';
}

/** 文件名（不含扩展名）；都带作品 id，同名的标题不会互相覆盖 */
function fileBase(detail, style) {
  const title = cleanName(detail.title, 60) || 'TikTok';
  switch (style) {
    case 'date-title':
      return `${detail.date || '未知日期'}_${title}_${detail.id}`;
    case 'author-title':
      return `${authorFolder(detail)}_${title}_${detail.id}`;
    case 'id':
      return String(detail.id);
    default:
      return `${title}_${detail.id}`;
  }
}

// ---------------- 登录 ----------------

/** 登录状态只看服务端下发的登录 Cookie（它们是 httpOnly，网页脚本读不到） */
function loggedInFromCookies(cookies) {
  const names = new Set((cookies || []).filter((c) => c && str(c.value)).map((c) => str(c.name)));
  return LOGIN_COOKIE_NAMES.some((n) => names.has(n));
}

function loggedInFromHeader(header) {
  const s = str(header);
  return LOGIN_COOKIE_NAMES.some((n) => new RegExp(`(^|;\\s*)${n}=[^;\\s]`).test(s));
}

/**
 * 组装发送给下载中心的 Cookie 请求头：
 * 客户端下载中心会丢弃超过 4096 字节的单个请求头，因此把 tt_chain_token / 登录态等核心 Cookie 排最前面，
 * 并把总长度控制在 maxBytes（默认 3800）以内，确保关键下载凭证永不被静默截断丢弃（#473）。
 */
function buildCookieHeader(cookies, maxBytes) {
  const limit = Math.max(256, Number(maxBytes) || 3800);
  const byName = new Map();
  for (const c of Array.isArray(cookies) ? cookies : []) {
    if (!c || !c.name) continue;
    const name = str(c.name).trim();
    const value = str(c.value).replace(/[\r\n]/g, '').trim();
    if (!name || byName.has(name)) continue;
    byName.set(name, value);
  }
  const orderedNames = [];
  for (const key of PRIORITY_COOKIE_NAMES) {
    if (byName.has(key)) orderedNames.push(key);
  }
  for (const key of byName.keys()) {
    if (!PRIORITY_COOKIE_NAMES.includes(key)) orderedNames.push(key);
  }
  const parts = [];
  let bytes = 0;
  for (const name of orderedNames) {
    const seg = `${name}=${byName.get(name)}`;
    const addBytes = (parts.length ? 2 : 0) + Buffer.byteLength(seg, 'utf8');
    if (bytes + addBytes > limit) {
      if (!parts.length) continue;
      break;
    }
    parts.push(seg);
    bytes += addBytes;
  }
  return parts.join('; ');
}

// ---------------- 内置浏览器页面链接批量提取（#26） ----------------

/**
 * 从内置浏览器的当前页 DOM 链接列表里提取全部去重后的 TikTok 作品链接（/video/<id> 与 /photo/<id>）。
 * 若同一作品 id 先出现无用户名链接（/@_/video/...）后出现带真实用户名的链接，会自动升级为规范链接。
 */
function extractPageLinksFromHrefs(hrefs, pageUrl) {
  const rawList = [];
  if (pageUrl) rawList.push(pageUrl);
  for (const item of Array.isArray(hrefs) ? hrefs : []) {
    if (item) rawList.push(item);
  }
  const byId = new Map();
  const order = [];

  for (const raw of rawList) {
    const s = str(raw).trim();
    if (!s || /^javascript:/i.test(s)) continue;
    let abs = s;
    if (s.startsWith('//')) abs = `https:${s}`;
    else if (s.startsWith('/')) abs = `${ORIGIN}${s}`;
    const t = classifyUrl(abs);
    if (!t || (t.type !== 'video' && t.type !== 'photo') || !validId(t.id)) continue;
    const prev = byId.get(t.id);
    if (!prev) {
      const entry = { id: t.id, type: t.type, handle: t.handle || '', url: t.url };
      byId.set(t.id, entry);
      order.push(t.id);
    } else if (!prev.handle && t.handle) {
      prev.handle = t.handle;
      prev.type = t.type;
      prev.url = t.url;
    }
  }

  const items = order.map((id) => byId.get(id));
  const links = items.map((x) => x.url);
  return {
    items,
    links,
    count: links.length,
    text: links.join('\n')
  };
}

/** 注入内置浏览器页面，采集当前页全部候选链接与页面元信息 */
function domLinkCollectorScript() {
  return `(() => {
    const seen = new Set();
    const hrefs = [];
    const push = (v) => {
      if (!v || typeof v !== 'string') return;
      const s = v.trim();
      if (!s || seen.has(s) || hrefs.length >= 2500) return;
      seen.add(s);
      hrefs.push(s);
    };
    const scanRoot = (root) => {
      if (!root || typeof root.querySelectorAll !== 'function') return;
      const nodes = root.querySelectorAll('a[href*="/video/"], a[href*="/photo/"], a[href*="/v/"], [data-e2e="user-post-item"] a[href], [data-e2e="search_top-item"] a[href], [data-e2e="search-card-desc"] a[href], [data-e2e="recommend-list-item-container"] a[href]');
      for (const a of nodes) {
        push(a.getAttribute('href') || '');
        if (a.href) push(a.href);
      }
    };
    scanRoot(document);
    return {
      pageUrl: String(location.href || ''),
      pageTitle: String(document.title || ''),
      hrefs
    };
  })()`;
}

const WEB_BAR_ID = 'zc-tt-extract-bar';
const WEB_BAR_CSS = [
  '.bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 12px;',
  'background:rgba(15,23,42,.95);border:1px solid rgba(148,163,184,.35);border-radius:14px;',
  'box-shadow:0 10px 28px rgba(15,23,42,.38);color:#f8fafc;',
  'font:12px/1.4 "Microsoft YaHei","PingFang SC",system-ui,sans-serif;max-width:calc(100vw - 24px);}',
  '.badge{padding:3px 8px;border-radius:999px;background:rgba(255,255,255,.12);color:#e2e8f0;font-weight:600;white-space:nowrap;}',
  '.btn{all:initial;cursor:pointer;padding:6px 12px;border-radius:999px;font:600 12px/1.2 "Microsoft YaHei","PingFang SC",system-ui,sans-serif;white-space:nowrap;transition:filter .15s;}',
  '.btn:hover{filter:brightness(1.08);}',
  '.btn.primary{background:linear-gradient(135deg,#fe2c55,#ff4d6d);color:#fff;}',
  '.btn.secondary{background:#2563eb;color:#fff;}',
  '.btn.ghost{background:rgba(255,255,255,.1);color:#e2e8f0;border:1px solid rgba(148,163,184,.3);padding:5px 9px;}',
  '.status{color:#94a3b8;max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
  '.status[data-tone="ok"]{color:#4ade80;font-weight:600;}',
  '.status[data-tone="warn"]{color:#fbbf24;font-weight:600;}'
].join('');

/** 注入 TikTok 内置浏览器的悬浮工具条（Shadow DOM + CSSOM，零 innerHTML，不受 CSP/Trusted Types 影响） */
function webToolbarScript() {
  return `(() => {
    const ID = ${JSON.stringify(WEB_BAR_ID)};
    const root = document.body || document.documentElement;
    if (!root) return { count: 0, action: null };
    if (window.__zcTtBarDock !== 'top' && window.__zcTtBarDock !== 'bottom') window.__zcTtBarDock = 'bottom';

    const ids = new Set();
    const cur = String(location.href || '').match(/\\/(video|photo)\\/(\\d{15,25})/);
    if (cur) ids.add(cur[2]);
    try {
      const links = document.querySelectorAll('a[href*="/video/"], a[href*="/photo/"], a[href*="/v/"]');
      for (const a of links) {
        const h = String(a.getAttribute('href') || a.href || '');
        const m = h.match(/\\/(?:video|photo|v)\\/(\\d{15,25})/);
        if (m) ids.add(m[1]);
      }
    } catch (e) {}
    const count = ids.size;

    const applyDock = (host) => {
      const pos = window.__zcTtBarDock === 'top' ? 'top' : 'bottom';
      host.style.top = pos === 'top' ? '12px' : 'auto';
      host.style.bottom = pos === 'bottom' ? '16px' : 'auto';
      const dockBtn = host.shadowRoot && host.shadowRoot.querySelector('.dock');
      if (dockBtn) dockBtn.textContent = pos === 'top' ? '↓ 移到底部' : '↑ 移到顶部';
    };

    let host = document.getElementById(ID);
    if (!host) {
      host = document.createElement('div');
      host.id = ID;
      host.style.cssText = 'all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483647;';
      const shadow = host.attachShadow({ mode: 'open' });
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(${JSON.stringify(WEB_BAR_CSS)});
      shadow.adoptedStyleSheets = [sheet];

      const bar = document.createElement('div');
      bar.className = 'bar';
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = '本页视频 0 条';

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn primary';
      copyBtn.textContent = '批量提取并复制本页视频链接';
      copyBtn.addEventListener('click', () => {
        window.__zcTtBarAction = { mode: 'copy', ts: Date.now() };
      });

      const fillBtn = document.createElement('button');
      fillBtn.type = 'button';
      fillBtn.className = 'btn secondary';
      fillBtn.textContent = '复制并填入批量下载';
      fillBtn.addEventListener('click', () => {
        window.__zcTtBarAction = { mode: 'fill', ts: Date.now() };
      });

      const status = document.createElement('span');
      status.className = 'status';
      status.textContent = '下滑加载更多后可再次提取';

      const dock = document.createElement('button');
      dock.type = 'button';
      dock.className = 'btn ghost dock';
      dock.addEventListener('click', () => {
        window.__zcTtBarDock = window.__zcTtBarDock === 'top' ? 'bottom' : 'top';
        applyDock(host);
      });

      bar.append(badge, copyBtn, fillBtn, status, dock);
      shadow.append(bar);
      root.appendChild(host);
    }

    const badgeEl = host.shadowRoot && host.shadowRoot.querySelector('.badge');
    if (badgeEl) badgeEl.textContent = '本页视频 ' + count + ' 条';
    applyDock(host);

    const action = window.__zcTtBarAction || null;
    window.__zcTtBarAction = null;
    return { count, action };
  })()`;
}

function webToolbarStatusScript(text, tone) {
  return `(() => {
    const host = document.getElementById(${JSON.stringify(WEB_BAR_ID)});
    const el = host && host.shadowRoot && host.shadowRoot.querySelector('.status');
    if (!el) return false;
    el.textContent = ${JSON.stringify(String(text || ''))};
    el.dataset.tone = ${JSON.stringify(String(tone || ''))};
    return true;
  })()`;
}

// ---------------- 媒体地址 ----------------

/** 播放器请求的是不是音视频流（排除脚本、图片等静态资源） */
function isMediaUrl(u) {
  let x;
  try {
    x = new URL(str(u));
  } catch (e) {
    return false;
  }
  const host = x.hostname.toLowerCase();
  const okHost = /(^|\.)tiktokcdn(-[a-z0-9]+)?\.com$/.test(host)
    || /^v\d+[a-z]*-webapp(-prime)?(\.[a-z0-9-]+)?\.tiktok\.com$/.test(host);
  if (!okHost) return false;
  const p = x.pathname.toLowerCase();
  if (/\.(js|css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|json|image)$/.test(p) || p.includes('/obj/')) return false;
  return p.includes('/video/tos/') || p.includes('/activity/') || /\/stream[\w-]*\//.test(p)
    || /stream-\d+/.test(p) || x.search.toLowerCase().includes('mime_type=video');
}

function urlList(addr) {
  if (!addr) return [];
  if (typeof addr === 'string') return httpUrl(addr) ? [addr] : [];
  const list = Array.isArray(addr.UrlList) ? addr.UrlList : (Array.isArray(addr.urlList) ? addr.urlList : []);
  return list.map(httpUrl).filter(Boolean);
}

/** www.tiktok.com/aweme/v1/play 会再跳转一次，放在最后备用 */
function orderUrls(list) {
  const uniq = Array.from(new Set(list.filter(Boolean)));
  const play = (u) => /\/aweme\/v1\/play/.test(u);
  return uniq.filter((u) => !play(u)).concat(uniq.filter(play));
}

function codecOf(name) {
  const s = str(name).toLowerCase();
  if (/265|hevc|bytevc1/.test(s)) return 'h265';
  if (/264|avc/.test(s) || !s) return 'h264';
  return s;
}

function sideOf(v) {
  const w = num(v && v.width);
  const h = num(v && v.height);
  return (w && h ? Math.min(w, h) : Math.max(w, h)) || 0;
}

function labelOf(width, height, fallback) {
  const side = sideOf({ width, height });
  return side ? `${side}p` : str(fallback);
}

/** 网页作品数据里的各档视频：不带水印的播放地址，带水印的 downloadAddr 只在最后备用 */
function variantsOf(video) {
  const v = video || {};
  const out = [];
  for (const b of Array.isArray(v.bitrateInfo) ? v.bitrateInfo : []) {
    if (!b || typeof b !== 'object') continue;
    const addr = b.PlayAddr || b.playAddr || {};
    const urls = orderUrls(urlList(addr));
    if (!urls.length) continue;
    const width = num(addr.Width || addr.width) || num(v.width);
    const height = num(addr.Height || addr.height) || num(v.height);
    out.push({
      url: urls[0],
      backups: urls.slice(1),
      codec: codecOf(b.CodecType || b.codecType),
      width,
      height,
      bitrate: num(b.Bitrate || b.bitrate),
      size: num(addr.DataSize || addr.dataSize),
      gear: str(b.GearName || b.gearName),
      label: labelOf(width, height, v.definition)
    });
  }
  const play = httpUrl(v.playAddr);
  const marked = httpUrl(v.downloadAddr);
  if (!out.length && (play || marked)) {
    const urls = orderUrls([play, marked]);
    out.push({
      url: urls[0],
      backups: urls.slice(1),
      codec: codecOf(v.codecType),
      width: num(v.width),
      height: num(v.height),
      bitrate: num(v.bitrate),
      size: num(v.size),
      gear: '',
      label: labelOf(v.width, v.height, v.definition)
    });
  } else if (out.length && play && !out.some((x) => x.url === play || x.backups.includes(play))) {
    out[0].backups.push(play);
  }
  return out;
}

/**
 * 按设置选一档：quality 是短边上限（best 不限），codec=h264 时优先 H.264（没有才用 H.265）。
 * 没有不超过上限的就用最低的一档；同分辨率取码率高的。
 */
function pickVariant(variants, prefs) {
  const list = (variants || []).filter((v) => v && v.url);
  if (!list.length) return null;
  const p = prefs || {};
  let pool = p.codec === 'any' ? list : list.filter((v) => v.codec === 'h264');
  if (!pool.length) pool = list;
  const cap = Number(p.quality) > 0 ? Number(p.quality) : Infinity;
  const within = pool.filter((v) => sideOf(v) <= cap);
  const candidates = within.length
    ? within
    : [pool.slice().sort((a, b) => sideOf(a) - sideOf(b) || a.bitrate - b.bitrate)[0]];
  const best = candidates.slice().sort((a, b) => sideOf(b) - sideOf(a) || b.bitrate - a.bitrate)[0];
  const text = `${best.label || '原画'} ${best.codec === 'h265' ? 'H.265' : 'H.264'}`;
  return Object.assign({}, best, { backups: best.backups.slice(), text });
}

function imagesOf(item) {
  const post = (item && item.imagePost) || {};
  const list = Array.isArray(post.images) ? post.images : [];
  const out = [];
  for (const img of list) {
    if (!img || typeof img !== 'object') continue;
    const urls = orderUrls(urlList(img.imageURL || img.displayImage || img.ownerWatermarkImage || {}));
    if (!urls.length) continue;
    out.push({ url: urls[0], backups: urls.slice(1), width: num(img.imageWidth), height: num(img.imageHeight) });
  }
  return out;
}

function tagsOf(item) {
  const tags = [];
  for (const t of Array.isArray(item.textExtra) ? item.textExtra : []) if (t && t.hashtagName) tags.push(str(t.hashtagName));
  for (const c of Array.isArray(item.challenges) ? item.challenges : []) if (c && c.title) tags.push(str(c.title));
  return Array.from(new Set(tags.filter(Boolean))).slice(0, 30);
}

/**
 * 网页作品数据（itemStruct，作品页和主页列表的结构一样）整理成插件用的作品信息。
 * hint: { handle } 作品里没有作者信息时用
 */
function normalizeItem(item, hint) {
  if (!item || typeof item !== 'object') return null;
  const id = str(item.id);
  if (!validId(id)) return null;
  const a = item.author && typeof item.author === 'object' ? item.author : {};
  const handle = str(a.uniqueId || (typeof item.author === 'string' ? item.author : '') || (hint && hint.handle));
  const v = item.video || {};
  const images = imagesOf(item);
  const type = images.length ? 'photo' : 'video';
  const desc = str(item.desc).trim();
  const created = num(item.createTime);
  const stats = Object.assign({}, item.stats || {}, item.statsV2 || {});
  const music = item.music || {};
  const post = item.imagePost || {};
  const postCover = post.cover ? urlList(post.cover.imageURL || post.cover)[0] : '';
  return {
    id,
    type,
    url: videoUrl(id, handle, type),
    desc,
    title: titleOf(desc || str(post.title), id),
    createTime: created,
    date: dateText(created),
    author: {
      id: str(a.id),
      handle: validHandle(handle) ? handle : '',
      name: str(a.nickname) || (validHandle(handle) ? handle : ''),
      avatar: httpUrl(a.avatarMedium || a.avatarThumb || a.avatarLarger),
      secUid: str(a.secUid)
    },
    duration: type === 'video' ? num(v.duration) : 0,
    width: num(v.width),
    height: num(v.height),
    cover: httpUrl(v.originCover) || httpUrl(v.cover) || httpUrl(postCover) || (images[0] ? images[0].url : ''),
    variants: type === 'video' ? variantsOf(v) : [],
    images,
    music: {
      title: str(music.title),
      author: str(music.authorName),
      url: httpUrl(music.playUrl),
      duration: num(music.duration),
      original: !!music.original
    },
    stats: {
      plays: parseCount(stats.playCount),
      likes: parseCount(stats.diggCount),
      comments: parseCount(stats.commentCount),
      shares: parseCount(stats.shareCount),
      collects: parseCount(stats.collectCount)
    },
    tags: tagsOf(item),
    pinned: !!item.isPinnedItem,
    private: !!(item.privateItem || item.secret || item.forFriend)
  };
}

/**
 * 网页没有作品数据、只拿到播放器请求的视频地址时（原版的做法），用页面标题和封面拼出作品信息。
 * r: 页面读取结果 { media, videoSrc, ogTitle, ogDesc, ogImage, poster }
 */
function itemFromMedia(r, target) {
  const urls = orderUrls([].concat(r && r.media || [], r && r.videoSrc ? [r.videoSrc] : []).filter(isMediaUrl));
  if (!urls.length || !target || !validId(target.id)) return null;
  const ranked = urls.slice().sort((a, b) => mediaScore(b) - mediaScore(a));
  const desc = str(r.ogDesc || r.ogTitle).trim();
  const handle = validHandle(target.handle) ? target.handle : '';
  return {
    id: target.id,
    type: 'video',
    url: videoUrl(target.id, handle, 'video'),
    desc,
    title: titleOf(desc, target.id),
    createTime: 0,
    date: '',
    author: { id: '', handle, name: handle, avatar: '', secUid: '' },
    duration: 0,
    width: 0,
    height: 0,
    cover: httpUrl(r.ogImage) || httpUrl(r.poster),
    variants: [{ url: ranked[0], backups: ranked.slice(1, 4), codec: 'h264', width: 0, height: 0, bitrate: 0, size: 0, gear: '', label: '' }],
    images: [],
    music: { title: '', author: '', url: '', duration: 0, original: false },
    stats: { plays: 0, likes: 0, comments: 0, shares: 0, collects: 0 },
    tags: [],
    pinned: false,
    private: false,
    fromPlayer: true
  };
}

/** 直播页会同时请求 FLV、HLS、备用线路；取第一个命中的常常打不开，所以打分排序 */
function mediaScore(u) {
  const s = str(u).toLowerCase();
  let score = 1;
  if (/\.flv(\?|$)/.test(s)) score = 10;
  else if (/\.m3u8(\?|$)/.test(s)) score = 8;
  else if (/\.mpd(\?|$)/.test(s)) score = 5;
  else if (s.includes('mime_type=video')) score = 4;
  if (/(^|[._/-])bak([._/-]|$)/.test(s)) score -= 20;
  return score;
}

/** 作品页状态码换成说明；0 是正常 */
function videoStatusError(status, msg) {
  const code = num(status);
  if (!code) return null;
  const m = str(msg).toLowerCase();
  let text;
  if (/deleted|delete/.test(m)) text = '作品已被删除';
  else if (/not exist|n't exist|not found/.test(m)) text = '作品不存在或已被删除';
  else if (/self_see|private/.test(m)) text = '作品只有作者自己可见';
  else if (/friend/.test(m)) text = '作品只有作者的好友可见';
  else if (/region|geo|country/.test(m)) text = '作品在当前地区看不到，可以换个地区的代理再试';
  else if (/audit|review/.test(m)) text = '作品正在审核或未通过审核';
  else if (/login/.test(m)) return { code: 'TT_LOGIN', message: '这个作品要登录后才能看' };
  // TikTok 对已删除和当前 IP 所在地区看不到的作品都可能只给 10204，不带说明
  else if (code === 10204) text = '作品不存在或已被删除，也可能是当前网络所在的地区看不到（TikTok 返回 10204）';
  else if (code === 10216) text = '作品设成了私密，只有作者和获准的账号能看';
  else if (code === 10222) return { code: 'TT_LOGIN', message: '作者是私密账号，要用关注了作者的账号登录后才能看' };
  else text = `作品看不了（TikTok 返回 ${code}${m ? ` ${m}` : ''}）`;
  return { code: 'TT_UNAVAILABLE', message: text };
}

// ---------------- 主页 ----------------

/**
 * 主页信息：优先用网页自带的数据，没有时用页面上显示的文字（原版的取法）。
 * r: { status, statusMsg, user, stats, dom: { nickname, uniqueId, bio, avatar, followers, following, likes }, title }
 */
function normalizeProfile(r, handle) {
  const x = r || {};
  const u = x.user || {};
  const s = x.stats || {};
  const dom = x.dom || {};
  let name = str(u.nickname) || str(dom.nickname);
  let h = str(u.uniqueId) || str(dom.uniqueId).replace(/^@/, '') || str(handle);
  const m = str(x.title).match(/^(.*?)\s*\(@([^)]+)\)/);
  if (m) {
    if (!name) name = m[1].trim();
    if (!validHandle(h)) h = m[2];
  }
  return {
    id: str(u.id),
    handle: validHandle(h) ? h : str(handle),
    name: name || h || str(handle),
    avatar: httpUrl(u.avatarMedium || u.avatarThumb || u.avatarLarger) || httpUrl(dom.avatar),
    bio: str(u.signature || dom.bio).slice(0, 300),
    secUid: str(u.secUid),
    private: !!u.privateAccount,
    roomId: str(u.roomId),
    url: profileUrl(validHandle(h) ? h : str(handle)),
    stats: {
      followers: parseCount(s.followerCount !== undefined ? s.followerCount : dom.followers),
      following: parseCount(s.followingCount !== undefined ? s.followingCount : dom.following),
      likes: parseCount(s.heartCount !== undefined ? s.heartCount : (s.heart !== undefined ? s.heart : dom.likes)),
      videos: parseCount(s.videoCount)
    }
  };
}

function profileStatusError(status) {
  const code = num(status);
  if (code === 10202 || code === 10221) return { code: 'TT_NOT_FOUND', message: '没有找到这个账号，可能已经改名或注销' };
  if (code === 10223) return { code: 'TT_UNAVAILABLE', message: '这个账号已被封禁' };
  return null;
}

/**
 * 主页作品：网页自己请求的作品列表（完整数据）优先，页面卡片只有 id、封面和描述，用来补漏。
 * 返回 { items, hasMore }：items 里带完整数据的有 detail 字段。
 */
function listFromPage(bodies, cards, handle) {
  const items = new Map();
  let hasMore = null;
  for (const text of bodies || []) {
    let j = null;
    try {
      j = typeof text === 'string' ? JSON.parse(text) : text;
    } catch (e) {
      continue;
    }
    if (!j || typeof j !== 'object' || !Array.isArray(j.itemList)) continue;
    if (j.hasMore !== undefined) hasMore = !!j.hasMore;
    for (const raw of j.itemList) {
      const d = normalizeItem(raw, { handle });
      if (d && !items.has(d.id)) items.set(d.id, { id: d.id, detail: d });
    }
  }
  for (const c of cards || []) {
    if (!c || !validId(c.id) || items.has(c.id)) continue;
    const type = c.kind === 'photo' ? 'photo' : 'video';
    items.set(c.id, {
      id: c.id,
      type,
      url: videoUrl(c.id, handle, type),
      title: titleOf(c.desc, c.id),
      cover: httpUrl(c.cover),
      plays: parseCount(c.views)
    });
  }
  return { items: Array.from(items.values()), hasMore };
}

// ---------------- 直播 ----------------

function parseStreamData(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch (e) {
    return null;
  }
}

/** 直播间各档流地址。stream_data 是 JSON 字符串，要再解析一次 */
function liveStreams(room) {
  const pull = room && room.streamData && room.streamData.pull_data;
  const parsed = pull ? parseStreamData(pull.stream_data) : null;
  const data = (parsed && parsed.data) || {};
  const out = [];
  const known = new Map(LIVE_QUALITIES);
  const keys = LIVE_QUALITIES.map(([k]) => k).concat(Object.keys(data).filter((k) => !known.has(k)));
  for (const key of keys) {
    const main = data[key] && data[key].main;
    if (!main) continue;
    const flv = httpUrl(main.flv);
    const hls = httpUrl(main.hls);
    if (flv || hls) out.push({ quality: key, label: known.get(key) || key, flv, hls });
  }
  return out;
}

/** 选录制用的流：偏好的画质，没有就按原画→蓝光→超清…；FLV 优先，没有用 HLS */
function pickLiveStream(streams, preferred) {
  const list = (streams || []).filter((s) => s && (s.flv || s.hls) && (s.quality !== 'ao' || preferred === 'ao'));
  if (!list.length) return null;
  const order = [preferred].concat(LIVE_QUALITIES.map(([k]) => k));
  let pick = null;
  for (const q of order) {
    pick = list.find((s) => s.quality === q);
    if (pick) break;
  }
  pick = pick || list[0];
  return {
    url: pick.flv || pick.hls,
    backup: pick.flv && pick.hls ? pick.hls : '',
    format: pick.flv ? 'flv' : 'hls',
    quality: pick.quality,
    label: pick.label
  };
}

function liveStatusText(status) {
  if (num(status) === LIVE_STATUS_LIVE) return '直播中';
  if (num(status) === 4) return '未开播（上一场已结束）';
  return '未开播';
}

/**
 * 直播间接口的返回整理成直播间信息。只有 status=2 才是真的在播；
 * status=4 的房间流地址看起来正常，但一拉就 404，当成在播会录出 0 字节。
 */
function normalizeRoom(json, handle) {
  const d = (json && json.data) || {};
  const u = d.user || {};
  const r = d.liveRoom || {};
  const h = validHandle(u.uniqueId) ? str(u.uniqueId) : str(handle);
  const status = num(r.status !== undefined ? r.status : u.status);
  return {
    handle: h,
    name: str(u.nickname) || h,
    avatar: httpUrl(u.avatarMedium || u.avatarThumb || u.avatarLarger),
    roomId: str(u.roomId),
    status,
    living: status === LIVE_STATUS_LIVE,
    statusText: liveStatusText(status),
    title: str(r.title),
    startTime: num(r.startTime),
    cover: httpUrl(r.coverUrl),
    streams: liveStreams(r),
    url: liveUrl(h)
  };
}

function roomError(json) {
  if (!json || typeof json !== 'object') return { code: 'TT_LIVE', message: '直播间接口返回的不是有效数据，可能被风控拦截了，请稍后再试' };
  const d = json.data || {};
  if (!d.user || !validHandle(d.user.uniqueId)) {
    return { code: 'TT_NOT_FOUND', message: '没有找到这个主播，请检查用户名' };
  }
  return null;
}

// ---------------- 文案 ----------------

function textOf(d) {
  const lines = [d.desc || d.title, ''];
  lines.push(`作者：${d.author.name || d.author.handle}${d.author.handle ? `（@${d.author.handle}）` : ''}`);
  if (d.createTime) lines.push(`发布时间：${timeText(d.createTime)}`);
  lines.push(`链接：${d.url}`);
  const s = d.stats || {};
  lines.push(`播放 ${s.plays || 0} · 点赞 ${s.likes || 0} · 评论 ${s.comments || 0} · 分享 ${s.shares || 0} · 收藏 ${s.collects || 0}`);
  if (d.music && d.music.title) lines.push(`音乐：${d.music.title}${d.music.author ? ` - ${d.music.author}` : ''}`);
  if (d.tags && d.tags.length) lines.push(`话题：${d.tags.map((t) => `#${t}`).join(' ')}`);
  return `${lines.join('\r\n')}\r\n`;
}

module.exports = {
  ORIGIN,
  REFERER,
  LOGIN_COOKIE_NAMES,
  QUALITY_OPTIONS,
  LIVE_QUALITIES,
  validId,
  validHandle,
  videoUrl,
  profileUrl,
  liveUrl,
  roomApiUrl,
  classifyUrl,
  extractTargets,
  handleFrom,
  parseCount,
  dateText,
  timeText,
  cleanName,
  titleOf,
  authorFolder,
  fileBase,
  loggedInFromCookies,
  loggedInFromHeader,
  buildCookieHeader,
  extractPageLinksFromHrefs,
  domLinkCollectorScript,
  webToolbarScript,
  webToolbarStatusScript,
  PRIORITY_COOKIE_NAMES,
  WEB_BAR_ID,
  isMediaUrl,
  mediaScore,
  orderUrls,
  codecOf,
  variantsOf,
  pickVariant,
  imagesOf,
  normalizeItem,
  itemFromMedia,
  videoStatusError,
  normalizeProfile,
  profileStatusError,
  listFromPage,
  parseStreamData,
  liveStreams,
  pickLiveStream,
  liveStatusText,
  normalizeRoom,
  roomError,
  textOf
};
