/**
 * TikTok 直播录制。
 *
 * 直播间信息走 TikTok 网页自己用的公开接口（不需要签名）；ffmpeg 把直播流原样写成一段段 .ts
 * （进程被杀或断电最多丢最后几秒），断流后重新取地址续录，连续两次确认下播才结束；
 * 停止后合并成 mp4（或按分段各存一个 mp4）。上次异常退出留下的片段可以事后合并。
 * 录制部分沿用本项目快手插件的做法；取流思路参考「TikTok 下载器」（111330.com，MIT）的 live.js。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const tt = require('./tiktok');

const LIVE_DIR = '直播录制';
const PART_RE = /^(.+)\.part(\d{3,})\.ts$/;
const MIN_PART_BYTES = 1024;
const DEFAULT_SEGMENT_SECONDS = 300;
const OFFLINE_CONFIRM = 2;
const MAX_RECORDINGS = 20;
const QUICK_FAIL_MS = 10000;

function pad(n, width) {
  return String(n).padStart(width || 2, '0');
}

function stamp(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

function sizeOf(file) {
  try {
    return fs.statSync(file).size;
  } catch (e) {
    return 0;
  }
}

function listParts(dir, stem) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    return [];
  }
  const out = [];
  for (const name of names) {
    const m = name.match(PART_RE);
    if (!m || m[1] !== stem) continue;
    const file = path.join(dir, name);
    out.push({ file, n: Number(m[2]), size: sizeOf(file) });
  }
  return out.sort((a, b) => a.n - b.n);
}

function nextPartNumber(dir, stem) {
  const parts = listParts(dir, stem);
  return parts.length ? parts[parts.length - 1].n + 1 : 0;
}

function concatList(files) {
  const quote = (name) => `'${name.replace(/'/g, "'\\''")}'`;
  return `ffconcat version 1.0\n${files.map((f) => `file ${quote(path.basename(f))}`).join('\n')}\n`;
}

function sleepQuiet(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    if (signal) signal.addEventListener('abort', done, { once: true });
  });
}

/** opts: { ua, proxy }。直播流只要 Referer，不把 Cookie 放到命令行上 */
function recordArgs(url, pattern, startNumber, segmentSeconds, opts) {
  const o = opts || {};
  const args = ['-rw_timeout', '15000000'];
  if (o.proxy) args.push('-http_proxy', o.proxy);
  return args.concat([
    '-headers', `Referer: ${tt.REFERER}\r\nUser-Agent: ${o.ua || ''}\r\n`,
    '-i', url,
    '-map', '0:v?', '-map', '0:a?',
    '-c', 'copy',
    '-f', 'segment',
    '-segment_time', String(segmentSeconds),
    '-segment_format', 'mpegts',
    '-segment_start_number', String(startNumber),
    '-reset_timestamps', '1',
    pattern
  ]);
}

/**
 * @param {object} deps
 *   app, util
 *   room: async (handle, { signal }) => 直播间信息（tt.normalizeRoom 的结果）
 *   prefs: () => 当前设置（liveQuality / liveSplitMinutes / liveKeepParts）
 *   proxy: async (url) => ffmpeg 用的 http 代理地址，'' 表示直连
 *   rewrite(url): 测试时把直播流地址指到本机
 *   emit(type, data)
 *   timing: 测试用 { reconnectDelay, maxReconnects, tick, stableMs }
 */
function createRecorder(deps) {
  const { app, util } = deps;
  const emit = deps.emit || (() => {});
  const rewrite = deps.rewrite || ((u) => u);
  const timing = Object.assign({ reconnectDelay: 5000, maxReconnects: 30, tick: 2000, stableMs: 60000 }, deps.timing || {});
  const sessions = new Map();
  const recovering = new Set();
  const keyOf = (handle) => String(handle || '').toLowerCase();

  function snapshot(s) {
    return {
      handle: s.handle,
      name: s.name,
      title: s.title,
      avatar: s.avatar,
      url: s.url,
      startedAt: s.startedAt,
      jobId: s.jobId,
      state: s.state,
      label: s.label,
      seconds: Math.round(s.seconds),
      bytes: s.bytes,
      dir: s.dir
    };
  }

  function list() {
    return Array.from(sessions.values()).map(snapshot);
  }

  function changed() {
    emit('live', { recordings: list() });
  }

  function isRecording(handle) {
    return sessions.has(keyOf(handle));
  }

  function report(job, s) {
    s.bytes = listParts(s.dir, s.stem).reduce((sum, p) => sum + p.size, 0);
    const recorded = `已录 ${util.formatDuration(s.seconds)} · ${util.formatBytes(s.bytes)}`;
    let text = `录制中${s.label ? ` · ${s.label}` : ''} · ${recorded}`;
    if (s.state === 'reconnecting') text = `直播流中断，正在重连… · ${recorded}`;
    else if (s.state === 'finishing') text = `正在整理录制文件… · ${recorded}`;
    else if (s.state === 'starting') text = '正在连接直播流…';
    job.update({ text, received: s.bytes });
    changed();
  }

  /** 把片段整理成最终文件；成功后删除（或改名保留）片段 */
  async function finalizeParts(dir, stem, parts, opts) {
    const o = opts || {};
    const usable = [];
    for (const p of parts) {
      if (p.size >= MIN_PART_BYTES) usable.push(p);
      else try { fs.unlinkSync(p.file); } catch (e) { /* ignore */ }
    }
    if (!usable.length) throw util.userError('没有录到可用的内容');
    const outputs = [];
    const copyArgs = ['-map', '0:v?', '-map', '0:a?', '-c', 'copy', '-movflags', '+faststart'];
    if (o.split || usable.length === 1) {
      for (let i = 0; i < usable.length; i++) {
        const name = usable.length === 1 ? `${stem}.mp4` : `${stem}_${pad(i + 1, 3)}.mp4`;
        const out = util.uniquePath(dir, name);
        await app.media.ffmpeg(['-i', path.basename(usable[i].file)].concat(copyArgs, path.basename(out)), { cwd: dir, signal: o.signal });
        outputs.push(out);
      }
    } else {
      const listFile = path.join(dir, `${stem}.concat.txt`);
      fs.writeFileSync(listFile, concatList(usable.map((p) => p.file)), 'utf8');
      const out = util.uniquePath(dir, `${stem}.mp4`);
      try {
        await app.media.ffmpeg(['-f', 'concat', '-safe', '0', '-i', path.basename(listFile)].concat(copyArgs, path.basename(out)), { cwd: dir, signal: o.signal });
      } finally {
        try { fs.unlinkSync(listFile); } catch (e) { /* ignore */ }
      }
      outputs.push(out);
    }
    if (outputs.some((f) => sizeOf(f) === 0)) throw util.userError('合并后的文件是空的，片段已保留，可以稍后在「任务」页里重新合并');
    usable.forEach((p, i) => {
      try {
        if (o.keepParts) fs.renameSync(p.file, util.uniquePath(dir, `${stem}_片段${pad(i + 1, 3)}.ts`));
        else fs.unlinkSync(p.file);
      } catch (e) { /* ignore */ }
    });
    return outputs;
  }

  async function record(job, s) {
    const prefs = deps.prefs();
    const split = Math.max(0, Math.min(720, Math.round(Number(prefs.liveSplitMinutes) || 0)));
    const segmentSeconds = split > 0 ? split * 60 : DEFAULT_SEGMENT_SECONDS;
    const ua = app.UA.desktop;
    const pattern = `${s.stem}.part%03d.ts`;
    let room = s.room;
    let reconnects = 0;
    let offline = 0;
    let lastError = '';
    let useBackup = false;
    const onJobAbort = () => stop(s.handle);
    job.signal.addEventListener('abort', onJobAbort, { once: true });
    report(job, s);
    const tick = setInterval(() => report(job, s), timing.tick);
    try {
      while (!s.stopping) {
        const stream = room && room.living ? tt.pickLiveStream(room.streams, prefs.liveQuality) : null;
        if (stream) {
          const url = useBackup && stream.backup ? stream.backup : stream.url;
          s.state = 'recording';
          s.label = stream.label || '';
          const base = s.seconds;
          const startedRun = Date.now();
          s.run = new AbortController();
          try {
            const proxy = deps.proxy ? await deps.proxy(url) : '';
            await app.media.ffmpeg(recordArgs(rewrite(url), pattern, nextPartNumber(s.dir, s.stem), segmentSeconds, { ua, proxy }), {
              cwd: s.dir,
              signal: s.run.signal,
              onProgress: (p) => {
                if (p && p.seconds) s.seconds = base + p.seconds;
              }
            });
            lastError = '';
          } catch (err) {
            if (err && (err.code === 'TOOL_MISSING' || err.code === 'TT_PROXY')) throw err;
            lastError = (err && err.message) || '';
          } finally {
            s.run = null;
          }
          if (s.stopping || !app.active) break;
          const ran = Date.now() - startedRun;
          if (ran > timing.stableMs) reconnects = 0;
          // 主线路一连就断时换备用线路（同画质的另一种格式）试试
          if (ran < QUICK_FAIL_MS && stream.backup) useBackup = !useBackup;
        }
        reconnects += 1;
        if (reconnects > timing.maxReconnects) break;
        s.state = 'reconnecting';
        report(job, s);
        await sleepQuiet(timing.reconnectDelay, s.controller.signal);
        if (s.stopping) break;
        try {
          room = await deps.room(s.handle, { signal: s.controller.signal });
          if (room.living) offline = 0;
          else if (++offline >= OFFLINE_CONFIRM) break;
        } catch (err) {
          if (s.stopping) break;
          lastError = (err && err.message) || '';
          if (err && err.code === 'TT_NOT_FOUND') break;
        }
      }
    } finally {
      clearInterval(tick);
      job.signal.removeEventListener('abort', onJobAbort);
    }
    if (!app.active) return { dir: s.dir };
    s.state = 'finishing';
    report(job, s);
    const parts = listParts(s.dir, s.stem);
    if (!parts.length) {
      throw util.userError(lastError ? `没有录到内容：${lastError}` : '没有录到内容（直播可能刚好结束了）');
    }
    const files = await finalizeParts(s.dir, s.stem, parts, { split: split > 0, keepParts: !!prefs.liveKeepParts, signal: s.dispose.signal });
    return {
      path: files[0],
      files,
      dir: s.dir,
      size: files.reduce((sum, f) => sum + sizeOf(f), 0),
      duration: Math.round(s.seconds)
    };
  }

  /** 开始录制一个正在直播的直播间；已在录制则返回现有的 */
  async function start(room) {
    const handle = String((room && room.handle) || '');
    if (!tt.validHandle(handle)) throw util.userError('主播的用户名无效');
    const key = keyOf(handle);
    const existing = sessions.get(key);
    if (existing) return snapshot(existing);
    if (!room.living) throw util.userError(`${room.name || handle} 当前没有在直播`);
    if (!tt.pickLiveStream(room.streams, deps.prefs().liveQuality)) {
      throw util.userError('直播间没有提供可以录制的播放地址，请稍后再试或登录 TikTok 账号');
    }
    if (sessions.size >= MAX_RECORDINGS) throw util.userError(`同时录制的直播间已达上限（${MAX_RECORDINGS} 个）`);
    await app.requireTools(['ffmpeg']);
    const name = room.name || handle;
    const folder = util.sanitizeFilename(name, handle, 60).replace(/%/g, '％');
    const startedAt = Date.now();
    const s = {
      handle,
      name,
      title: room.title || '',
      avatar: room.avatar || '',
      url: room.url,
      room,
      startedAt,
      dir: app.subDir(LIVE_DIR, folder),
      stem: `${folder}_${stamp(startedAt)}`,
      state: 'starting',
      label: '',
      seconds: 0,
      bytes: 0,
      jobId: '',
      stopping: false,
      run: null,
      controller: new AbortController(),
      dispose: new AbortController()
    };
    sessions.set(key, s);
    const job = app.jobs.start({
      title: `直播录制 · ${name}${s.title ? ` · ${s.title}` : ''}`,
      kind: 'live',
      source: room.url,
      cover: room.avatar || room.cover || '',
      meta: { key: `tiktok-live:${key}:${startedAt}`, url: room.url, handle },
      stop: { name: 'live.stop', payload: { handle }, text: '停止录制' }
    }, (j) => record(j, s).finally(() => {
      sessions.delete(key);
      changed();
    }));
    s.jobId = job.id;
    changed();
    return snapshot(s);
  }

  function stop(handle) {
    const s = sessions.get(keyOf(handle));
    if (!s) return false;
    if (!s.stopping) {
      s.stopping = true;
      s.controller.abort();
      if (s.run) s.run.abort();
      changed();
    }
    return true;
  }

  /** 上次异常退出留下、还没合并的片段：[{ dir, stem, parts, size }] */
  function leftovers() {
    const root = path.join(app.downloadDir(), LIVE_DIR);
    const active = new Set(Array.from(sessions.values()).map((s) => path.join(s.dir, s.stem)));
    const groups = new Map();
    let subdirs = [];
    try {
      subdirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).slice(0, 500);
    } catch (e) {
      return [];
    }
    for (const d of subdirs) {
      const dir = path.join(root, d.name);
      let names = [];
      try {
        names = fs.readdirSync(dir);
      } catch (e) {
        continue;
      }
      for (const name of names) {
        const m = name.match(PART_RE);
        if (!m) continue;
        const key = path.join(dir, m[1]);
        if (active.has(key) || recovering.has(key)) continue;
        const g = groups.get(key) || { dir, stem: m[1], parts: 0, size: 0 };
        g.parts += 1;
        g.size += sizeOf(path.join(dir, name));
        groups.set(key, g);
      }
    }
    return Array.from(groups.values()).sort((a, b) => a.stem.localeCompare(b.stem));
  }

  /** 合并一组遗留片段（只接受 leftovers() 里列出的） */
  async function recover(dir, stem) {
    const group = leftovers().find((g) => g.dir === String(dir || '') && g.stem === String(stem || ''));
    if (!group) throw util.userError('没有找到这组录制片段，可能已经合并或删除');
    await app.requireTools(['ffmpeg']);
    const prefs = deps.prefs();
    const key = path.join(group.dir, group.stem);
    // 合并期间这组片段不再列为遗留，免得重复点「合并」同时处理同一批文件
    recovering.add(key);
    try {
      return app.jobs.start({
        title: `合并录制片段 · ${group.stem}`,
        kind: 'video',
        meta: { key: `tiktok-live:recover:${group.stem}` }
      }, async (job) => {
        try {
          job.update({ text: `正在合并 ${group.parts} 个片段…` });
          const files = await finalizeParts(group.dir, group.stem, listParts(group.dir, group.stem), {
            split: false,
            keepParts: !!prefs.liveKeepParts,
            signal: job.signal
          });
          return { path: files[0], files, dir: group.dir, size: files.reduce((sum, f) => sum + sizeOf(f), 0) };
        } finally {
          recovering.delete(key);
        }
      });
    } catch (err) {
      recovering.delete(key);
      throw err;
    }
  }

  function dispose() {
    for (const s of sessions.values()) {
      s.stopping = true;
      s.controller.abort();
      s.dispose.abort();
      if (s.run) s.run.abort();
    }
  }

  return { start, stop, list, isRecording, leftovers, recover, dispose, finalizeParts };
}

module.exports = { LIVE_DIR, PART_RE, MAX_RECORDINGS, createRecorder, recordArgs, listParts, nextPartNumber, concatList, stamp };
