/**
 * 用隐藏窗口打开 TikTok 网页，读取页面自己带的数据。
 *
 * 做法移植自「TikTok 下载器」（111330.com，MIT）的 tiktokWeb.js：TikTok 的接口要网页脚本自己签名，
 * 插件不计算签名，而是在隐藏窗口里打开真实页面，读页面自带的作品数据；主页「加载更多」就是往下滚动，
 * 让网页自己请求作品列表，预加载脚本复制一份响应。作品页读不到数据时，退回原版的办法：记下播放器实际请求的视频地址。
 * 所有页面共用一个隐藏窗口、按顺序打开，两次之间留间隔；遇到验证码只提示用户自己去网页里完成。
 */

'use strict';

const path = require('path');
const tt = require('./tiktok');

const PRELOAD = path.join(__dirname, 'capture-preload.js');
const MEDIA_FILTER = [
  '*://*.tiktok.com/*',
  '*://*.tiktokcdn.com/*',
  '*://*.tiktokcdn-us.com/*',
  '*://*.tiktokcdn-eu.com/*',
  '*://*.tiktokv.com/*',
  '*://*.tiktokv.us/*',
  '*://*.byteoversea.com/*',
  '*://*.ibytedtos.com/*'
];
const VERIFY_TEXT = 'TikTok 要求先完成安全验证：点「打开 TikTok 网页」，在打开的窗口里完成验证后再试';
const LOGIN_TEXT = '这个页面要登录 TikTok 才能看：请先登录（或选择保持器里的 TikTok 账号）后再试';

function abortError() {
  const err = new Error('已取消');
  err.code = 'ABORTED';
  return err;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    const timer = setTimeout(done, Math.max(0, ms));
    function done() {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }
    function onAbort() {
      clearTimeout(timer);
      reject(abortError());
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function codeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/** loadURL 的报错转成给用户看的错误；不算失败的返回 null */
function loadError(err) {
  const msg = String((err && err.message) || err);
  // 短链跳转、页面自己换地址时会报 ERR_ABORTED，继续等新页面就行；宿主调用超时只说明整页还没加载完
  if (/ERR_ABORTED|\(-3\)|宿主调用超时/.test(msg)) return null;
  const code = (msg.match(/ERR_[A-Z_]+/) || [''])[0];
  return codeError('TT_NETWORK', `打开 TikTok 网页失败${code ? `（${code}）` : ''}，请检查网络或代理设置后重试`);
}

/* eslint-disable no-undef */
/** 在 TikTok 页面里执行：只读数据，返回 JSON 字符串。不能引用外面的变量。MODE: video | profile | any */
function pageReader(MODE) {
  const out = { href: location.href, ready: document.readyState !== 'loading', title: document.title || '' };
  const shown = (el) => {
    const box = el.getBoundingClientRect();
    if (box.width < 80 || box.height < 40) return false;
    const st = getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none' && st.opacity !== '0';
  };
  const any = (sel) => {
    try {
      return Array.from(document.querySelectorAll(sel)).some(shown);
    } catch (e) {
      return false;
    }
  };
  out.verify = any('[id*="captcha" i], [class*="captcha" i], iframe[src*="captcha" i], iframe[src*="verify" i]');
  out.loginWall = any('[data-e2e="login-modal"], [id*="login-modal" i], [class*="LoginModal"]');
  let scope = null;
  try {
    const el = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
    const j = el ? JSON.parse(el.textContent || '{}') : null;
    scope = j && j.__DEFAULT_SCOPE__ ? j.__DEFAULT_SCOPE__ : null;
  } catch (e) {
    scope = null;
  }
  out.hasData = !!scope;
  const me = scope && scope['webapp.app-context'] && scope['webapp.app-context'].user;
  if (me && (me.uniqueId || me.nickName || me.nickname)) {
    out.me = { handle: String(me.uniqueId || ''), name: String(me.nickName || me.nickname || '') };
  }
  const meta = (n) => {
    const m = document.querySelector(`meta[property="${n}"]`) || document.querySelector(`meta[name="${n}"]`);
    return m ? String(m.getAttribute('content') || '') : '';
  };
  const text = (sel) => {
    const el = document.querySelector(sel);
    return el ? String(el.textContent || '').trim() : '';
  };
  if (MODE === 'video' || MODE === 'any') {
    const vd = scope && scope['webapp.video-detail'];
    if (vd) {
      out.video = {
        status: Number(vd.statusCode) || 0,
        msg: String(vd.statusMsg || ''),
        item: (vd.itemInfo && vd.itemInfo.itemStruct) || null
      };
    }
    const v = document.querySelector('video');
    const src = v ? String(v.currentSrc || v.src || '') : '';
    out.videoSrc = /^https?:/i.test(src) ? src : '';
    out.poster = v ? String(v.poster || '') : '';
    out.ogTitle = meta('og:title');
    out.ogDesc = meta('og:description') || meta('description');
    out.ogImage = meta('og:image');
  }
  if (MODE === 'profile' || MODE === 'any') {
    const ud = scope && scope['webapp.user-detail'];
    if (ud) {
      const info = ud.userInfo || {};
      out.profile = {
        status: Number(ud.statusCode) || 0,
        msg: String(ud.statusMsg || ''),
        user: info.user || null,
        stats: info.stats || null
      };
    }
    const avatar = document.querySelector('[data-e2e="user-avatar"] img');
    out.dom = {
      uniqueId: text('[data-e2e="user-title"]'),
      nickname: text('[data-e2e="user-subtitle"]'),
      bio: text('[data-e2e="user-bio"]'),
      avatar: avatar ? String(avatar.currentSrc || avatar.src || '') : '',
      followers: text('[data-e2e="followers-count"]'),
      following: text('[data-e2e="following-count"]'),
      likes: text('[data-e2e="likes-count"]')
    };
    const cards = [];
    document.querySelectorAll('[data-e2e="user-post-item"]').forEach((el) => {
      const a = el.querySelector('a[href*="/video/"], a[href*="/photo/"]') || el.closest('a[href*="/video/"], a[href*="/photo/"]');
      const href = a ? String(a.getAttribute('href') || '') : '';
      const m = href.match(/\/(video|photo)\/(\d{15,25})/);
      if (!m) return;
      const img = el.querySelector('img');
      const box = el.parentElement || el;
      const descEl = box.querySelector('[data-e2e="user-post-item-desc"]');
      const views = el.querySelector('[data-e2e="video-views"]');
      cards.push({
        id: m[2],
        kind: m[1],
        cover: img ? String(img.currentSrc || img.src || '') : '',
        desc: descEl ? String(descEl.textContent || '').trim() : (img ? String(img.alt || '') : ''),
        views: views ? String(views.textContent || '').trim() : ''
      });
    });
    out.cards = cards;
    const store = window.__zcTtCapture;
    out.bodies = Array.isArray(store) ? store.splice(0, store.length).map((x) => x.text) : [];
  }
  return JSON.stringify(out);
}

/** 滚到页面底部，让 TikTok 自己加载下一页 */
function pageScroller() {
  const el = document.scrollingElement || document.documentElement;
  window.scrollTo(0, el.scrollHeight);
  window.dispatchEvent(new Event('scroll'));
  return el.scrollHeight;
}

/** 静音播放一次，让播放器去请求视频（原版的兜底办法） */
function pagePlayer() {
  const v = document.querySelector('video');
  if (!v) return false;
  v.muted = true;
  try {
    const p = v.play();
    if (p && p.catch) p.catch(() => {});
  } catch (e) { /* ignore */ }
  return true;
}
/* eslint-enable no-undef */

function pathOf(href) {
  try {
    return new URL(href).pathname;
  } catch (e) {
    return '';
  }
}

/** 读到的页面状态换成错误 { code, message }；没有问题返回 null */
function pageError(r, mode) {
  if (!r) return null;
  if (r.verify) return { code: 'TT_VERIFY', message: VERIFY_TEXT };
  if (/^\/login(\/|$)/.test(pathOf(r.href))) return { code: 'TT_LOGIN', message: LOGIN_TEXT };
  if ((mode === 'video' || mode === 'any') && r.video && r.video.status) return tt.videoStatusError(r.video.status, r.video.msg);
  if ((mode === 'profile' || mode === 'any') && r.profile && r.profile.status) return tt.profileStatusError(r.profile.status);
  return null;
}

function profileEmpty(p) {
  return !!(p && p.stats && p.stats.videoCount !== undefined && Number(p.stats.videoCount) === 0);
}

/** 网页读到的主页数据整理成 tt.normalizeProfile 要的样子 */
function profileInput(r) {
  const p = (r && r.profile) || {};
  return { status: p.status, statusMsg: p.msg, user: p.user, stats: p.stats, dom: (r && r.dom) || {}, title: (r && r.title) || '' };
}

class TikTokPage {
  /**
   * opts: {
   *   electron,                          require('electron')（隔离进程里是客户端提供的代理）
   *   session: async () => ({ key, partition, ua })   当前登录态对应的会话（代理已经设好）
   *   rewrite(url) / unrewrite(url)      测试时把 TikTok 地址指到本机模拟服务
   *   mediaFilter                        监听播放器请求用的地址规则
   *   minGap, jitter, timeout, settle, scrollWait, idleClose（毫秒）
   * }
   */
  constructor(opts) {
    const o = opts || {};
    this.electron = o.electron;
    this.session = o.session;
    this.rewrite = o.rewrite || ((u) => u);
    this.unrewrite = o.unrewrite || ((u) => u);
    this.mediaFilter = o.mediaFilter || MEDIA_FILTER;
    this.minGap = o.minGap === undefined ? 1500 : o.minGap;
    this.jitter = o.jitter === undefined ? 800 : o.jitter;
    this.timeout = o.timeout || 30000;
    this.settle = o.settle || 6000;
    this.scrollWait = o.scrollWait || 2200;
    this.idleClose = o.idleClose || 45000;
    this.log = o.log || (() => {});
    this.win = null;
    this.winKey = '';
    this.current = '';
    this.lastLoadAt = 0;
    this.nav = null;
    this.idleTimer = null;
    this.chain = Promise.resolve();
    this.disposed = false;
    this.mediaPartition = '';
    this.me = new Map();
    this.resetPage();
  }

  resetPage() {
    this.media = [];
    this.pageItems = new Map();
    this.pageHasMore = null;
  }

  /** 所有操作排队执行：一个隐藏窗口同一时间只开一个页面 */
  queue(fn) {
    const run = this.chain.then(() => {
      if (this.disposed) throw codeError('TT_CLOSED', '插件正在停止');
      clearTimeout(this.idleTimer);
      return fn();
    });
    this.chain = run.catch(() => {}).then(() => this.scheduleIdle());
    return run;
  }

  scheduleIdle() {
    clearTimeout(this.idleTimer);
    if (this.disposed || !this.win) return;
    this.idleTimer = setTimeout(() => this.closeWindow(), this.idleClose);
    if (this.idleTimer.unref) this.idleTimer.unref();
  }

  closeWindow() {
    clearTimeout(this.idleTimer);
    const win = this.win;
    this.win = null;
    this.winKey = '';
    this.current = '';
    this.resetPage();
    this.unwatchMedia();
    if (win) {
      try {
        if (!win.isDestroyed()) win.destroy();
      } catch (e) { /* ignore */ }
    }
  }

  dispose() {
    this.disposed = true;
    this.closeWindow();
  }

  /** 记下播放器实际请求到的视频地址：网页数据读不到时用它下载 */
  watchMedia(partition) {
    if (this.mediaPartition === partition) return;
    this.unwatchMedia();
    try {
      const ses = this.electron.session.fromPartition(partition);
      ses.webRequest.onResponseStarted({ urls: this.mediaFilter }, (details) => {
        const code = Number(details && details.statusCode) || 0;
        if (code >= 400) return;
        const u = this.unrewrite(String((details && details.url) || ''));
        if (tt.isMediaUrl(u) && this.media.length < 60 && !this.media.includes(u)) this.media.push(u);
      });
      this.mediaPartition = partition;
    } catch (e) {
      this.log('warn', `监听播放器请求失败：${e.message}`);
    }
  }

  unwatchMedia() {
    const partition = this.mediaPartition;
    if (!partition) return;
    this.mediaPartition = '';
    try {
      this.electron.session.fromPartition(partition).webRequest.onResponseStarted(null);
    } catch (e) { /* ignore */ }
  }

  ensureWindow(sess) {
    if (this.win && !this.win.isDestroyed() && this.winKey === sess.key) return this.win;
    this.closeWindow();
    const { BrowserWindow } = this.electron;
    const win = new BrowserWindow({
      show: false,
      width: 1280,
      height: 900,
      webPreferences: {
        partition: sess.partition || undefined,
        preload: PRELOAD,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        offscreen: true,
        spellcheck: false
      }
    });
    try {
      const muted = win.webContents.setAudioMuted(true);
      if (muted && typeof muted.catch === 'function') muted.catch(() => {});
    } catch (e) { /* ignore */ }
    win.on('closed', () => {
      if (this.win === win) {
        this.win = null;
        this.winKey = '';
        this.current = '';
        this.resetPage();
      }
    });
    this.win = win;
    this.winKey = sess.key;
    this.current = '';
    this.watchMedia(sess.partition);
    return win;
  }

  async gap(signal) {
    if (!this.lastLoadAt || (!this.minGap && !this.jitter)) return;
    const wait = this.lastLoadAt + this.minGap + Math.round(Math.random() * this.jitter) - Date.now();
    if (wait > 0) await sleep(wait, signal);
  }

  /**
   * 打开网址：新页面的文档能读了（dom-ready）就交给 poll，不等图片、视频这些全部加载完。
   * 整页加载可能拖很久，插件进程里调宿主又有 30 秒上限，等整页只会白白超时。
   * 文档就绪之后才报出来的加载失败记在 this.nav 上，poll 看到就停。
   */
  async navigate(win, url, ua, signal) {
    if (signal && signal.aborted) throw abortError();
    this.current = '';
    this.resetPage();
    this.lastLoadAt = Date.now();
    const nav = { error: null };
    this.nav = nav;
    const wc = win.webContents;
    let finish = null;
    const settled = new Promise((resolve) => { finish = resolve; });
    const onReady = () => finish(null);
    const onAbort = () => finish(abortError());
    // 等不到新页面时不能往下读：窗口里可能还是上一个页面
    const timer = setTimeout(() => {
      this.log('warn', `[page] 打开页面超时 (${this.timeout}ms)`);
      finish(codeError('TT_TIMEOUT', 'TikTok 网页加载超时，请检查网络或代理后重试'));
    }, this.timeout);
    wc.once('dom-ready', onReady);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve()
      .then(() => win.loadURL(this.rewrite(url), ua ? { userAgent: ua } : undefined))
      .then(onReady, (err) => {
        const e = loadError(err);
        if (!e) return;
        this.log('warn', `[page] 加载失败: ${e.message}`);
        nav.error = e;
        finish(e);
      });
    try {
      const err = await settled;
      if (err) throw err;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      wc.removeListener('dom-ready', onReady);
    }
  }

  async exec(win, fn) {
    return win.webContents.executeJavaScript(`(${fn.toString()})()`, false);
  }

  /** 收下网页自己请求到的作品列表 */
  absorb(bodies) {
    const { items, hasMore } = tt.listFromPage(bodies, [], '');
    for (const it of items) if (!this.pageItems.has(it.id)) this.pageItems.set(it.id, it);
    if (hasMore !== null) this.pageHasMore = hasMore;
  }

  async read(win, mode) {
    let text = '';
    try {
      text = await win.webContents.executeJavaScript(`(${pageReader.toString()})(${JSON.stringify(mode)})`, false);
    } catch (e) {
      return null;
    }
    let r = null;
    try {
      r = JSON.parse(String(text || ''));
    } catch (e) {
      return null;
    }
    if (!r || typeof r !== 'object') return null;
    r.href = this.unrewrite(r.href);
    if (r.me && this.winKey) {
      this.me.set(this.winKey, r.me);
      if (this.me.size > 20) this.me.delete(this.me.keys().next().value);
    }
    if (Array.isArray(r.bodies) && r.bodies.length) this.absorb(r.bodies);
    delete r.bodies;
    r.media = this.media.slice();
    r.error = pageError(r, mode);
    return r;
  }

  /** 页面数据是否已经够用 */
  done(r, mode) {
    let kind = mode;
    if (mode === 'any') {
      const fin = tt.classifyUrl(r.href);
      if (!fin || fin.type === 'short') return false;
      kind = fin.type === 'photo' ? 'video' : fin.type;
    }
    if (kind === 'video') return !!(r.video && r.video.item);
    if (kind === 'profile') {
      if (!r.profile || !r.profile.user) return false;
      return this.pageItems.size > 0 || (r.cards && r.cards.length > 0) || profileEmpty(r.profile);
    }
    return !!r.ready;
  }

  /** 等页面数据就绪：作品 / 主页数据出现，或者遇到验证、登录、作品不可见 */
  async poll(win, mode, signal) {
    const started = Date.now();
    let last = null;
    let readyAt = 0;
    let played = false;
    while (Date.now() - started < this.timeout) {
      if (signal && signal.aborted) throw abortError();
      if (this.nav && this.nav.error) throw this.nav.error;
      const r = await this.read(win, mode);
      if (r) {
        last = r;
        if (r.error || this.done(r, mode)) return r;
        if (r.ready && !readyAt) readyAt = Date.now();
        if (readyAt && Date.now() - readyAt > this.settle) {
          if (mode !== 'profile' && !played && !r.media.length && !r.videoSrc) {
            played = true;
            readyAt = Date.now();
            try {
              await this.exec(win, pagePlayer);
            } catch (e) { /* ignore */ }
          } else {
            return r;
          }
        }
      }
      await sleep(250, signal);
    }
    if (last) return last;
    throw codeError('TT_TIMEOUT', 'TikTok 网页加载超时，请检查网络或代理后重试');
  }

  async visit(url, mode, opts) {
    const o = opts || {};
    const sess = o.session || await this.session();
    await this.gap(o.signal);
    const win = this.ensureWindow(sess);
    await this.navigate(win, url, sess.ua, o.signal);
    const r = await this.poll(win, mode, o.signal);
    if (r && r.error) this.log('warn', `[page] 页面状态异常 (${r.error.code}): ${r.error.message}`);
    const fin = tt.classifyUrl(r.href);
    this.current = fin && fin.type !== 'unknown' ? String(fin.key).toLowerCase() : '';
    return { win, r };
  }

  /** 打开一个页面并读数据。opts: { mode: 'video'|'profile'|'any', signal, session } */
  open(url, opts) {
    const o = opts || {};
    return this.queue(async () => {
      const { r } = await this.visit(url, o.mode || 'video', o);
      return r;
    });
  }

  /** 主页卡片（只有 id、封面）和网页请求到的完整数据合并，按页面上的顺序 */
  collect(cardMap, handle) {
    const light = tt.listFromPage([], Array.from(cardMap.values()), handle).items;
    const out = [];
    const used = new Set();
    for (const c of light) {
      out.push(this.pageItems.get(c.id) || c);
      used.add(c.id);
    }
    for (const [id, it] of this.pageItems) if (!used.has(id)) out.push(it);
    return out;
  }

  /**
   * 主页：先读首屏，再往下滚动，直到收集到 target 个作品、没有更多、连续几次没有新作品，
   * 或者遇到登录弹窗 / 验证。opts: { key, handle, target, resume, signal, onProgress }
   * resume=true 时如果隐藏窗口还停在这个主页，就接着滚动，不重新打开。
   * 返回 { r, profile, items, hasMore, loginWall, verify, stopped }。
   */
  profile(url, opts) {
    const o = opts || {};
    return this.queue(async () => {
      let win = this.win;
      let r = null;
      const key = String(o.key || '').toLowerCase();
      if (o.resume && key && this.current === key && win && !win.isDestroyed()) {
        r = await this.read(win, 'profile');
        if (r && r.error && r.error.code !== 'TT_VERIFY') r = null;
      }
      if (!r || r.error) {
        const v = await this.visit(url, 'profile', o);
        win = v.win;
        r = v.r;
      }
      const fin = tt.classifyUrl(r.href);
      const handle = (fin && fin.handle) || o.handle || '';
      const result = { r, profile: null, items: [], hasMore: false, loginWall: false, verify: false, stopped: false };
      if (r.error && r.error.code !== 'TT_VERIFY') return result;
      result.profile = tt.normalizeProfile(profileInput(r), handle);
      const cardMap = new Map();
      const mergeCards = (list) => {
        for (const c of list || []) if (c && c.id && !cardMap.has(c.id)) cardMap.set(c.id, c);
      };
      const count = () => {
        let n = this.pageItems.size;
        for (const id of cardMap.keys()) if (!this.pageItems.has(id)) n += 1;
        return n;
      };
      mergeCards(r.cards);
      const target = Math.max(0, Number(o.target) || 0);
      let verify = !!(r.error && r.error.code === 'TT_VERIFY');
      let loginWall = !!r.loginWall;
      let idle = 0;
      let rounds = 0;
      // 停止时保留已经读到的作品，窗口也停在原处，下次「加载更多」接着滚动
      while (!verify && count() < target && this.pageHasMore !== false && idle < 3 && rounds < 500) {
        if (o.signal && o.signal.aborted) {
          result.stopped = true;
          break;
        }
        if (loginWall && idle >= 1) break;
        const before = count();
        try {
          await this.exec(win, pageScroller);
        } catch (e) {
          break;
        }
        try {
          await sleep(this.scrollWait, o.signal);
        } catch (e) {
          result.stopped = true;
          break;
        }
        const next = await this.read(win, 'profile');
        if (!next) break;
        mergeCards(next.cards);
        if (next.error) {
          if (next.error.code === 'TT_VERIFY') verify = true;
          break;
        }
        loginWall = !!next.loginWall;
        idle = count() > before ? 0 : idle + 1;
        rounds += 1;
        if (o.onProgress) o.onProgress({ loaded: count() });
      }
      result.items = this.collect(cardMap, handle);
      result.verify = verify;
      result.loginWall = loginWall && !verify && this.pageHasMore !== false;
      const exhausted = this.pageHasMore === false || (idle >= 3 && !loginWall) || profileEmpty(r.profile);
      result.hasMore = !exhausted;
      return result;
    });
  }
}

module.exports = { TikTokPage, pageReader, pageScroller, pageError, profileInput, sleep, abortError, codeError, VERIFY_TEXT, LOGIN_TEXT, MEDIA_FILTER };
