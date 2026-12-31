/**
 * 下载一个 TikTok 作品：视频、图文图片、背景音乐走客户端下载中心，可选封面和文案 .txt。
 * TikTok 的视频地址要带打开网页时拿到的 Cookie 和 Referer 才给下载（缺一样就是 403），
 * 所以每次下载前从页面会话取当前的 Cookie；地址过期时重新打开一次作品页拿新地址。
 * 目录：<下载目录>/<作者>/<文件名>.mp4；图文：<下载目录>/<作者>/<文件名>/01.jpg …
 */

'use strict';

const fs = require('fs');
const path = require('path');
const tt = require('./tiktok');

function historyKey(id) {
  return `tiktok:${id}`;
}

function fileSize(p) {
  try {
    const st = fs.statSync(p);
    return st.isFile() ? st.size : 0;
  } catch (e) {
    return 0;
  }
}

/** 按文件头判断图片的真实格式；认不出返回 '' */
function sniffImageExt(file) {
  const buf = Buffer.alloc(16);
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    if (fs.readSync(fd, buf, 0, 16, 0) < 12) return '';
  } catch (e) {
    return '';
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch (e) { /* ignore */ }
  }
  if (buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') return '.png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  if (buf.toString('ascii', 0, 3) === 'GIF') return '.gif';
  if (buf.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buf.toString('ascii', 8, 12);
    if (/^(heic|heix|heim|heis|hevc|hevx|mif1|msf1)$/.test(brand)) return '.heic';
    if (/^avi[fs]$/.test(brand)) return '.avif';
  }
  return '';
}

/** 图片服务常常返回和地址后缀不同的格式（webp、heic），扩展名按实际内容改正 */
function fixImageExt(file) {
  const real = sniffImageExt(file);
  const ext = path.extname(file).toLowerCase();
  if (!real || real === ext || (real === '.jpg' && ext === '.jpeg')) return file;
  const next = `${file.slice(0, file.length - ext.length)}${real}`;
  try {
    if (fs.existsSync(next)) return file;
    fs.renameSync(file, next);
    return next;
  } catch (e) {
    return file;
  }
}

function audioExt(url) {
  const m = String(url || '').toLowerCase().match(/\.(mp3|m4a|aac|wav|ogg)(\?|#|$)/);
  return m ? `.${m[1]}` : '.mp3';
}

function hostOnly(url) {
  try {
    return new URL(String(url || '')).hostname;
  } catch (e) {
    return 'unknown';
  }
}

/**
 * 检查下载下来的音视频文件头是否其实是 HTML/XML/JSON 错误页（某些节点会返回 HTTP 200 + 拦截页）。
 * 真实视频（mp4/webm/ts）或二进制数据不会以 <html / <!doctype / <?xml / JSON 错误对象开头。
 */
function looksLikeErrorBody(file) {
  const buf = Buffer.alloc(256);
  let fd = null;
  let read = 0;
  try {
    fd = fs.openSync(file, 'r');
    read = fs.readSync(fd, buf, 0, 256, 0);
  } catch (e) {
    return false;
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch (e) { /* ignore */ }
  }
  if (read <= 0) return false;
  const head = buf.subarray(0, read).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  if (/^<(?:!doctype\s+html|html\b|\?xml\b)/i.test(head)) return true;
  if (head.startsWith('{') && /"(?:status_?code|error|message|code)"\s*:/i.test(head)) return true;
  return false;
}

/**
 * 将原始网络/HTTP 下载报错转化为清晰的中文故障提示（保留原始状态码/错误码以便排障，#473）。
 */
function describeDownloadError(err) {
  if (!err) return Object.assign(new Error('下载失败，请检查网络或代理后重试'), { code: 'DOWNLOAD_FAILED' });
  if (err.code === 'ABORTED') return err;
  const raw = String(err.message || err).trim();
  if (!raw || /请检查|请先|代理设置|打开 TikTok 网页|无效网页/.test(raw)) return err;

  let msg = raw;
  let code = err.code || 'DOWNLOAD_FAILED';
  if (/\bHTTP\s*403\b/i.test(raw)) {
    msg = '下载被 TikTok 拒绝（HTTP 403）：视频链接或会话已失效，或当前节点受限。请切换代理节点，或点「打开 TikTok 网页」完成验证 / 登录后重新解析';
  } else if (/\bHTTP\s*(404|410)\b/i.test(raw)) {
    msg = `视频地址已过期或作品不可访问（${raw.trim()}），请重新解析后再下载`;
  } else if (/ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|ERR_NO_SUPPORTED_PROXIES/i.test(raw)) {
    msg = `代理连接失败（${raw}）：请检查「设置 → 代理」地址或代理软件是否正常运行`;
    code = 'TT_NETWORK';
  } else if (/ERR_TIMED_OUT|ETIMEDOUT|ERR_CONNECTION_|ERR_NAME_NOT_RESOLVED|ERR_NETWORK|ERR_SSL|fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND/i.test(raw)) {
    msg = `下载网络连接失败（${raw}）：请检查网络或代理设置后重试`;
    code = 'TT_NETWORK';
  } else if (/EACCES|EPERM|ENOSPC|无法写入|无法创建下载目录/i.test(raw)) {
    msg = `保存文件失败（${raw}）：请检查下载目录写入权限与磁盘剩余空间`;
  }
  return Object.assign(new Error(msg), { code });
}

/** 汇总所有候选视频地址：首选画质主备地址在前，其余画质档位的唯一地址作为容灾兜底 */
function videoCandidates(detail, pick, prefs) {
  const seen = new Set();
  const out = [];
  const add = (u) => {
    const s = String(u || '').trim();
    if (!s || seen.has(s)) return;
    seen.add(s);
    out.push(s);
  };
  if (pick) {
    add(pick.url);
    for (const b of pick.backups || []) add(b);
  }
  const rest = (Array.isArray(detail && detail.variants) ? detail.variants : []).slice().sort((a, b) => {
    const aPref = prefs && prefs.codec === 'any' ? 0 : (a.codec === 'h264' ? 1 : 0);
    const bPref = prefs && prefs.codec === 'any' ? 0 : (b.codec === 'h264' ? 1 : 0);
    return bPref - aPref || (b.bitrate || 0) - (a.bitrate || 0);
  });
  for (const v of rest) {
    if (!v) continue;
    add(v.url);
    for (const b of v.backups || []) add(b);
  }
  return out;
}

/**
 * @param {object} deps {
 *   app, util, ua,
 *   cookie: async (url) => 'a=b; c=d'       页面会话当前的 TikTok Cookie（不是 TikTok 自己域名的地址返回 ''）
 *   partition: async () => 'persist:guest'  下载用的会话；'' 表示插件自己的会话。下载中心会用这个会话里的
 *                                           Cookie 顶替 headers 里的 Cookie，所以要和取 Cookie 的页面会话是同一个
 *   refresh: async (job, detail) => detail  重新打开作品页拿新地址；可以不给
 *   rewrite(url)                            只在测试时用：把 TikTok 的媒体地址指到本机模拟服务
 * }
 */
function createDownloader(deps) {
  const { app, util } = deps;
  const rewrite = deps.rewrite || ((u) => u);
  const log = typeof deps.log === 'function' ? deps.log : (app && typeof app.log === 'function' ? (...a) => app.log(...a) : (() => {}));
  const aborted = (job, err) => job.signal.aborted || (err && err.code === 'ABORTED');

  async function part(url, filename, dir) {
    const h = { Referer: tt.REFERER, 'User-Agent': deps.ua };
    let cookie = '';
    try {
      cookie = deps.cookie ? await deps.cookie(url) : '';
    } catch (e) {
      cookie = '';
    }
    if (cookie) h.Cookie = cookie;
    const out = { url: rewrite(url), filename, dir, headers: h };
    let partition = '';
    try {
      partition = deps.partition ? await deps.partition() : '';
    } catch (e) {
      partition = '';
    }
    if (partition) out.partition = partition;
    return out;
  }

  /** 按顺序试候选地址，第一个下载成功的为准 */
  async function fetchOne(job, candidates, filename, dir, range, opts) {
    const o = opts || {};
    const list = candidates.filter(Boolean);
    let lastErr = null;
    for (let i = 0; i < list.length; i++) {
      const url = list[i];
      job.throwIfCanceled();
      try {
        const [file] = await app.downloadAll(job, [await part(url, filename, dir)], range);
        if (!fileSize(file)) {
          try {
            if (file) fs.unlinkSync(file);
          } catch (e) { /* ignore */ }
          throw util.userError('下载到的是空文件（0 字节），可能是视频链接已失效或被网络拦截');
        }
        if (o.checkMedia && looksLikeErrorBody(file)) {
          try {
            if (file) fs.unlinkSync(file);
          } catch (e) { /* ignore */ }
          throw util.userError('下载到的是无效网页或错误响应（非视频文件），可能是会话已过期或节点被拦截');
        }
        return file;
      } catch (err) {
        if (aborted(job, err)) throw err;
        lastErr = err;
        log(`[download] 候选地址 ${i + 1}/${list.length} (${hostOnly(url)}) 失败: ${(err && err.message) || err}`);
      }
    }
    throw describeDownloadError(lastErr || util.userError('下载失败'));
  }

  function parentDir(detail, prefs) {
    const author = prefs.folderByAuthor === false ? '' : tt.authorFolder(detail);
    const dir = author ? app.subDir(author) : app.downloadDir();
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  async function runVideo(job, detail, ctx) {
    const { prefs, parent, base, end, files } = ctx;
    const pick = tt.pickVariant(detail.variants, { quality: prefs.quality, codec: prefs.codec });
    if (!pick) throw util.userError('没有找到这个作品的视频地址');
    const extras = [];
    if (prefs.saveCover && detail.cover) extras.push('cover');
    if (prefs.saveMusic && detail.music && detail.music.url) extras.push('music');
    const videoEnd = end - extras.length * 2;
    const quality = String(pick.text || '').trim() || '视频';
    const candidates = videoCandidates(detail, pick, prefs);
    const file = await fetchOne(job, candidates, `${base}.mp4`, parent, {
      from: 0,
      to: videoEnd,
      text: `下载视频 · ${quality}`
    }, { checkMedia: true });
    files.push(file);
    let at = videoEnd;
    for (const kind of extras) {
      try {
        if (kind === 'cover') {
          files.push(fixImageExt(await fetchOne(job, [detail.cover], `${base}.jpg`, parent, { from: at, to: at + 2, text: '保存封面' })));
        } else {
          files.push(await fetchOne(job, [detail.music.url], `${base}_音乐${audioExt(detail.music.url)}`, parent,
            { from: at, to: at + 2, text: '保存背景音乐' }, { checkMedia: true }));
        }
      } catch (err) {
        if (aborted(job, err)) throw err;
      }
      at += 2;
    }
    return { path: file, dir: parent, quality };
  }

  async function runPhoto(job, detail, ctx) {
    const { parent, base, end, files, dirs } = ctx;
    const images = detail.images || [];
    if (!images.length) throw util.userError('没有找到这个图文作品的图片');
    let dir = path.join(parent, base);
    // 已经有同名文件夹（重新下载）时另建一个，不覆盖也不混在一起
    try {
      if (fs.existsSync(dir) && fs.readdirSync(dir).length) dir = util.uniquePath(parent, base);
    } catch (e) { /* ignore */ }
    fs.mkdirSync(dir, { recursive: true });
    dirs.push(dir);
    const withMusic = !!(detail.music && detail.music.url);
    const steps = images.length + (withMusic ? 1 : 0);
    const width = images.length >= 100 ? 3 : 2;
    let step = 0;
    const range = (text) => ({ from: Math.floor((step / steps) * end), to: Math.floor(((step + 1) / steps) * end), text });
    for (let i = 0; i < images.length; i++) {
      const img = images[i];
      const num = String(i + 1).padStart(width, '0');
      files.push(fixImageExt(await fetchOne(job, [img.url].concat(img.backups || []), `${num}.jpg`, dir,
        range(`下载图片 ${i + 1}/${images.length}`))));
      step += 1;
    }
    let music = false;
    if (withMusic) {
      try {
        files.push(await fetchOne(job, [detail.music.url], `背景音乐${audioExt(detail.music.url)}`, dir, range('保存背景音乐')));
        music = true;
      } catch (err) {
        if (aborted(job, err)) throw err;
      }
    }
    return { path: dir, dir, quality: `图文 ${images.length} 张${music ? ' · 含音乐' : ''}`, photoDir: dir };
  }

  /** 失败或取消时删掉这次已经下好的文件，图文文件夹空了也一起删掉，不留半成品 */
  function cleanup(files, dirs) {
    for (const f of files.splice(0, files.length)) {
      try {
        fs.unlinkSync(f);
      } catch (e) { /* ignore */ }
    }
    for (const d of dirs.splice(0, dirs.length)) {
      try {
        if (!fs.readdirSync(d).length) fs.rmdirSync(d);
      } catch (e) { /* ignore */ }
    }
  }

  /** 下载一个作品；返回给任务与历史记录用的结果 */
  async function runItem(job, detail, prefs) {
    const p = prefs || {};
    let d = detail;
    const ctx = {
      prefs: p,
      parent: parentDir(d, p),
      base: tt.fileBase(d, p.nameStyle),
      end: p.saveText ? 98 : 100,
      files: [],
      dirs: []
    };
    const attempt = (x) => (x.type === 'photo' ? runPhoto(job, x, ctx) : runVideo(job, x, ctx));
    job.update({ text: '准备下载' });
    let out;
    try {
      try {
        out = await attempt(d);
      } catch (err) {
        if (aborted(job, err) || !deps.refresh) throw err;
        // 地址过期或 Cookie 失效时重新打开一次作品页，换新地址再试
        log(`[download] 作品 ${d.id} 首次下载失败 (${(err && err.code) || 'ERR'}: ${(err && err.message) || err})，尝试刷新作品页重试`);
        cleanup(ctx.files, ctx.dirs);
        job.update({ percent: 0, text: '下载地址失效，重新打开作品页' });
        const fresh = await deps.refresh(job, d);
        if (!fresh) throw err;
        d = fresh;
        out = await attempt(d);
      }
      job.throwIfCanceled();
    } catch (err) {
      cleanup(ctx.files, ctx.dirs);
      if (!aborted(job, err)) {
        log(`[download] 作品 ${d.id} 下载最终失败: ${(err && err.message) || err}`);
      }
      throw err;
    }
    if (p.saveText) {
      const f = out.photoDir ? path.join(out.photoDir, '文案.txt') : path.join(ctx.parent, `${ctx.base}.txt`);
      try {
        fs.writeFileSync(f, tt.textOf(d), 'utf8');
        ctx.files.push(f);
      } catch (e) { /* 文案写不进去不影响下载结果 */ }
    }
    job.update({ percent: 100, text: '完成' });
    return {
      path: out.path,
      dir: out.dir,
      files: ctx.files.slice(),
      size: ctx.files.reduce((sum, f) => sum + fileSize(f), 0),
      quality: out.quality
    };
  }

  return { runItem };
}

module.exports = {
  historyKey,
  createDownloader,
  sniffImageExt,
  fixImageExt,
  audioExt,
  looksLikeErrorBody,
  describeDownloadError,
  videoCandidates
};
