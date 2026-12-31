/**
 * TikTok 下载：作品（视频、图文）解析与批量下载、主页作品批量下载、直播录制。
 *
 * 移植自「TikTok 下载器」（111330.com，MIT）：数据来自 TikTok 网页本身——插件在隐藏窗口里打开官方网页，
 * 读取页面自带的数据，不计算接口签名，也不用第三方解析接口。登录态可以用插件自己的登录窗口、
 * 导入 cookies.txt 或保持器里的 TikTok 账号；遇到验证码只提示用户自己去网页里完成，不做任何绕过。
 * 部分地区要通过代理访问 TikTok：设置里的代理会用在隐藏窗口、登录窗口、下载和直播录制上。
 */

'use strict';

const fs = require('fs');
const crypto = require('crypto');
const electron = require('electron');
const { createApp } = require('./kit/main/app');
const util = require('./kit/main/util');
const { UA } = require('./kit/main/http');
const { normalizeProxy } = require('./kit/main/ytdlp');
const tt = require('./lib/tiktok');

// 延迟加载页面、下载与直播录制模块，避免启动阶段额外磁盘 I/O 与解析拖慢独立窗口打开（反馈 #313）
let pageMod = null;
let downloadMod = null;
let liveMod = null;
function getPageMod() { return pageMod || (pageMod = require('./lib/page')); }
function getDownloadMod() { return downloadMod || (downloadMod = require('./lib/download')); }
function getLiveMod() { return liveMod || (liveMod = require('./lib/live')); }
function codeError(code, message) { return getPageMod().codeError(code, message); }
function abortError() { return getPageMod().abortError(); }
function historyKey(id) { return `tiktok:${id}`; }

const SETTINGS = {
  proxy: '',
  quality: 'best',
  codec: 'h264',
  nameStyle: 'title',
  folderByAuthor: true,
  saveCover: false,
  saveText: false,
  saveMusic: false,
  skipDownloaded: true,
  concurrency: 2,
  maxProfileVideos: 300,
  liveQuality: 'origin',
  liveSplitMinutes: 0,
  liveKeepParts: false,
  watchClipboard: true
};

const COOKIE_URL = 'https://www.tiktok.com/';
const LOGIN_URL = 'https://www.tiktok.com/login';
const GUEST_PARTITION = 'persist:guest';
const MAX_LINKS = 30;
const MAX_DOWNLOAD = 1000;
const ITEM_CACHE_MAX = 3000;
const ITEM_CACHE_TTL = 30 * 60 * 1000;
const PROFILE_STEP = 30;
const NAME_STYLES = ['title', 'date-title', 'author-title', 'id'];
const LIVE_QUALITY_KEYS = tt.LIVE_QUALITIES.map(([k]) => k);
const HOST_RE = /(^|\.)tiktok\.com$|(^|\.)tiktokv\.(com|us)$|(^|\.)tiktokcdn(-[a-z0-9]+)?\.com$|(^|\.)byteoversea\.com$|(^|\.)ibytedtos\.com$/i;

/** 测试用：把 TikTok 网页、短链和媒体地址都指到本机模拟服务（只接受本机 http 地址） */
function testWebBase() {
  const raw = String(process.env.ZCODE_TIKTOK_WEB_BASE || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) return u.origin;
  } catch (e) { /* ignore */ }
  return '';
}

function rewrite(url) {
  const base = testWebBase();
  if (!base) return url;
  try {
    const u = new URL(url);
    if (HOST_RE.test(u.hostname)) return `${base}/__host/${u.hostname}${u.pathname}${u.search}`;
  } catch (e) { /* ignore */ }
  return url;
}

function unrewrite(url) {
  const base = testWebBase();
  const s = String(url || '');
  const prefix = `${base}/__host/`;
  return base && s.startsWith(prefix) ? `https://${s.slice(prefix.length)}` : s;
}

function clamp(value, min, max, fallback) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function hash(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, 16);
}

/** 等一个请求，超时或取消就放弃 */
function guard(promise, ms, signal, label) {
  return new Promise((resolve, reject) => {
    let finished = false;
    const finish = (fn) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => finish(() => reject(abortError()));
    const timer = setTimeout(() => finish(() => reject(codeError('TT_TIMEOUT', `${label}超时，请检查网络或代理后重试`))), ms);
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    Promise.resolve(promise).then((v) => finish(() => resolve(v)), (e) => finish(() => reject(e)));
  });
}

const state = {
  loader: null,
  downloader: null,
  recorder: null,
  limiter: null,
  limiterSize: 0,
  items: new Map(),
  seeded: new Map(),
  proxied: new Map(),
  parseAbort: null,
  profileAbort: null,
  webWin: null,
  webTimer: null,
  webExtracting: false
};

function prefs(app) {
  const s = app.settings.all();
  return Object.assign({}, s, {
    quality: tt.QUALITY_OPTIONS.includes(s.quality) ? s.quality : 'best',
    codec: s.codec === 'any' ? 'any' : 'h264',
    nameStyle: NAME_STYLES.includes(s.nameStyle) ? s.nameStyle : 'title',
    maxProfileVideos: clamp(s.maxProfileVideos, 10, 5000, 300),
    liveQuality: LIVE_QUALITY_KEYS.includes(s.liveQuality) ? s.liveQuality : 'origin',
    liveSplitMinutes: clamp(s.liveSplitMinutes, 0, 720, 0)
  });
}

function limit(app, fn) {
  const size = clamp(app.settings.get('concurrency'), 1, 5, 2);
  if (!state.limiter || state.limiterSize !== size) {
    state.limiter = util.createLimiter(size);
    state.limiterSize = size;
  }
  return state.limiter(fn);
}

// ---------------- 代理 ----------------

/** 检查用户填的代理地址；空串表示跟随系统代理 */
function checkProxy(raw) {
  const v = normalizeProxy(raw);
  if (v === null) throw util.userError('代理地址格式不对，应该像 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080（要写端口）');
  if (v) {
    const u = new URL(v);
    if (u.username || u.password) throw util.userError('代理地址里不要带用户名和密码');
  }
  return v;
}

function proxySetting(app) {
  try {
    return checkProxy(app.settings.get('proxy'));
  } catch (e) {
    return '';
  }
}

function proxyConfig(app) {
  const p = proxySetting(app);
  if (!p) return { mode: 'system' };
  const rules = p.replace(/^socks5h:/i, 'socks5:').replace(/^socks4a:/i, 'socks4:');
  return { mode: 'fixed_servers', proxyRules: rules, proxyBypassRules: '<local>' };
}

/** 隐藏窗口、登录窗口、下载各用各的会话，每个都要设上代理 */
async function applyProxy(app, partition) {
  if (!partition) return;
  const conf = proxyConfig(app);
  const sig = JSON.stringify(conf);
  if (state.proxied.get(partition) === sig) return;
  try {
    await electron.session.fromPartition(partition).setProxy(conf);
    state.proxied.set(partition, sig);
  } catch (err) {
    app.log(`设置代理失败：${(err && err.message) || err}`);
  }
}

/** 给 ffmpeg 录直播用的代理：设置里填了就用它，没填就问系统这个地址走哪个代理 */
async function ffmpegProxy(app, url) {
  if (testWebBase()) return '';
  const p = proxySetting(app);
  if (p) {
    if (!/^http:/i.test(p)) {
      throw codeError('TT_PROXY', '录制直播用的 ffmpeg 只支持 HTTP 代理：请在设置里把代理改成 http:// 开头的地址（多数代理软件同时提供 HTTP 端口）');
    }
    return p;
  }
  try {
    const sess = await pageSession(app);
    const rule = String(await electron.session.fromPartition(sess.partition).resolveProxy(url) || '');
    const m = /(?:^|;)\s*PROXY\s+([^;\s]+)/i.exec(rule);
    return m ? `http://${m[1]}` : '';
  } catch (e) {
    return '';
  }
}

// ---------------- 登录态与隐藏窗口 ----------------

function pluginSession(app) {
  return { key: `plugin:${app.ctx.partition}`, partition: app.ctx.partition, ua: UA.desktop, source: 'plugin' };
}

/** 把保持器账号的 Cookie 放进插件自己的临时会话（只在内存里，不碰保持器里的账号会话） */
async function seedCookies(partition, header) {
  const base = testWebBase();
  const ses = electron.session.fromPartition(partition);
  await ses.clearStorageData({ storages: ['cookies'] });
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const name = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (!name) continue;
    const cookie = base
      ? { url: `${base}/`, name, value, path: '/' }
      : { url: COOKIE_URL, name, value, domain: '.tiktok.com', path: '/', secure: true, sameSite: 'no_restriction' };
    try {
      await ses.cookies.set(cookie);
    } catch (e) { /* 个别写不进去的 Cookie 跳过 */ }
  }
}

/** 当前「登录态来源」对应的会话；顺便把代理设到它和插件自己的会话（下载走这个）上 */
async function pageSession(app) {
  const source = String(app.settings.get('accountSource') || 'none');
  let sess = null;
  if (source === 'plugin' && app.ctx && app.ctx.partition) {
    sess = pluginSession(app);
  } else if (source !== 'none' && source !== 'plugin') {
    let cred = null;
    try {
      cred = await app.credentials(COOKIE_URL);
    } catch (e) {
      cred = null;
    }
    const cookie = String((cred && cred.cookie) || '');
    if (cookie) {
      const partition = `zc-tt-account-${hash(source)}`;
      const sig = hash(`${cookie}|${testWebBase()}`);
      if (state.seeded.get(partition) !== sig) {
        await seedCookies(partition, cookie);
        state.seeded.set(partition, sig);
      }
      const ua = cred.ua && !/Mobile|Android|iPhone|iPad/i.test(cred.ua) ? cred.ua : UA.desktop;
      sess = { key: `${partition}:${sig}`, partition, ua, source };
    }
  }
  if (!sess) sess = { key: 'guest', partition: GUEST_PARTITION, ua: UA.desktop, source: 'none' };
  await applyProxy(app, sess.partition);
  if (app.ctx && app.ctx.partition) await applyProxy(app, app.ctx.partition);
  return sess;
}

/** 下载时带的 Cookie：只给 TikTok 自己的域名，内容取页面会话此刻的 Cookie */
async function cookieFor(app, url) {
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch (e) {
    return '';
  }
  if (!/(^|\.)tiktok\.com$/.test(host)) return '';
  const sess = await pageSession(app);
  const ses = electron.session.fromPartition(sess.partition);
  const base = testWebBase();
  const collected = [];
  for (const u of base ? [`${base}/`, COOKIE_URL] : [COOKIE_URL]) {
    let list = [];
    try {
      list = await ses.cookies.get({ url: u });
    } catch (e) {
      list = [];
    }
    for (const c of list || []) if (c && c.name) collected.push(c);
  }
  return tt.buildCookieHeader(collected, 3800);
}

/**
 * 下载走页面会话。下载中心默认用插件自己的会话，那里如果留着插件内登录的 Cookie，
 * 匿名或保持器账号模式下会顶掉 cookieFor 给的 Cookie，视频地址就拿到 403。
 */
async function downloadPartition(app) {
  const sess = await pageSession(app);
  return sess.partition && sess.partition !== (app.ctx && app.ctx.partition) ? sess.partition : '';
}

function loader(app) {
  if (!state.loader) {
    const base = testWebBase();
    const { TikTokPage, MEDIA_FILTER } = getPageMod();
    state.loader = new TikTokPage({
      electron,
      session: () => pageSession(app),
      rewrite,
      unrewrite,
      mediaFilter: base ? [`${base}/*`] : MEDIA_FILTER,
      minGap: base ? 0 : 1500,
      jitter: base ? 0 : 800,
      timeout: base ? 15000 : 30000,
      settle: base ? 1500 : 6000,
      scrollWait: base ? 400 : 2200,
      log: (level, msg) => app.log(msg)
    });
  }
  return state.loader;
}

function getDownloader(app) {
  if (!state.downloader) {
    state.downloader = getDownloadMod().createDownloader({
      app,
      util,
      ua: UA.desktop,
      rewrite,
      cookie: (url) => cookieFor(app, url),
      partition: () => downloadPartition(app),
      refresh: (job, d) => refreshItem(app, job, d),
      log: (msg) => app.log(msg)
    });
  }
  return state.downloader;
}

function getRecorder(app) {
  if (!state.recorder) {
    const test = !!testWebBase();
    state.recorder = getLiveMod().createRecorder({
      app,
      util,
      room: (handle, o) => liveRoom(app, handle, o),
      prefs: () => prefs(app),
      proxy: (url) => ffmpegProxy(app, url),
      rewrite,
      emit: (type, data) => app.emit(type, data),
      timing: test ? { reconnectDelay: 500, maxReconnects: 3, tick: 300 } : undefined
    });
  }
  return state.recorder;
}

function knownName(app, sess) {
  const me = state.loader && sess ? state.loader.me.get(sess.key) : null;
  return me ? me.name || (me.handle ? `@${me.handle}` : '') : '';
}

async function whoami(app) {
  const source = String(app.settings.get('accountSource') || 'none');
  try {
    if (source === 'none') return { source, loggedIn: false, name: '' };
    if (source === 'plugin') {
      const st = await app.pluginLoginState();
      return { source, loggedIn: !!st.loggedIn, name: st.name || '', error: st.error || '' };
    }
    const st = await app.accountState();
    const acc = (st.accounts || []).find((a) => a.id === source);
    if (!acc) return { source: 'none', loggedIn: false, name: '' };
    const label = String(acc.name || acc.nickname || acc.username || '保持器账号');
    const sess = await pageSession(app);
    if (sess.source === 'none') return { source, loggedIn: false, name: label, error: '读不到这个账号的登录信息' };
    let cookie = '';
    try {
      cookie = String(((await app.credentials(COOKIE_URL)) || {}).cookie || '');
    } catch (e) {
      cookie = '';
    }
    const loggedIn = tt.loggedInFromHeader(cookie);
    return { source, loggedIn, name: knownName(app, sess) || label, account: label, error: loggedIn ? '' : '这个账号里没有 TikTok 登录信息，请在保持器里重新登录' };
  } catch (err) {
    return { source, loggedIn: false, name: '', error: (err && err.message) || String(err) };
  }
}

// ---------------- 作品 ----------------

function remember(detail) {
  detail.fetchedAt = Date.now();
  state.items.delete(detail.id);
  state.items.set(detail.id, detail);
  while (state.items.size > ITEM_CACHE_MAX) state.items.delete(state.items.keys().next().value);
  return detail;
}

function cachedItem(id) {
  const d = state.items.get(id);
  return d && Date.now() - d.fetchedAt < ITEM_CACHE_TTL ? d : null;
}

function downloadedMap(app) {
  const map = new Map();
  for (const h of app.history.list({ limit: 100000 })) {
    if (!h.key || !String(h.key).startsWith('tiktok:') || map.has(h.key)) continue;
    if (h.path && fs.existsSync(h.path)) map.set(h.key, h);
  }
  return map;
}

/** 给页面看的作品信息（不带视频地址等大字段） */
function itemView(d, done, options) {
  const o = options || {};
  const pick = d.type === 'video' ? tt.pickVariant(d.variants, { quality: o.quality, codec: o.codec }) : null;
  return {
    id: d.id,
    type: d.type,
    url: d.url,
    title: d.title,
    desc: d.desc.length > 300 ? `${d.desc.slice(0, 300)}…` : d.desc,
    author: { handle: d.author.handle, name: d.author.name, avatar: d.author.avatar },
    cover: d.cover,
    date: d.date,
    createTime: d.createTime,
    duration: d.duration,
    width: d.width,
    height: d.height,
    stats: d.stats,
    music: d.music && d.music.title ? `${d.music.title}${d.music.author ? ` - ${d.music.author}` : ''}` : '',
    tags: (d.tags || []).slice(0, 10),
    images: (d.images || []).length,
    quality: pick ? String(pick.text || '').trim() : '',
    pinned: !!d.pinned,
    fromPlayer: !!d.fromPlayer,
    downloaded: done ? done.has(historyKey(d.id)) : false
  };
}

/** 主页上只有卡片、还没读到完整数据的作品 */
function lightView(x, done) {
  return {
    id: x.id,
    type: x.type,
    url: x.url,
    title: x.title,
    cover: x.cover,
    plays: x.plays,
    light: true,
    downloaded: done ? done.has(historyKey(x.id)) : false
  };
}

function itemFromPage(r, hint) {
  if (r.error) throw codeError(r.error.code, r.error.message);
  const fin = tt.classifyUrl(r.href) || {};
  const h = { id: hint.id || fin.id, handle: hint.handle || fin.handle };
  let detail = r.video && r.video.item ? tt.normalizeItem(r.video.item, h) : null;
  if (!detail) detail = tt.itemFromMedia(r, h);
  if (!detail) {
    if (r.loginWall) throw codeError('TT_LOGIN', '没有读到作品：TikTok 要求登录后才能看');
    throw codeError('TT_UNAVAILABLE', '页面里没有找到作品数据，链接可能已失效；如果在浏览器里能打开，请稍后重试');
  }
  return remember(detail);
}

async function fetchItem(app, t, signal) {
  const url = t.url || tt.videoUrl(t.id, t.handle, t.type);
  const r = await loader(app).open(url, { mode: 'video', signal });
  return itemFromPage(r, t);
}

function videoSource(app, detail, done) {
  return { kind: 'video', key: `video:${detail.id}`, item: itemView(detail, done, prefs(app)) };
}

// ---------------- 主页 ----------------

async function loadProfile(app, t, opts) {
  const o = opts || {};
  const handle = String(t.handle || '');
  if (!tt.validHandle(handle)) throw util.userError('TikTok 用户名不对');
  const options = prefs(app);
  const max = options.maxProfileVideos;
  const more = !!o.more;
  const have = clamp(o.have, 0, 100000, 0);
  if (more && have >= max) throw util.userError(`已经读取了 ${have} 个作品，达到设置里的上限（${max} 个）`);
  const target = more ? Math.min(max, have + (o.all ? max : PROFILE_STEP)) : 0;
  const key = `profile:${handle.toLowerCase()}`;
  const res = await loader(app).profile(t.url || tt.profileUrl(handle), {
    key,
    handle,
    target,
    resume: more || !!o.resume,
    signal: o.signal,
    onProgress: (x) => app.emit('profile-progress', Object.assign({ handle }, x))
  });
  const err = res.r && res.r.error;
  if (err && err.code !== 'TT_VERIFY') throw codeError(err.code, err.message);
  const prof = res.profile;
  const hasUser = !!(res.r && res.r.profile && res.r.profile.user);
  if (!prof || (!hasUser && !res.items.length && !(prof.name && prof.name !== handle))) {
    if (res.verify) throw codeError('TT_VERIFY', getPageMod().VERIFY_TEXT);
    throw codeError('TT_UNAVAILABLE', '没有读到这个主页：用户名可能有误，或者 TikTok 暂时打不开（可以检查代理）');
  }
  const done = downloadedMap(app);
  const items = res.items.slice(0, max).map((it) => (it.detail ? itemView(remember(it.detail), done, options) : lightView(it, done)));
  const hints = [];
  if (res.verify) hints.push(getPageMod().VERIFY_TEXT);
  if (res.loginWall) hints.push('TikTok 要求登录后才能继续加载这个主页的作品');
  if (prof.private && !items.length) hints.push('这是私密账号，只有已关注的登录用户才能看到作品');
  return {
    kind: 'profile',
    key,
    profile: prof,
    items,
    hasMore: res.hasMore && items.length < max && !res.verify,
    max,
    hints,
    verify: !!res.verify,
    loginWall: !!res.loginWall,
    stopped: !!res.stopped
  };
}

// ---------------- 直播 ----------------

async function liveRoom(app, handle, opts) {
  const o = opts || {};
  if (!tt.validHandle(handle)) throw util.userError('TikTok 用户名不对');
  const sess = await pageSession(app);
  const ses = electron.session.fromPartition(sess.partition);
  let res;
  try {
    // 来源页走 referrer 选项：手写的 https Referer 头遇到 http 地址会被直接拦掉（ERR_BLOCKED_BY_CLIENT）
    res = await guard(ses.fetch(rewrite(tt.roomApiUrl(handle)), {
      headers: { 'User-Agent': sess.ua, Accept: 'application/json, text/plain, */*', 'Accept-Language': 'en-US,en;q=0.9' },
      referrer: tt.REFERER,
      credentials: 'include',
      redirect: 'follow',
      signal: o.signal
    }), 20000, o.signal, '读取直播间信息');
  } catch (err) {
    if (err && (err.code === 'ABORTED' || err.code === 'TT_TIMEOUT')) throw err;
    throw codeError('TT_NETWORK', `读取直播间信息失败（${(err && err.message) || err}），请检查网络或代理设置`);
  }
  if (!res.ok) throw codeError('TT_NETWORK', `读取直播间信息失败（HTTP ${res.status}），请稍后再试`);
  let json;
  try {
    json = await guard(res.json(), 20000, o.signal, '读取直播间信息');
  } catch (err) {
    if (err && err.code === 'ABORTED') throw err;
    throw codeError('TT_NETWORK', 'TikTok 返回的直播间信息看不懂，可能需要先在「打开 TikTok 网页」里完成验证');
  }
  const e = tt.roomError(json);
  if (e) throw codeError(e.code, e.message);
  return tt.normalizeRoom(json, handle);
}

function roomView(room) {
  return {
    handle: room.handle,
    name: room.name,
    avatar: room.avatar,
    title: room.title,
    status: room.status,
    living: room.living,
    statusText: room.statusText,
    startTime: room.startTime,
    cover: room.cover,
    url: room.url,
    qualities: (room.streams || []).map((s) => ({ quality: s.quality, label: s.label }))
  };
}

async function liveSource(app, handle, signal) {
  const room = await liveRoom(app, handle, { signal });
  return {
    kind: 'live',
    key: `live:${room.handle.toLowerCase()}`,
    room: roomView(room),
    recording: state.recorder ? state.recorder.isRecording(room.handle) : false
  };
}

// ---------------- 解析 ----------------

async function resolveTarget(app, t, signal, done) {
  if (t.type === 'video' || t.type === 'photo') return videoSource(app, await fetchItem(app, t, signal), done);
  if (t.type === 'profile') return loadProfile(app, t, { signal });
  if (t.type === 'live') return liveSource(app, t.handle, signal);
  // 分享短链：先打开看它跳到哪里
  const r = await loader(app).open(t.url, { mode: 'any', signal });
  if (r.error) throw codeError(r.error.code, r.error.message);
  const fin = tt.classifyUrl(r.href);
  if (!fin || fin.type === 'short' || fin.type === 'unknown') {
    throw codeError('TT_UNAVAILABLE', '短链打开后不是作品、主页或直播间，链接可能已失效');
  }
  if (fin.type === 'video' || fin.type === 'photo') return videoSource(app, itemFromPage(r, fin), done);
  if (fin.type === 'profile') return loadProfile(app, fin, { resume: true, signal });
  return liveSource(app, fin.handle, signal);
}

async function parse(app, payload) {
  const text = String((payload && payload.text) || '');
  const targets = tt.extractTargets(text);
  if (!targets.length) {
    throw util.userError('没有识别到 TikTok 链接：请粘贴作品、主页或直播间链接（可以直接粘贴分享文案），也可以输入 @用户名');
  }
  const errors = [];
  for (const t of targets.filter((x) => x.type === 'unknown')) {
    errors.push({ input: t.input || t.url, message: '暂不支持这种 TikTok 链接（支持作品、图文、主页、直播间和分享短链）' });
  }
  const list = targets.filter((x) => x.type !== 'unknown');
  if (list.length > MAX_LINKS) {
    errors.push({ input: '', message: `一次最多解析 ${MAX_LINKS} 个链接，多出的 ${list.length - MAX_LINKS} 个已忽略` });
  }
  if (state.parseAbort) state.parseAbort.abort();
  const ac = new AbortController();
  state.parseAbort = ac;
  const sources = [];
  const done = downloadedMap(app);
  const todo = list.slice(0, MAX_LINKS);
  app.log(`[parse] 开始解析 ${todo.length} 个目标 (accountSource=${app.settings.get('accountSource') || 'none'}, proxy=${proxySetting(app) ? 'custom' : 'system'})`);
  try {
    for (let i = 0; i < todo.length; i++) {
      const t = todo[i];
      app.emit('parse-progress', { index: i + 1, total: todo.length });
      try {
        const src = await resolveTarget(app, t, ac.signal, done);
        if (src && !sources.some((s) => s.key === src.key)) sources.push(src);
      } catch (err) {
        if ((err && err.code === 'ABORTED') || ac.signal.aborted) {
          errors.push({ input: '', message: `已停止解析，剩下的 ${todo.length - i} 个链接没有解析` });
          break;
        }
        const errCode = (err && err.code) || '';
        const errMsg = (err && err.message) || String(err);
        app.log(`[parse] 目标解析失败 (${t.type}${errCode ? `/${errCode}` : ''}): ${errMsg}`);
        errors.push({ input: t.input || t.url, message: errMsg, code: errCode });
        if (err && err.code === 'TT_VERIFY') {
          const rest = todo.length - i - 1;
          if (rest) errors.push({ input: '', message: `TikTok 需要验证，剩下的 ${rest} 个链接没有继续解析` });
          break;
        }
      }
    }
  } finally {
    if (state.parseAbort === ac) state.parseAbort = null;
  }
  app.log(`[parse] 解析结束：成功 ${sources.length} 个来源，失败 ${errors.length} 条`);
  return { sources, errors };
}

async function profileMore(app, payload) {
  const p = payload || {};
  const handle = tt.handleFrom(p.handle);
  if (!handle) throw util.userError('TikTok 用户名不对');
  if (state.profileAbort) state.profileAbort.abort();
  const ac = new AbortController();
  state.profileAbort = ac;
  try {
    return await loadProfile(app, { handle, url: tt.profileUrl(handle) }, { more: true, have: p.have, all: !!p.all, signal: ac.signal });
  } finally {
    if (state.profileAbort === ac) state.profileAbort = null;
  }
}

// ---------------- 下载 ----------------

function downloadItem(x) {
  if (!x || !tt.validId(String(x.id || ''))) return null;
  const author = x.author && typeof x.author === 'object' ? x.author : {};
  const handle = [x.handle, author.handle].map((v) => String(v || '')).find((v) => tt.validHandle(v)) || '';
  return {
    id: String(x.id),
    type: x.type === 'photo' ? 'photo' : 'video',
    handle,
    title: String(x.title || '').slice(0, 200) || `TikTok ${x.id}`,
    cover: /^https?:\/\//.test(String(x.cover || '')) ? String(x.cover) : '',
    author: String(author.name || author.handle || (typeof x.author === 'string' ? x.author : '') || '').slice(0, 80)
  };
}

function startDownloads(app, payload) {
  const p = payload || {};
  const items = (Array.isArray(p.items) ? p.items.slice(0, MAX_DOWNLOAD) : []).map(downloadItem).filter(Boolean);
  if (!items.length) throw util.userError('没有可以下载的作品');
  const options = prefs(app);
  const done = options.skipDownloaded && !p.force ? downloadedMap(app) : new Map();
  const skipped = [];
  let started = 0;
  for (const it of items) {
    const prev = done.get(historyKey(it.id));
    if (prev) {
      skipped.push({ title: it.title, path: prev.path, item: it });
      continue;
    }
    const known = state.items.get(it.id);
    const url = known ? known.url : tt.videoUrl(it.id, it.handle, it.type);
    const type = (known && known.type) || it.type;
    app.jobs.start({
      title: (known && known.title) || it.title,
      kind: type === 'photo' ? 'image' : 'video',
      source: url,
      cover: (known && known.cover) || it.cover,
      meta: { key: historyKey(it.id), url, author: (known && (known.author.name || known.author.handle)) || it.author },
      retry: { name: 'download', payload: { items: [it], force: true } }
    }, (job) => limit(app, async () => {
      try {
        let detail = cachedItem(it.id);
        if (!detail) {
          job.update({ text: '读取作品信息' });
          detail = await fetchItem(app, { id: it.id, handle: it.handle, type: it.type, url }, job.signal);
        }
        const res = await getDownloader(app).runItem(job, detail, prefs(app));
        app.log(`[download] 完成作品 ${it.id} (${res.quality || type}, ${res.size || 0} bytes)`);
        return res;
      } catch (err) {
        if (!err || err.code !== 'ABORTED') {
          app.log(`[download] 作品 ${it.id} 任务异常 (${(err && err.code) || 'ERR'}): ${(err && err.message) || err}`);
        }
        throw err;
      }
    }));
    started += 1;
  }
  app.log(`[download] 提交下载：请求 ${items.length} 个，新建 ${started} 个，跳过已下载 ${skipped.length} 个`);
  return { started, skipped };
}

/** 下载地址失效时重新打开作品页，拿新地址和新 Cookie */
function refreshItem(app, job, d) {
  state.items.delete(d.id);
  return fetchItem(app, { id: d.id, handle: d.author && d.author.handle, type: d.type, url: d.url }, job.signal);
}

// ---------------- 网页窗口 ----------------

/** 可见窗口自己会显示加载失败；整页没加载完时宿主调用也会超时，这两种都不用再报 */
function showUrl(win, url, ua) {
  Promise.resolve()
    .then(() => win.loadURL(rewrite(url), { userAgent: ua }))
    .catch(() => {});
}

function stopWebTimer() {
  if (state.webTimer) {
    clearTimeout(state.webTimer);
    state.webTimer = null;
  }
}

async function setWebToolbarStatus(win, text, tone) {
  if (!win || win.isDestroyed()) return;
  try {
    await win.webContents.executeJavaScript(tt.webToolbarStatusScript(text, tone), false);
  } catch (e) { /* 页面正在跳转 */ }
}

/** 从已打开的 TikTok 内置浏览窗口提取当前页全部去重视频/图文链接并复制到剪贴板（#26） */
async function extractWebLinks(app, payload) {
  const p = payload || {};
  const mode = p.mode === 'fill' ? 'fill' : 'copy';
  const win = state.webWin;
  if (!win || win.isDestroyed()) {
    return { open: false, count: 0, links: [], text: '', copied: false, mode };
  }
  if (state.webExtracting) {
    return { open: true, busy: true, count: 0, links: [], text: '', copied: false, mode };
  }
  state.webExtracting = true;
  try {
    const raw = await win.webContents.executeJavaScript(tt.domLinkCollectorScript(), false);
    const pageUrl = unrewrite(String((raw && raw.pageUrl) || ''));
    const pageTitle = String((raw && raw.pageTitle) || '');
    const hrefs = Array.isArray(raw && raw.hrefs) ? raw.hrefs.map((h) => unrewrite(h)) : [];
    const extracted = tt.extractPageLinksFromHrefs(hrefs, pageUrl);
    let copied = false;
    if (extracted.count > 0 && electron.clipboard && typeof electron.clipboard.writeText === 'function') {
      try {
        await electron.clipboard.writeText(extracted.text);
        copied = true;
      } catch (e) {
        app.log(`[web] 写入剪贴板失败：${(e && e.message) || e}`);
      }
    }
    if (extracted.count > 0) {
      const tip = mode === 'fill'
        ? `✅ 已复制并填入 ${extracted.count} 条链接`
        : `✅ 已复制 ${extracted.count} 条链接到剪贴板`;
      await setWebToolbarStatus(win, tip, 'ok');
    } else {
      await setWebToolbarStatus(win, '当前页未找到视频链接，可先下滑加载再点提取', 'warn');
    }
    const result = {
      open: true,
      mode,
      count: extracted.count,
      links: extracted.links,
      items: extracted.items,
      text: extracted.text,
      copied,
      pageUrl,
      pageTitle
    };
    app.log(`[web] 批量提取本页链接完成 (${mode})：共 ${extracted.count} 条`);
    app.emit('web-links-extracted', result);
    if (mode === 'fill' && extracted.count > 0 && app.win && !app.win.isDestroyed()) {
      try {
        if (app.win.isMinimized && app.win.isMinimized()) app.win.restore();
        app.win.show();
        app.win.focus();
      } catch (e) { /* ignore */ }
    }
    return result;
  } catch (err) {
    app.log(`[web] 提取本页视频链接失败：${(err && err.message) || err}`);
    await setWebToolbarStatus(win, '提取失败，请等页面加载完成后重试', 'warn');
    throw util.userError(`提取本页视频链接失败：${(err && err.message) || err}`);
  } finally {
    state.webExtracting = false;
  }
}

/** 用和隐藏窗口同一个会话打开可见的 TikTok 网页：支持搜索/主页/信息流批量提取视频链接，也可完成安全验证 */
async function openWeb(app, payload) {
  const sess = await pageSession(app);
  const rawUrl = String((payload && payload.url) || '').trim();
  const t = tt.classifyUrl(rawUrl);
  const url = t && t.type !== 'unknown'
    ? t.url
    : (/^https?:\/\/(?:[a-z0-9-]+\.)*tiktok\.com\//i.test(rawUrl) ? rawUrl : COOKIE_URL);
  const win0 = state.webWin;
  if (win0 && !win0.isDestroyed()) {
    if (rawUrl) showUrl(win0, url, sess.ua);
    win0.focus();
    return { opened: true, reused: true };
  }
  const win = new electron.BrowserWindow({
    width: 1180,
    height: 820,
    title: 'TikTok 内置浏览器（支持一键批量提取本页视频链接 · 也可完成验证）',
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    webPreferences: { partition: sess.partition, contextIsolation: true, nodeIntegration: false }
  });
  state.webWin = win;
  const wc = win.webContents;

  const tick = async () => {
    if (!win || win.isDestroyed() || state.webWin !== win) return;
    let r = null;
    try {
      r = await wc.executeJavaScript(tt.webToolbarScript(), false);
    } catch (e) { /* 页面正在跳转 */ }
    if (!r || win.isDestroyed() || state.webWin !== win) return;
    if (r.action && r.action.mode) {
      await extractWebLinks(app, { mode: r.action.mode }).catch(() => {});
    }
  };
  const loop = async () => {
    state.webTimer = null;
    await tick();
    if (state.webWin === win && !win.isDestroyed()) {
      state.webTimer = setTimeout(loop, 450);
    }
  };
  for (const ev of ['dom-ready', 'did-navigate-in-page']) {
    wc.on(ev, () => { tick(); });
  }
  win.on('closed', () => {
    stopWebTimer();
    if (state.webWin === win) state.webWin = null;
    app.emit('web-closed', {});
  });
  showUrl(win, url, sess.ua);
  stopWebTimer();
  state.webTimer = setTimeout(loop, 450);
  app.log('[web] 已打开 TikTok 内置浏览窗口');
  return { opened: true, reused: false };
}

// ---------------- 入口 ----------------

module.exports = createApp({
  title: 'TikTok 下载',
  hosts: ['tiktok.com'],
  tools: ['ffmpeg'],
  historyMax: 5000,
  settings: SETTINGS,
  login: {
    url: LOGIN_URL,
    cookieUrl: COOKIE_URL,
    width: 1100,
    height: 800,
    importCookies: true,
    async check(app, cookie) {
      const loggedIn = tt.loggedInFromHeader(cookie);
      return { loggedIn, name: loggedIn && app.ctx && app.ctx.partition ? knownName(app, pluginSession(app)) : '' };
    }
  },
  setup(app) {
    app.log(`[startup] TikTok 下载初始化完成 (accountSource=${app.settings.get('accountSource') || 'none'}, proxy=${proxySetting(app) ? 'custom' : 'system'})`);
    // 保存设置时检查代理地址，改了代理或登录态来源就重新设到各个会话上
    app.handle('kit:settings.set', async (patch) => {
      const p = Object.assign({}, patch || {});
      const proxyChanged = Object.prototype.hasOwnProperty.call(p, 'proxy');
      if (proxyChanged) p.proxy = checkProxy(p.proxy);
      const out = app.settings.patch(p);
      app.emit('settings', out);
      if (proxyChanged || Object.prototype.hasOwnProperty.call(p, 'accountSource')) {
        state.proxied.clear();
        try {
          await pageSession(app);
        } catch (e) { /* 下次用到时再设 */ }
      }
      return out;
    });
    // 登录窗口用插件自己的会话，打开前先设好代理
    app.handle('kit:login.open', async () => {
      if (app.ctx && app.ctx.partition) await applyProxy(app, app.ctx.partition);
      return app.openLogin();
    });

    app.handle('whoami', () => whoami(app));
    app.handle('validate', (p) => {
      try {
        return { ok: true, proxy: checkProxy(p && p.proxy) };
      } catch (err) {
        return { ok: false, message: err.message };
      }
    });
    app.handle('parse', (p) => parse(app, p));
    app.handle('parse.stop', () => {
      if (state.parseAbort) state.parseAbort.abort();
      return { stopped: true };
    });
    app.handle('profile.more', (p) => profileMore(app, p));
    app.handle('profile.stop', () => {
      if (state.profileAbort) state.profileAbort.abort();
      return { stopped: true };
    });
    app.handle('download', (p) => startDownloads(app, p));
    app.handle('downloaded', (p) => {
      const ids = Array.isArray(p && p.ids) ? p.ids.slice(0, 5000) : [];
      const done = downloadedMap(app);
      return ids.map(String).filter((id) => tt.validId(id) && done.has(historyKey(id)));
    });
    app.handle('live.info', async (p) => {
      const handle = tt.handleFrom(p && p.handle);
      if (!handle) throw util.userError('TikTok 用户名不对');
      return liveSource(app, handle);
    });
    app.handle('live.start', async (p) => {
      const handle = tt.handleFrom(p && p.handle);
      if (!handle) throw util.userError('TikTok 用户名不对');
      const rec = getRecorder(app);
      if (rec.isRecording(handle)) return { recording: rec.list().find((s) => s.handle.toLowerCase() === handle.toLowerCase()) };
      const room = await liveRoom(app, handle);
      return { recording: await rec.start(room), room: roomView(room) };
    });
    app.handle('live.stop', (p) => ({ stopped: state.recorder ? state.recorder.stop(String((p && p.handle) || '')) : false }));
    app.handle('live.list', () => (state.recorder ? state.recorder.list() : []));
    app.handle('live.leftovers', () => getRecorder(app).leftovers());
    app.handle('live.recover', async (p) => {
      const job = await getRecorder(app).recover(p && p.dir, p && p.stem);
      return { jobId: job && job.id };
    });
    app.handle('web.open', (p) => openWeb(app, p));
    app.handle('web.status', () => ({ open: !!(state.webWin && !state.webWin.isDestroyed()) }));
    app.handle('web.extract', (p) => extractWebLinks(app, p));
  },
  teardown() {
    stopWebTimer();
    if (state.parseAbort) state.parseAbort.abort();
    if (state.profileAbort) state.profileAbort.abort();
    if (state.recorder) state.recorder.dispose();
    if (state.loader) state.loader.dispose();
    if (state.webWin) {
      try {
        if (!state.webWin.isDestroyed()) state.webWin.destroy();
      } catch (e) { /* ignore */ }
    }
    state.loader = null;
    state.downloader = null;
    state.recorder = null;
    state.limiter = null;
    state.limiterSize = 0;
    state.items.clear();
    state.seeded.clear();
    state.proxied.clear();
    state.parseAbort = null;
    state.profileAbort = null;
    state.webWin = null;
  }
});
