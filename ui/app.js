/* TikTok 下载 · 页面 */
(function () {
  'use strict';

  const { h, $, clear, invoke, on, toast, modal, busy, handleError, formatDuration, formatCount, formatBytes } = Kit;

  const LINK_HINT = /tiktok\.com\//i;
  const PROXY_HINT = '如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080；留空跟随系统代理';
  const NET_CODES = new Set(['TT_NETWORK', 'TT_TIMEOUT']);

  const state = {
    sources: [],
    settings: {},
    recordings: [],
    lastClip: '',
    ignoredClip: '',
    lastWebLinks: [],
    lastWebText: '',
    jobs: null,
    history: null,
    settingsCtl: null,
    showView: null
  };

  // ---------------- 小工具 ----------------

  function shortText(text, n) {
    const s = String(text || '');
    return s.length > n ? `${s.slice(0, n)}…` : s;
  }

  function pad(n) {
    return String(n).padStart(2, '0');
  }

  function timeText(seconds) {
    const n = Number(seconds) || 0;
    if (!n) return '';
    const d = new Date(n * 1000);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function itemsOf(source) {
    if (source.kind === 'video') return [source.item];
    if (source.kind === 'profile') return source.items;
    return [];
  }

  /** 交给下载的作品信息：主页里只有卡片的作品没有作者字段，用主页的 */
  function pickItem(it, source) {
    const author = it.author && it.author.handle
      ? it.author
      : (source && source.profile ? { handle: source.profile.handle, name: source.profile.name } : null);
    return { id: it.id, type: it.type, title: it.title, cover: it.cover || '', handle: author ? author.handle : '', author };
  }

  function cardOf(source) {
    for (const el of document.querySelectorAll('#results .source')) {
      if (el.dataset.key === source.key) return el;
    }
    return null;
  }

  /** 只重画一张卡片，其他结果的勾选和滚动位置不动 */
  function refreshCard(source) {
    const old = cardOf(source);
    if (old) old.replaceWith(renderSource(source));
    else renderResults();
  }

  // ---------------- 登录状态 ----------------

  async function refreshWhoami() {
    const el = $('#whoami');
    let me = null;
    try {
      me = await invoke('whoami');
    } catch (err) {
      el.className = 'kit-badge';
      el.textContent = '登录状态未知';
      el.title = err.message || '';
      return;
    }
    el.className = `kit-badge ${me.loggedIn ? 'ok' : ''}`;
    if (me.loggedIn) {
      el.textContent = me.name ? `已登录：${me.name}` : '已登录';
      el.title = '解析和下载时带上这个账号的登录信息';
    } else {
      el.textContent = '未登录（匿名）';
      el.title = me.error ? me.error : '公开作品不用登录；遇到私密作品、要登录才能看的主页时再登录';
    }
    $('#login-tip').classList.toggle('kit-hidden', !(me.source === 'plugin' && !me.loggedIn));
  }

  // ---------------- 解析 ----------------

  function setStatus(text) {
    $('#parse-status').textContent = text || '';
  }

  function setParsing(running) {
    $('#btn-stop').classList.toggle('kit-hidden', !running);
  }

  function prepare(source) {
    if (source.kind === 'video') source.item.selected = true;
    if (source.kind === 'profile') for (const it of source.items) it.selected = !it.downloaded;
    return source;
  }

  async function parse(text) {
    const input = $('#input');
    const value = String(text !== undefined ? text : input.value).trim();
    if (!value) {
      toast('请先粘贴链接', 'warn');
      input.focus();
      return;
    }
    setParsing(true);
    setStatus('解析中…（每个链接要打开一次 TikTok 网页，需要几秒）');
    let result = null;
    try {
      result = await busy($('#btn-parse'), () => invoke('parse', { text: value }));
    } finally {
      setParsing(false);
    }
    if (!result) {
      setStatus('');
      return;
    }
    const incoming = (result.sources || []).map(prepare);
    state.sources = incoming.concat(state.sources.filter((s) => !incoming.some((x) => x.key === s.key)));
    renderErrors(result.errors || []);
    renderResults();
    const n = incoming.reduce((sum, s) => sum + itemsOf(s).length, 0);
    setStatus(incoming.length ? `解析完成：${incoming.length} 个结果${n ? `，共 ${n} 个作品` : ''}` : '');
  }

  function openWeb(url, button) {
    return busy(button || null, () => invoke('web.open', { url: url || '' }));
  }

  /** 把内置浏览器提取到的链接填入输入框（自动去重，不覆盖已有未解析链接） */
  function fillExtractedLinks(links, replace) {
    const list = Array.isArray(links) ? links.filter(Boolean) : [];
    if (!list.length) return 0;
    const input = $('#input');
    const prev = replace ? [] : String(input.value || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const merged = Array.from(new Set(prev.concat(list)));
    input.value = merged.join('\n');
    return list.length;
  }

  function showWebExtractBanner(data) {
    const links = Array.isArray(data && data.links) ? data.links : [];
    state.lastWebLinks = links;
    state.lastWebText = links.join('\n');
    const banner = $('#web-extract-banner');
    if (!links.length) {
      banner.classList.add('kit-hidden');
      return;
    }
    const label = data && data.copied ? '已从 TikTok 浏览页提取并复制' : '已从 TikTok 浏览页提取';
    $('#web-extract-text').textContent = `${label} ${links.length} 条去重视频/图文链接（可直接粘贴，或点右侧「填入批量下载」）`;
    banner.classList.remove('kit-hidden');
  }

  async function extractFromWeb(button) {
    const status = await invoke('web.status');
    if (!status || !status.open) {
      await openWeb('', button);
      toast('已打开 TikTok 内置浏览页：打开搜索/主页/推荐页后，点击右下角「批量提取并复制本页视频链接」或再次点此按钮即可提取', 'ok', 4200);
      return;
    }
    const res = await busy(button || null, () => invoke('web.extract', { mode: 'copy' }));
    if (!res) return;
    if (!res.open) {
      await openWeb('', button);
      return;
    }
    if (!res.count) {
      toast('当前 TikTok 浏览页未检测到视频/图文链接，请先进入搜索页、主页或推荐页并下滑加载后再试', 'warn', 3800);
      return;
    }
    showWebExtractBanner(res);
    toast(`已提取并复制 ${res.count} 条视频链接到剪贴板`, 'ok');
  }

  /** 下载任务失败时把真实原因同步呈现在「解析下载」页（#473） */
  function renderJobFailure(job) {
    if (!job || job.state !== 'error' || !job.error) return;
    const box = $('#errors');
    const isVerifyOr403 = /403|验证|失效|拒绝/.test(String(job.error));
    const banner = h('div', { class: 'kit-banner danger job-fail-banner' },
      h('div', { class: 'kit-grow' },
        h('strong', null, `下载失败：${shortText(job.title || 'TikTok 作品', 50)}`),
        h('div', { class: 'login-hint' }, job.error)),
      h('button', { class: 'kit-btn sm', onClick: () => { if (state.showView) state.showView('jobs'); } }, '查看任务'),
      isVerifyOr403 ? h('button', { class: 'kit-btn sm primary', onClick: (e) => openWeb('', e.currentTarget) }, '打开 TikTok 网页') : null,
      h('button', { class: 'kit-btn sm ghost', onClick: () => banner.remove() }, '关闭'));
    const prev = box.querySelector('.job-fail-banner');
    if (prev) prev.remove();
    box.prepend(banner);
  }

  function renderErrors(errors) {
    const box = clear($('#errors'));
    if (!errors.length) return;
    const verify = errors.find((e) => e.code === 'TT_VERIFY');
    const needLogin = errors.some((e) => e.code === 'TT_LOGIN');
    const network = errors.some((e) => NET_CODES.has(e.code));
    box.append(h('div', { class: 'kit-banner danger' },
      h('div', { class: 'kit-grow' },
        h('strong', null, `${errors.length} 条没有解析成功`),
        h('ul', { class: 'error-list' }, errors.slice(0, 10).map((e) => h('li', null,
          e.input ? h('span', { class: 'kit-mono' }, shortText(e.input, 60)) : null,
          e.input ? '：' : '', e.message))),
        verify
          ? h('div', { class: 'login-hint' }, '点右边「打开 TikTok 网页」，在打开的窗口里完成验证、关掉窗口，再重新解析。')
          : null,
        needLogin
          ? h('div', { class: 'login-hint' }, '需要登录时：在上方登录状态里选「插件内登录」后点「登录」，或点「导入 cookies.txt」，然后重新解析。')
          : null,
        network
          ? h('div', { class: 'login-hint' }, '如果你的网络打不开 TikTok，请在「设置 → 代理」里填写代理。')
          : null),
      verify ? h('button', { class: 'kit-btn sm primary', onClick: (e) => openWeb(verify.input, e.currentTarget) }, '打开 TikTok 网页') : null,
      h('button', { class: 'kit-btn sm ghost', onClick: () => clear(box) }, '关闭')));
  }

  // ---------------- 结果 ----------------

  function renderResults() {
    const box = clear($('#results'));
    $('#parse-empty').classList.toggle('kit-hidden', state.sources.length > 0);
    for (const source of state.sources) box.append(renderSource(source));
  }

  function renderSource(source) {
    return source.kind === 'live' ? liveCard(source) : listCard(source);
  }

  function removeButton(source) {
    return h('button', {
      class: 'kit-btn sm ghost',
      title: '从结果里移除',
      onClick: () => {
        state.sources = state.sources.filter((s) => s !== source);
        renderResults();
      }
    }, '移除');
  }

  function openButton(url, text) {
    return url ? h('button', { class: 'kit-btn sm ghost', onClick: () => busy(null, () => invoke('kit:open.external', { url })) }, text || '打开原页') : null;
  }

  function statsText(s) {
    if (!s) return '';
    const parts = [];
    if (s.plays) parts.push(`播放 ${formatCount(s.plays)}`);
    if (s.likes) parts.push(`点赞 ${formatCount(s.likes)}`);
    if (s.comments) parts.push(`评论 ${formatCount(s.comments)}`);
    return parts.join(' · ');
  }

  function headMeta(source) {
    if (source.kind === 'video') {
      const it = source.item;
      const a = it.author || {};
      return {
        cover: it.cover,
        badge: it.type === 'photo' ? '图文' : '视频',
        title: it.title,
        sub: [
          a.name ? `${a.name}${a.handle ? `（@${a.handle}）` : ''}` : (a.handle ? `@${a.handle}` : ''),
          it.date,
          it.type === 'photo' ? `${it.images} 张图` : (it.duration ? formatDuration(it.duration) : ''),
          it.quality,
          statsText(it.stats),
          it.music ? `♪ ${it.music}` : ''
        ].filter(Boolean).join(' · '),
        url: it.url
      };
    }
    const p = source.profile;
    const s = p.stats || {};
    return {
      cover: p.avatar,
      round: true,
      badge: '主页',
      title: `${p.name}${p.handle && p.name !== p.handle ? `  @${p.handle}` : ''}`,
      sub: [
        s.followers ? `粉丝 ${formatCount(s.followers)}` : '',
        s.likes ? `获赞 ${formatCount(s.likes)}` : '',
        s.videos ? `作品 ${formatCount(s.videos)}` : '',
        `已读取 ${source.items.length} 个${source.hasMore ? '' : '（已全部读取）'}`,
        p.private ? '私密账号' : ''
      ].filter(Boolean).join(' · '),
      url: p.url,
      bio: p.bio
    };
  }

  function itemSub(it, source) {
    if (source.kind !== 'profile') return it.desc && it.desc !== it.title ? shortText(it.desc, 120) : '';
    return [it.date, it.plays ? `播放 ${formatCount(it.plays)}` : statsText(it.stats), it.quality].filter(Boolean).join(' · ');
  }

  function profileButtons(source) {
    if (source.kind !== 'profile') return [];
    if (source.loading) {
      return [
        h('span', { class: 'kit-muted profile-progress' }, source.progress || '加载中…'),
        h('button', { class: 'kit-btn sm', onClick: () => invoke('profile.stop').catch(() => {}) }, '停止加载')
      ];
    }
    if (!source.hasMore) return [];
    return [
      h('button', { class: 'kit-btn sm', title: '在隐藏窗口里往下滚动，再读取约 30 个', onClick: () => loadMore(source, false) }, '加载更多'),
      h('button', { class: 'kit-btn sm ghost', title: `最多读取 ${source.max} 个（在设置里改）`, onClick: () => loadMore(source, true) }, '加载全部')
    ];
  }

  function listCard(source) {
    const items = itemsOf(source);
    const checks = new Map();
    const countEl = h('span', { class: 'count' });
    const dlBtn = h('button', { class: 'kit-btn primary' }, source.kind === 'video' ? '下载 ' : '下载选中 ', countEl);
    const selectedItems = () => items.filter((it) => it.selected);
    const updateCount = () => {
      const n = selectedItems().length;
      countEl.textContent = source.kind === 'video' ? '' : `(${n})`;
      dlBtn.disabled = n === 0;
    };
    const setAll = (fn) => {
      for (const it of items) {
        it.selected = !!fn(it);
        const cb = checks.get(it);
        if (cb) cb.checked = it.selected;
      }
      updateCount();
    };
    dlBtn.addEventListener('click', () => startDownload(source, selectedItems(), dlBtn, false));

    const rows = items.map((it, i) => {
      const cb = h('input', { type: 'checkbox', 'aria-label': '选择' });
      cb.checked = !!it.selected;
      cb.addEventListener('change', () => {
        it.selected = cb.checked;
        updateCount();
      });
      checks.set(it, cb);
      const sub = itemSub(it, source);
      const badges = [];
      if (it.type === 'photo') badges.push(h('span', { class: 'kit-badge' }, it.images ? `图文 ${it.images} 张` : '图文'));
      if (it.pinned) badges.push(h('span', { class: 'kit-badge warn' }, '置顶'));
      if (it.downloaded) badges.push(h('span', { class: 'kit-badge ok' }, '已下载'));
      const thumb = it.cover
        ? h('img', { class: 'thumb', src: it.cover, referrerpolicy: 'no-referrer', loading: 'lazy', alt: '' })
        : h('div', { class: 'thumb placeholder' });
      const tr = h('tr', null,
        h('td', { class: 'col-check' }, cb),
        h('td', { class: 'col-index kit-muted' }, source.kind === 'profile' ? String(i + 1) : ''),
        h('td', { class: 'col-thumb' }, thumb),
        h('td', { class: 'col-title' },
          h('div', { class: 'kit-ellipsis item-title', title: it.desc || it.title }, it.title),
          sub ? h('div', { class: 'kit-muted item-sub kit-ellipsis' }, sub) : null),
        h('td', { class: 'col-badges' }, badges),
        h('td', { class: 'num kit-muted col-duration' }, it.duration ? formatDuration(it.duration) : ''));
      tr.addEventListener('click', (e) => {
        if (e.target === cb) return;
        cb.checked = !cb.checked;
        it.selected = cb.checked;
        updateCount();
      });
      return tr;
    });

    const many = items.length > 1;
    const toolbar = h('div', { class: 'kit-row source-tools' },
      many ? h('button', { class: 'kit-btn sm ghost', onClick: () => setAll(() => true) }, '全选') : null,
      many ? h('button', { class: 'kit-btn sm ghost', onClick: () => setAll(() => false) }, '全不选') : null,
      many ? h('button', { class: 'kit-btn sm ghost', onClick: () => setAll((it) => !it.selected) }, '反选') : null,
      many && items.some((it) => it.downloaded)
        ? h('button', { class: 'kit-btn sm ghost', onClick: () => setAll((it) => !it.downloaded) }, '只选未下载')
        : null,
      profileButtons(source),
      h('span', { class: 'kit-spacer' }),
      dlBtn);

    const m = headMeta(source);
    const cover = m.cover
      ? h('img', { class: `source-cover${m.round ? ' round' : ''}`, src: m.cover, referrerpolicy: 'no-referrer', alt: '' })
      : h('div', { class: `source-cover placeholder${m.round ? ' round' : ''}` }, '♪');
    const hints = (source.hints || []).filter(Boolean);
    const card = h('div', { class: 'kit-card source', dataset: { key: source.key } },
      h('div', { class: 'kit-card-header source-head' },
        cover,
        h('div', { class: 'kit-grow source-meta' },
          h('div', { class: 'source-title', title: m.title },
            h('span', { class: 'kit-badge brand' }, m.badge), ' ', m.title),
          h('div', { class: 'kit-muted source-sub', title: m.sub }, m.sub),
          m.bio ? h('div', { class: 'kit-muted source-sub', title: m.bio }, m.bio) : null),
        h('div', { class: 'kit-row nowrap' }, openButton(m.url), removeButton(source))),
      hints.length
        ? h('div', { class: 'kit-banner warn source-note' },
          h('span', { class: 'kit-grow' }, hints.join('；')),
          source.verify ? h('button', { class: 'kit-btn sm', onClick: (e) => openWeb(m.url, e.currentTarget) }, '打开 TikTok 网页') : null)
        : null,
      h('div', { class: 'kit-card-body source-body' }, toolbar),
      items.length
        ? h('div', { class: 'kit-card-body flush items-wrap' }, h('table', { class: 'kit-table items' }, h('tbody', null, rows)))
        : h('div', { class: 'kit-card-body kit-muted' }, '还没有读到作品'));
    updateCount();
    return card;
  }

  async function loadMore(source, all) {
    if (source.loading) return;
    source.loading = true;
    source.progress = '';
    refreshCard(source);
    let r = null;
    try {
      r = await invoke('profile.more', { handle: source.profile.handle, have: source.items.length, all: !!all });
    } catch (err) {
      handleError(err);
    } finally {
      source.loading = false;
    }
    if (r) {
      const prev = new Map(source.items.map((it) => [it.id, it]));
      for (const it of r.items) {
        const old = prev.get(it.id);
        it.selected = old ? !!old.selected : !it.downloaded;
      }
      const added = r.items.length - prev.size;
      Object.assign(source, { profile: r.profile, items: r.items, hasMore: r.hasMore, max: r.max, hints: r.hints, verify: r.verify });
      if (r.stopped) toast(`已停止，共读到 ${r.items.length} 个作品`, 'ok');
      else toast(added > 0 ? `又读到 ${added} 个作品` : '没有读到更多作品', added > 0 ? 'ok' : 'warn');
    }
    refreshCard(source);
  }

  function showProfileProgress(p) {
    if (!p || !p.handle) return;
    const key = `profile:${String(p.handle).toLowerCase()}`;
    const source = state.sources.find((s) => s.key === key);
    if (!source || !source.loading) return;
    source.progress = `已读取 ${p.loaded} 个…`;
    const el = cardOf(source);
    const span = el && el.querySelector('.profile-progress');
    if (span) span.textContent = source.progress;
  }

  async function startDownload(source, items, button, force) {
    if (!items.length) {
      toast('请先勾选要下载的作品', 'warn');
      return;
    }
    const r = await busy(button, () => invoke('download', { items: items.map((it) => pickItem(it, source)), force: !!force }));
    if (!r) return;
    if (r.started) toast(`已加入 ${r.started} 个下载任务`, 'ok');
    if (r.skipped && r.skipped.length) {
      const again = await modal({
        title: `${r.skipped.length} 个已经下载过`,
        body: h('div', null,
          h('p', { style: { marginTop: 0 } }, '这些作品之前已经下载过，文件也还在，所以跳过了：'),
          h('ul', { class: 'skip-list' }, r.skipped.slice(0, 8).map((s) => h('li', { class: 'kit-ellipsis', title: s.path }, s.title))),
          r.skipped.length > 8 ? h('div', { class: 'kit-muted' }, `……另有 ${r.skipped.length - 8} 个`) : null),
        actions: [
          { text: '知道了', value: false },
          { text: '仍然重新下载', kind: 'primary', value: true }
        ]
      });
      if (again) {
        const r2 = await busy(null, () => invoke('download', { items: r.skipped.map((s) => s.item), force: true }));
        if (r2 && r2.started) toast(`已加入 ${r2.started} 个下载任务`, 'ok');
      }
    }
  }

  let marksTimer = null;
  function refreshMarksSoon() {
    clearTimeout(marksTimer);
    marksTimer = setTimeout(() => refreshMarks().catch(() => {}), 400);
  }

  async function refreshMarks() {
    const all = [];
    for (const s of state.sources) for (const it of itemsOf(s)) all.push(it);
    if (!all.length) return;
    const ids = new Set(await invoke('downloaded', { ids: all.map((it) => it.id) }));
    const changed = new Set();
    for (const s of state.sources) {
      for (const it of itemsOf(s)) {
        const next = ids.has(it.id);
        if (!!it.downloaded !== next) {
          it.downloaded = next;
          changed.add(s);
        }
      }
    }
    for (const s of changed) refreshCard(s);
  }

  // ---------------- 直播 ----------------

  function recordingOf(handle) {
    const key = String(handle || '').toLowerCase();
    return state.recordings.find((r) => String(r.handle || '').toLowerCase() === key) || null;
  }

  function liveCard(source) {
    const room = source.room;
    const rec = recordingOf(room.handle);
    const status = room.living
      ? h('span', { class: 'kit-badge danger' }, '直播中')
      : h('span', { class: 'kit-badge' }, room.statusText || '未开播');
    const sub = [
      `@${room.handle}`,
      room.living && room.startTime ? `开播于 ${timeText(room.startTime)}` : '',
      room.qualities && room.qualities.length ? `可录：${room.qualities.map((q) => q.label).join(' / ')}` : ''
    ].filter(Boolean).join(' · ');
    const actions = [];
    if (rec) {
      actions.push(h('button', { class: 'kit-btn sm danger', onClick: (e) => busy(e.currentTarget, () => invoke('live.stop', { handle: room.handle })) }, '停止录制'));
    } else if (room.living) {
      actions.push(h('button', { class: 'kit-btn sm primary', onClick: (e) => startRecord(source, e.currentTarget) }, '开始录制'));
    }
    actions.push(h('button', { class: 'kit-btn sm ghost', onClick: (e) => refreshLive(source, e.currentTarget) }, '刷新状态'));
    actions.push(openButton(room.url, '打开直播间'));
    actions.push(removeButton(source));
    const cover = room.avatar
      ? h('img', { class: 'source-cover round', src: room.avatar, referrerpolicy: 'no-referrer', alt: '' })
      : h('div', { class: 'source-cover placeholder round' }, '●');
    let recText = '';
    if (rec) {
      const done = `已录 ${formatDuration(rec.seconds || 0)} · ${formatBytes(rec.bytes || 0)}`;
      if (rec.state === 'reconnecting') recText = `直播流中断，正在重连… · ${done}`;
      else if (rec.state === 'finishing') recText = `正在整理录制文件… · ${done}`;
      else if (rec.state === 'starting') recText = '正在连接直播流…';
      else recText = `录制中${rec.label ? ` · ${rec.label}` : ''} · ${done}`;
    }
    return h('div', { class: 'kit-card source', dataset: { key: source.key } },
      h('div', { class: 'kit-card-header source-head' },
        cover,
        h('div', { class: 'kit-grow source-meta' },
          h('div', { class: 'source-title', title: room.title || room.name },
            h('span', { class: 'kit-badge brand' }, '直播间'), ' ', room.name || room.handle, ' ', status),
          room.title ? h('div', { class: 'source-sub', title: room.title }, room.title) : null,
          h('div', { class: 'kit-muted source-sub' }, sub)),
        h('div', { class: 'kit-row nowrap' }, actions)),
      rec ? h('div', { class: 'kit-banner info source-note live-note' }, h('span', { class: 'kit-grow' }, recText)) : null,
      !rec && !room.living
        ? h('div', { class: 'kit-card-body kit-muted small' }, '主播开播后点「刷新状态」，再点「开始录制」。')
        : null);
  }

  async function startRecord(source, button) {
    const r = await busy(button, () => invoke('live.start', { handle: source.room.handle }));
    if (!r) return;
    if (r.room) source.room = r.room;
    if (r.recording && !recordingOf(r.recording.handle)) state.recordings.push(r.recording);
    toast('已开始录制，可以在「任务」页看进度', 'ok');
    refreshCard(source);
  }

  async function refreshLive(source, button) {
    const r = await busy(button, () => invoke('live.info', { handle: source.room.handle }));
    if (!r) return;
    source.room = r.room;
    refreshCard(source);
  }

  function refreshLiveCards() {
    for (const s of state.sources) if (s.kind === 'live') refreshCard(s);
  }

  async function refreshLeftovers() {
    let list = [];
    try {
      list = await invoke('live.leftovers');
    } catch (e) {
      list = [];
    }
    $('#leftovers-card').classList.toggle('kit-hidden', !list.length);
    const box = clear($('#leftovers'));
    if (!list.length) return;
    box.append(h('table', { class: 'kit-table leftovers' }, h('tbody', null, list.map((g) => h('tr', null,
      h('td', { class: 'kit-ellipsis', title: g.dir }, g.stem),
      h('td', { class: 'num kit-muted col-size' }, `${g.parts} 段 · ${formatBytes(g.size)}`),
      h('td', { class: 'col-act' }, h('button', {
        class: 'kit-btn sm',
        onClick: (e) => busy(e.currentTarget, async () => {
          await invoke('live.recover', { dir: g.dir, stem: g.stem });
          toast('已开始合并', 'ok');
          refreshLeftovers();
        })
      }, '合并成 mp4')))))));
  }

  // ---------------- 剪贴板 ----------------

  async function checkClipboard() {
    if (!state.settings.watchClipboard) return;
    let text = '';
    try {
      text = String(await invoke('kit:clipboard.read') || '').trim();
    } catch (e) {
      return;
    }
    if (!text || text.length > 5000 || !LINK_HINT.test(text)) return;
    if (text === state.lastClip || text === state.ignoredClip) return;
    if ($('#input').value.includes(text)) return;
    state.lastClip = text;
    $('#clip-text').textContent = `剪贴板里有 TikTok 链接：${shortText(text, 80)}`;
    $('#clip-banner').classList.remove('kit-hidden');
  }

  // ---------------- 设置页 ----------------

  let validateTimer = null;
  function validateSoon() {
    clearTimeout(validateTimer);
    validateTimer = setTimeout(() => validate().catch(() => {}), 250);
  }

  async function validate() {
    const r = await invoke('validate', { proxy: $('#opt-proxy').value });
    const hint = $('#proxy-hint');
    hint.classList.toggle('bad', !r.ok);
    hint.textContent = r.ok ? PROXY_HINT : r.message;
  }

  // ---------------- 启动 ----------------

  async function main() {
    await Kit.init();
    state.showView = Kit.tabs(document, (view) => {
      if (view === 'history' && state.history) state.history.refresh().catch(() => {});
      if (view === 'settings') validateSoon();
      if (view === 'jobs') refreshLeftovers();
    });

    state.settingsCtl = await Kit.bindSettings(document);
    state.settings = state.settingsCtl.get();
    on('settings', (s) => {
      const prev = state.settings;
      state.settings = s;
      if (prev.accountSource !== s.accountSource) refreshWhoami();
    });
    on('accounts', () => refreshWhoami());
    on('parse-progress', (p) => {
      if (p && p.total > 1) setStatus(`解析中… 第 ${p.index} / ${p.total} 个`);
    });
    on('profile-progress', (p) => showProfileProgress(p));
    on('job', (job) => {
      if (job && job.state === 'done') refreshMarksSoon();
      if (job && job.state === 'error') renderJobFailure(job);
      const liveKey = job && job.meta && String(job.meta.key || '').startsWith('tiktok-live:');
      if (liveKey && ['done', 'error', 'canceled'].includes(job.state)) refreshLeftovers();
    });
    on('live', (p) => {
      state.recordings = (p && p.recordings) || [];
      refreshLiveCards();
    });
    on('web-links-extracted', (data) => {
      if (!data || !data.count) return;
      showWebExtractBanner(data);
      if (data.mode === 'fill') {
        fillExtractedLinks(data.links, false);
        if (state.showView) state.showView('parse');
        toast(`已复制并填入 ${data.count} 条视频链接到批量框，点击「解析」即可下载`, 'ok', 3600);
      }
    });
    on('web-closed', () => toast('TikTok 网页已关闭，可以重新解析了', 'ok'));

    await Kit.mountAccountPicker($('#account'));
    state.jobs = await Kit.mountJobs($('#jobs'), {
      emptyText: '在「解析下载」页勾选作品并点「下载」，或在直播间点「开始录制」后，进度会显示在这里。',
      onChange: (c) => {
        const el = $('#job-count');
        el.textContent = c.active ? String(c.active) : '';
        el.classList.toggle('kit-hidden', !c.active);
      }
    });
    state.history = await Kit.mountHistory($('#history'), { emptyText: '下载完成的作品会记在这里，也用来判断是否重复下载。' });
    await Kit.mountTools($('#tools'));
    try {
      state.recordings = await invoke('live.list');
    } catch (e) {
      state.recordings = [];
    }

    $('#btn-parse').addEventListener('click', () => parse());
    $('#input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) parse();
    });
    $('#btn-paste').addEventListener('click', () => busy($('#btn-paste'), async () => {
      const text = String(await invoke('kit:clipboard.read') || '').trim();
      if (!text) {
        toast('剪贴板是空的', 'warn');
        return;
      }
      $('#input').value = text;
      await parse(text);
    }));
    $('#btn-stop').addEventListener('click', () => invoke('parse.stop').catch(() => {}));
    $('#btn-clear').addEventListener('click', () => {
      state.sources = [];
      renderErrors([]);
      renderResults();
      setStatus('');
    });
    $('#btn-web').addEventListener('click', (e) => openWeb('', e.currentTarget));
    $('#btn-web-extract').addEventListener('click', (e) => extractFromWeb(e.currentTarget));
    $('#web-extract-fill').addEventListener('click', () => {
      const n = fillExtractedLinks(state.lastWebLinks, false);
      if (n) toast(`已将 ${n} 条链接填入批量解析框`, 'ok');
    });
    $('#web-extract-parse').addEventListener('click', () => {
      const n = fillExtractedLinks(state.lastWebLinks, true);
      $('#web-extract-banner').classList.add('kit-hidden');
      if (n) parse();
    });
    $('#web-extract-copy').addEventListener('click', async () => {
      if (!state.lastWebText) return;
      try {
        await invoke('kit:clipboard.write', { text: state.lastWebText });
        toast(`已重新复制 ${state.lastWebLinks.length} 条链接`, 'ok');
      } catch (err) {
        handleError(err);
      }
    });
    $('#web-extract-close').addEventListener('click', () => $('#web-extract-banner').classList.add('kit-hidden'));
    $('#btn-clear-jobs').addEventListener('click', () => busy(null, () => state.jobs.clearFinished()));
    $('#btn-reset-dir').addEventListener('click', () => busy(null, () => state.settingsCtl.save({ downloadDir: '' })));
    $('#clip-parse').addEventListener('click', () => {
      $('#clip-banner').classList.add('kit-hidden');
      $('#input').value = state.lastClip;
      parse(state.lastClip);
    });
    $('#clip-ignore').addEventListener('click', () => {
      state.ignoredClip = state.lastClip;
      $('#clip-banner').classList.add('kit-hidden');
    });
    $('#opt-proxy').addEventListener('input', validateSoon);
    window.addEventListener('focus', () => checkClipboard());

    renderResults();
    await refreshWhoami();
    refreshLeftovers();
    checkClipboard();
    window.__ttReady = true;
  }

  main().catch((err) => {
    handleError(err);
    window.__ttReady = true;
  });
})();
