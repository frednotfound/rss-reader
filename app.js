import * as db from './db.js';
import { FIREBASE_CONFIG } from './config.js';
import { hashId, proxyFetch, decodeBody, parseFeed, discover, parseOPML, buildOPML } from './feeds.js';
import { sanitize, extract, toMarkdown, mdFileName } from './reader.js';

const sync = await import(FIREBASE_CONFIG.apiKey ? './sync-firebase.js' : './sync-local.js');

const $ = s => document.querySelector(s);
const DAY = 864e5;
const UNREAD_WINDOW = 30 * DAY; // 更舊的文章預設已讀，所以 60 天前的已讀紀錄可以安全清除
const KEEP_AGE = 120 * DAY;
const PER_FEED = 300;
const PAGE = 60;

const prefs = (() => {
  const d = { theme: 'light', font: 'serif', size: 18, lh: 1.8, thumbs: false, side: true, collapsed: [] };
  try { return { ...d, ...JSON.parse(localStorage.getItem('rss-prefs')) }; } catch { return d; }
})();
const savePrefs = () => localStorage.setItem('rss-prefs', JSON.stringify(prefs));

const S = {
  feeds: new Map(), articles: new Map(), stubs: new Map(), buckets: new Map(), rules: [],
  view: { type: 'unread' }, list: [], rendered: 0, current: null, full: false, query: '',
  refreshing: false, lastRefresh: 0, feedErrors: new Map(), pendingFull: new Map(), renderToken: 0,
};

const list = $('#list'), reader = $('#reader');
const mq = matchMedia('(max-width: 759px)');
const isMobile = () => mq.matches;
const midMq = matchMedia('(min-width: 760px) and (max-width: 1023px)'); // 平板直向：側欄改成抽屜
const httpUrl = u => (/^https?:\/\//i.test(u || '') ? u : '');
const getArticle = id => S.articles.get(id) || S.stubs.get(id);
const current = () => S.current && getArticle(S.current);

/* ---------- 過濾規則 ---------- */
let compiled = [];
const ruleCache = new Map();
function compileRules() {
  compiled = S.rules.map(r => {
    if (r.regex) {
      try { const re = new RegExp(r.pattern, 'i'); return { ...r, test: s => re.test(s) }; } catch { return { ...r, test: () => false }; }
    }
    const words = r.pattern.split(/[,，]/).map(w => w.trim().toLowerCase()).filter(Boolean);
    return { ...r, test: s => { const l = s.toLowerCase(); return words.some(w => l.includes(w)); } };
  });
  ruleCache.clear();
}
function ruleOf(a) {
  if (ruleCache.has(a.id)) return ruleCache.get(a.id);
  const folder = S.feeds.get(a.feedId)?.folder;
  const text = `${a.title}\n${a.summary}`;
  const hit = compiled.find(r => (r.scope === 'all' || r.scope === `feed:${a.feedId}` || (folder && r.scope === `folder:${folder}`)) && r.test(text));
  ruleCache.set(a.id, hit?.action || null);
  return hit?.action || null;
}

/* ---------- 已讀／星號（明確狀態優先於規則與預設） ---------- */
const st = id => S.buckets.get(id.slice(0, 2))?.[id];
function isRead(a) {
  const r = st(a.id)?.r;
  if (r != null) return !!r;
  return ruleOf(a) === 'mute' || a.published < Date.now() - UNREAD_WINDOW;
}
function isStarred(a) {
  const s = st(a.id)?.s;
  return s != null ? !!s : ruleOf(a) === 'star';
}
const isHidden = a => ruleOf(a) === 'mute' && st(a.id)?.r !== 0;

const setRead = (a, v) => sync.setStates([[a.id, { r: v ? 1 : 0, t: Date.now() }]]);
function setStar(a, v) {
  // 星號附帶標題與網址：文章從本機清除或在另一台裝置也能出現在「星號收藏」
  const meta = v ? { ti: a.title, u: a.link, f: a.feedId, p: a.published } : {};
  sync.setStates([[a.id, { s: v ? 1 : 0, t: Date.now(), ...meta }]]);
}

/* ---------- 列表 ---------- */
const startOfToday = () => new Date().setHours(0, 0, 0, 0);

function collectStubs() {
  S.stubs.clear();
  for (const bucket of S.buckets.values()) {
    for (const [id, v] of Object.entries(bucket)) {
      if (v.s === 1 && v.u && !S.articles.has(id)) {
        S.stubs.set(id, { id, feedId: v.f, title: v.ti || v.u, link: v.u, published: v.p || v.t, summary: '', stub: true });
      }
    }
  }
}

function buildList() {
  const v = S.view, q = S.query.toLowerCase(), today = startOfToday();
  collectStubs();
  const pool = [...S.articles.values(), ...S.stubs.values()];
  const keep = q
    ? a => `${a.title}\n${a.summary}`.toLowerCase().includes(q)
    : a => {
      if (a.stub) return v.type === 'starred';
      if (!S.feeds.has(a.feedId)) return false;
      if (v.type === 'starred') return isStarred(a);
      if (isHidden(a)) return false;
      if (v.type === 'unread') return !isRead(a);
      if (v.type === 'today') return a.published >= today;
      if (v.type === 'folder') return S.feeds.get(a.feedId).folder === v.id;
      return a.feedId === v.id;
    };
  S.list = pool.filter(keep).sort((a, b) => b.published - a.published).map(a => a.id);
  $('#listTitle').textContent = q ? `搜尋「${S.query}」` : viewTitle();
  list.textContent = '';
  list.scrollTop = 0;
  S.rendered = 0;
  if (!S.list.length) {
    const li = document.createElement('li');
    li.className = 'list-empty';
    li.textContent = !S.feeds.size ? '還沒有訂閱。按 ＋ 貼上網站網址即可開始。'
      : q ? '找不到符合的文章。'
      : v.type === 'unread' ? '全部讀完了。'
      : v.type === 'starred' ? '還沒有星號文章。在列表向右滑或按 S 加入。'
      : '這裡沒有文章。';
    if (!S.feeds.size) {
      // 手機列表頁看不到 ＋，所以直接給按鈕
      const b = document.createElement('button');
      b.className = 'btn primary';
      b.dataset.action = 'add';
      b.textContent = '新增訂閱';
      li.append(b);
    } else if (!q && v.type === 'unread') li.prepend(icon('i-cup'));
    list.append(li);
    return;
  }
  renderMore();
}

function viewTitle() {
  const v = S.view;
  return { unread: '全部未讀', today: '今日新增', starred: '星號收藏', folder: v.id }[v.type] ?? S.feeds.get(v.id)?.title ?? '';
}

const tpl = document.createElement('template');
tpl.innerHTML = '<li class="item"><div class="meta"><span class="src"></span><time></time><svg><use href="#i-star"/></svg></div><div class="title"></div><div class="sum"></div></li>';
const rtf = new Intl.RelativeTimeFormat('zh-TW', { numeric: 'auto' });
function relTime(ts) {
  const s = (ts - Date.now()) / 1000, a = Math.abs(s);
  if (a < 60) return '剛剛';
  if (a < 3600) return rtf.format(Math.round(s / 60), 'minute');
  if (a < 86400) return rtf.format(Math.round(s / 3600), 'hour');
  if (a < 86400 * 7) return rtf.format(Math.round(s / 86400), 'day');
  return new Date(ts).toLocaleDateString('zh-TW', { month: 'numeric', day: 'numeric' });
}

function itemEl(a) {
  const li = tpl.content.firstElementChild.cloneNode(true);
  li.dataset.id = a.id;
  li.querySelector('.src').textContent = S.feeds.get(a.feedId)?.title || '';
  const t = li.querySelector('time');
  t.textContent = relTime(a.published);
  t.dateTime = new Date(a.published).toISOString();
  li.querySelector('.title').textContent = a.title;
  li.querySelector('.sum').textContent = a.summary;
  if (prefs.thumbs && httpUrl(a.image)) {
    const img = document.createElement('img');
    Object.assign(img, { className: 'thumb', src: a.image, alt: '', loading: 'lazy', decoding: 'async', referrerPolicy: 'no-referrer' });
    li.classList.add('has-thumb');
    li.append(img);
  }
  syncItem(li, a);
  return li;
}

function syncItem(li, a) {
  li.classList.toggle('read', isRead(a));
  li.classList.toggle('starred', isStarred(a));
  li.classList.toggle('fold', ruleOf(a) === 'fold');
  li.classList.toggle('active', a.id === S.current);
}
function syncItems() {
  for (const li of list.children) {
    const a = li.dataset.id && getArticle(li.dataset.id);
    if (a) syncItem(li, a);
  }
}

const sentinel = document.createElement('li');
sentinel.className = 'sentinel';
const io = new IntersectionObserver(es => { if (es[0].isIntersecting) renderMore(); }, { root: list, rootMargin: '600px' });
io.observe(sentinel);

function renderMore() {
  if (S.rendered >= S.list.length) return sentinel.remove();
  const frag = document.createDocumentFragment();
  for (const id of S.list.slice(S.rendered, S.rendered + PAGE)) frag.append(itemEl(getArticle(id)));
  S.rendered = Math.min(S.rendered + PAGE, S.list.length);
  frag.append(sentinel);
  list.append(frag);
}

/* ---------- 側欄 ---------- */
const NS = 'http://www.w3.org/2000/svg';
function icon(id, cls) {
  const svg = document.createElementNS(NS, 'svg'), use = document.createElementNS(NS, 'use');
  use.setAttribute('href', `#${id}`);
  svg.append(use);
  if (cls) svg.setAttribute('class', cls);
  return svg;
}
function span(cls, text) {
  const s = document.createElement('span');
  s.className = cls;
  s.textContent = text;
  return s;
}
function navRow(key, iconId, name, count, opts = {}) {
  const d = document.createElement('div');
  d.className = `nav-item${viewKey() === key && !S.query ? ' active' : ''}`;
  d.dataset.nav = key;
  d.tabIndex = 0;
  if (d.classList.contains('active')) d.setAttribute('aria-current', 'page');
  if (iconId) d.append(icon(iconId, opts.chev ? 'chev' : ''));
  d.append(span('name', name));
  if (opts.err) {
    const e = span('feed-err', '');
    e.title = `更新失敗：${opts.err}`;
    e.setAttribute('role', 'img');
    e.setAttribute('aria-label', e.title);
    e.append(icon('i-alert'));
    d.append(e);
  }
  if (count) d.append(span('count', count));
  if (opts.more) {
    const b = document.createElement('button');
    b.className = 'icon-btn more';
    b.dataset.more = key;
    b.title = '設定';
    b.append(icon('i-more'));
    d.append(b);
  }
  return d;
}
const viewKey = () => (S.view.id != null ? `${S.view.type}:${S.view.id}` : S.view.type);
const byName = (a, b) => a.localeCompare(b, 'zh-Hant');

function renderNav() {
  const counts = new Map();
  let total = 0, todayN = 0, starN = 0;
  const today = startOfToday();
  for (const a of S.articles.values()) {
    if (!S.feeds.has(a.feedId)) continue;
    if (isStarred(a)) starN++;
    if (isHidden(a) || isRead(a)) continue;
    counts.set(a.feedId, (counts.get(a.feedId) || 0) + 1);
    total++;
    if (a.published >= today) todayN++;
  }
  document.title = total ? `(${total}) 閱讀` : '閱讀';

  const nav = $('#nav');
  const frag = document.createDocumentFragment();
  frag.append(
    navRow('unread', 'i-inbox', '全部未讀', total),
    navRow('today', 'i-today', '今日新增', todayN),
    navRow('starred', 'i-star', '星號收藏', starN + S.stubs.size),
  );
  frag.append(span('nav-label', '訂閱'));
  if (!S.feeds.size) frag.append(span('nav-empty', '還沒有訂閱。按 ＋ 貼上網站網址，或在設定匯入 OPML。'));

  const feedRow = f => navRow(`feed:${f.id}`, null, f.title || f.url, counts.get(f.id), { more: true, err: S.feedErrors.get(f.id) });
  const groups = Map.groupBy([...S.feeds.values()].sort((a, b) => byName(a.title || '', b.title || '')), f => f.folder || '');
  for (const name of [...groups.keys()].filter(Boolean).sort(byName)) {
    const feeds = groups.get(name);
    const box = document.createElement('div');
    box.className = `folder${prefs.collapsed.includes(name) ? ' collapsed' : ''}`;
    const n = feeds.reduce((s, f) => s + (counts.get(f.id) || 0), 0);
    const inner = document.createElement('div');
    inner.className = 'feeds';
    inner.append(...feeds.map(feedRow));
    box.append(navRow(`folder:${name}`, 'i-chev', name, n, { chev: true, more: true }), inner);
    frag.append(box);
  }
  for (const f of groups.get('') || []) frag.append(feedRow(f));
  // 重畫後把鍵盤焦點放回原本那一列
  const { nav: navKey, more: moreKey } = nav.contains(document.activeElement) ? document.activeElement.dataset : {};
  nav.replaceChildren(frag);
  const attr = navKey ? 'nav' : 'more', key = navKey || moreKey;
  if (key) [...nav.querySelectorAll(`[data-${attr}]`)].find(el => el.dataset[attr] === key)?.focus({ preventScroll: true });
}

function selectView(key) {
  setDrawer(false);
  const i = key.indexOf(':');
  S.view = i < 0 ? { type: key } : { type: key.slice(0, i), id: key.slice(i + 1) };
  S.query = '';
  $('#search').value = '';
  document.body.classList.remove('searching');
  buildList();
  renderNav();
  go('list');
}

/* ---------- 閱讀 ---------- */
function note(text) {
  const p = document.createElement('p');
  p.className = 'reader-note';
  p.textContent = text;
  return p;
}

function renderReaderEmpty() {
  const d = document.createElement('div');
  d.className = 'reader-empty';
  d.textContent = '選一篇文章開始閱讀';
  if (!isMobile()) d.append(document.createElement('br'), span('', 'J / K 切換文章'));
  reader.replaceChildren(d);
  $('#readerSource').textContent = '';
  updateReaderButtons();
}

function getFullText(a) {
  if (S.pendingFull.has(a.id)) return S.pendingFull.get(a.id);
  const p = (async () => {
    const cached = await db.getFull(a.id);
    if (cached) return cached;
    const html = await extract(a.link);
    await db.putFull(a.id, html);
    return html;
  })().finally(() => S.pendingFull.delete(a.id));
  S.pendingFull.set(a.id, p);
  return p;
}

async function renderReader(a) {
  const token = ++S.renderToken;
  const feed = S.feeds.get(a.feedId);
  $('#readerSource').textContent = feed?.title || '';
  const head = document.createElement('header');
  head.className = 'head';
  const when = new Date(a.published).toLocaleString('zh-TW', { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  head.append(span('meta', [feed?.title, when, a.author].filter(Boolean).join(' · ')));
  const h1 = document.createElement('h1'), link = document.createElement('a');
  h1.className = 'title';
  link.textContent = a.title;
  if (httpUrl(a.link)) Object.assign(link, { href: a.link, target: '_blank', rel: 'noopener noreferrer' });
  h1.append(link);
  head.append(h1);
  const body = document.createElement('div');
  body.className = 'body';
  reader.replaceChildren(head, body);
  $('#readerScroll').scrollTop = 0;
  updateReaderButtons();

  let html, warn = '';
  if (S.full && httpUrl(a.link)) {
    body.append(note('正在擷取全文…'));
    try { html = await getFullText(a); } catch (e) { warn = `全文擷取失敗：${e.message}`; }
  }
  if (html == null) html = await db.getBody(a.id);
  if (token !== S.renderToken) return; // 期間已切換到別篇
  body.replaceChildren(sanitize(html || '', a.link));
  if (warn) body.prepend(note(warn));
  if (!body.textContent.trim() && !body.querySelector('img')) body.append(note('這篇沒有內文。按「全文」抓取原網頁。'));
}

function updateReaderButtons() {
  const a = current();
  for (const b of document.querySelectorAll('[data-action="star"]')) {
    b.classList.add('star-btn');
    b.classList.toggle('on', !!a && isStarred(a));
  }
  for (const b of document.querySelectorAll('[data-action="fulltext"]')) b.classList.toggle('on', !!a && S.full);
  const unread = !!a && !a.stub && !isRead(a);
  for (const b of document.querySelectorAll('[data-action="read"]')) {
    b.classList.toggle('on', unread);
    b.title = `${unread ? '標為已讀' : '標為未讀'}${isMobile() ? '' : '  M'}`;
  }
  // 沒有文章或這篇不適用時，按鈕顯示為不能按
  const usable = { star: !!a, export: !!a, read: !!a && !a.stub, fulltext: !!httpUrl(a?.link), 'open-original': !!httpUrl(a?.link) };
  for (const [action, ok] of Object.entries(usable)) {
    for (const b of document.querySelectorAll(`#readerPane [data-action="${action}"]`)) {
      b.disabled = !ok;
      if (action === 'star' || action === 'fulltext') b.setAttribute('aria-pressed', b.classList.contains('on'));
    }
  }
}

function openArticle(id) {
  const a = getArticle(id);
  if (!a) return;
  S.current = id;
  S.full = !!S.feeds.get(a.feedId)?.fullText || !!a.stub;
  syncItems();
  list.querySelector(`[data-id="${id}"]`)?.scrollIntoView({ block: 'nearest' });
  if (!a.stub && !isRead(a)) setRead(a, true);
  go('read');
  renderReader(a);
  // 下一篇也需要全文時先在背景抓，切換時就不用等
  const next = getArticle(S.list[S.list.indexOf(id) + 1]);
  if (next && !next.stub && S.feeds.get(next.feedId)?.fullText) getFullText(next).catch(() => {});
}

function step(d) {
  const i = S.list.indexOf(S.current);
  const ni = i < 0 ? 0 : i + d;
  if (ni < 0 || ni >= S.list.length) return toast(d > 0 ? '已經是最後一篇' : '已經是第一篇');
  while (S.rendered <= ni) renderMore();
  openArticle(S.list[ni]);
}

async function exportMd() {
  const a = current();
  if (!a) return;
  const mdP = toMarkdown(a, S.feeds.get(a.feedId), reader.querySelector('.body'));
  let copied = false;
  try {
    // Safari 要求在使用者手勢當下呼叫剪貼簿，所以先交出 Promise
    if (window.ClipboardItem) await navigator.clipboard.write([new ClipboardItem({ 'text/plain': mdP.then(t => new Blob([t], { type: 'text/plain' })) })]);
    else await navigator.clipboard.writeText(await mdP);
    copied = true;
  } catch {}
  let md;
  try { md = await mdP; } catch (e) { return toast(`匯出失敗：${e.message}`); }
  const file = new File([md], mdFileName(a.title), { type: 'text/markdown' });
  const action = isMobile() && navigator.canShare?.({ files: [file] })
    ? ['分享', () => navigator.share({ files: [file] }).catch(() => {})]
    : ['下載 .md', () => download(file)];
  toast(copied ? '已複製 Markdown' : '無法寫入剪貼簿', action);
}

function download(file) {
  const u = URL.createObjectURL(file), link = document.createElement('a');
  link.href = u;
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(u), 1000);
}

/* ---------- 抓取與清理 ---------- */
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
}

async function refreshFeed(f) {
  const res = await proxyFetch(f.url);
  const parsed = await parseFeed(await decodeBody(res), f.url, f.id);
  const cutoff = Date.now() - KEEP_AGE;
  const fresh = [...new Map(parsed.items.map(i => [i.id, i])).values()]
    .filter(i => !S.articles.has(i.id) && i.published > cutoff);
  if (fresh.length) {
    await db.putArticles(fresh);
    for (const { content, ...meta } of fresh) S.articles.set(meta.id, meta);
  }
  const patch = {};
  if (!f.title && parsed.title) patch.title = parsed.title;
  if (!f.siteUrl && parsed.siteUrl) patch.siteUrl = parsed.siteUrl;
  if (Object.keys(patch).length) sync.saveFeed({ id: f.id, ...patch });
  return fresh.length;
}

async function refreshAll(manual) {
  if (S.refreshing || !S.feeds.size) return;
  S.refreshing = true;
  const feeds = [...S.feeds.values()];
  let done = 0, added = 0;
  setProgress(0);
  await pool(feeds, 6, async f => {
    try {
      const n = await refreshFeed(f); // 先 await 再累加，避免並行時互相覆蓋計數
      added += n;
      S.feedErrors.delete(f.id);
    } catch (e) { S.feedErrors.set(f.id, e.message); }
    setProgress(++done / feeds.length);
  });
  await prune();
  S.refreshing = false;
  S.lastRefresh = Date.now();
  setProgress(null);
  renderNav();
  const fails = [...S.feedErrors.keys()].filter(id => S.feeds.has(id)).length;
  const msg = [added && `${added} 篇新文章`, fails && `${fails} 個訂閱源更新失敗`].filter(Boolean).join('，');
  // 正在讀或已往下捲時不重排列表，以免跳動
  if (!added || (!manual && (S.current || list.scrollTop > 10))) {
    if (msg) toast(msg, added ? ['顯示', buildList] : null);
    else if (manual) toast('已是最新');
  } else {
    buildList();
    if (msg) toast(msg);
  }
}

function maybeRefresh() {
  if (Date.now() - S.lastRefresh > 15 * 60e3) refreshAll(false);
}

async function prune() {
  const now = Date.now(), drop = [];
  const byFeed = Map.groupBy([...S.articles.values()], a => a.feedId);
  for (const [feedId, arts] of byFeed) {
    if (!S.feeds.has(feedId)) { drop.push(...arts.filter(a => !isStarred(a))); continue; }
    arts.sort((a, b) => b.published - a.published)
      .forEach((a, i) => { if ((i >= PER_FEED || a.published < now - KEEP_AGE) && !isStarred(a)) drop.push(a); });
  }
  if (drop.length) {
    await db.deleteArticles(drop.map(a => a.id));
    for (const a of drop) S.articles.delete(a.id);
  }
  // 每週清一次 60 天前的已讀紀錄，Firestore 文件不會無限長大
  const last = +localStorage.getItem('rss-state-prune') || 0;
  if (now - last > 7 * DAY && S.buckets.size) {
    const old = [];
    for (const b of S.buckets.values()) for (const [id, v] of Object.entries(b)) if (!v.s && (v.t || 0) < now - 60 * DAY) old.push([id, null]);
    if (old.length) sync.setStates(old);
    localStorage.setItem('rss-state-prune', String(now));
  }
}

function setProgress(p) {
  const bar = $('#progress');
  bar.hidden = p == null;
  if (p != null) bar.firstElementChild.style.width = `${Math.round(p * 100)}%`;
}

function markAllRead() {
  const targets = S.list.map(getArticle).filter(a => a && !a.stub && !isRead(a));
  if (!targets.length) return toast('沒有未讀文章');
  sync.setStates(targets.map(a => [a.id, { r: 1, t: Date.now() }]));
  toast(`已將 ${targets.length} 篇標為已讀`, ['復原', () => sync.setStates(targets.map(a => [a.id, { r: 0, t: Date.now() }]))]);
}

/* ---------- 訂閱管理 ---------- */
const dlgAdd = $('#dlgAdd'), formAdd = $('#formAdd');

function openAdd() {
  setDrawer(false);
  formAdd.reset();
  $('#found').textContent = '';
  $('#addErr').textContent = '';
  $('#btnSubscribe').disabled = true;
  dlgAdd.showModal();
}

async function runDiscover() {
  let url = formAdd.url.value.trim();
  if (!url) return;
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  const box = $('#found');
  $('#addErr').textContent = '';
  box.textContent = '偵測中…';
  const btn = formAdd.querySelector('[data-action="discover"]');
  btn.disabled = true;
  try {
    const feeds = await discover(url);
    box.textContent = '';
    if (!feeds.length) throw new Error('這個網址找不到 RSS 訂閱源');
    feeds.forEach((f, i) => {
      const label = document.createElement('label'), radio = document.createElement('input'), text = document.createElement('span');
      Object.assign(radio, { type: 'radio', name: 'feed', value: f.url, checked: i === 0 });
      radio.dataset.title = f.title || '';
      const small = document.createElement('small');
      small.textContent = f.url;
      text.append(f.title || '（未命名）', small);
      label.append(radio, text);
      box.append(label);
    });
    $('#btnSubscribe').disabled = false;
  } catch (e) {
    box.textContent = '';
    $('#addErr').textContent = e.message;
  } finally { btn.disabled = false; }
}

async function subscribe() {
  const radio = formAdd.querySelector('input[name="feed"]:checked');
  if (!radio) return;
  const url = radio.value, id = await hashId(url);
  if (S.feeds.has(id)) { $('#addErr').textContent = '已經訂閱過了'; return; }
  const f = { id, url, title: radio.dataset.title, siteUrl: '', folder: formAdd.folder.value.trim(), fullText: false, added: Date.now() };
  sync.saveFeed(f);
  dlgAdd.close();
  S.feeds.set(id, f);
  selectView(`feed:${id}`);
  try { await refreshFeed(f); } catch (e) { S.feedErrors.set(id, e.message); toast(`抓取失敗：${e.message}`); }
  buildList();
  renderNav();
}

const dlgFeed = $('#dlgFeed'), formFeed = $('#formFeed');

function openFeedDialog(key) {
  setDrawer(false);
  const isFolder = key.startsWith('folder:');
  const target = key.slice(key.indexOf(':') + 1);
  const f = !isFolder && S.feeds.get(target);
  dlgFeed.dataset.key = key;
  $('#feedDlgTitle').textContent = isFolder ? '資料夾' : '訂閱源設定';
  for (const el of dlgFeed.querySelectorAll('[data-feed-only]')) el.hidden = isFolder;
  formFeed.title.value = isFolder ? target : f.title || '';
  formFeed.folder.value = f ? f.folder || '' : '';
  formFeed.fullText.checked = !!f?.fullText;
  $('#feedUrl').textContent = f ? f.url : '';
  const err = f && S.feedErrors.get(f.id);
  $('#feedErr').textContent = err ? `上次更新失敗：${err}` : '';
  const del = $('#btnDeleteFeed');
  del.textContent = isFolder ? '解散資料夾' : '取消訂閱';
  delete del.dataset.armed;
  dlgFeed.showModal();
}

function saveFeedDialog() {
  const key = dlgFeed.dataset.key, target = key.slice(key.indexOf(':') + 1);
  const title = formFeed.title.value.trim();
  if (key.startsWith('folder:')) {
    for (const f of S.feeds.values()) if (f.folder === target) sync.saveFeed({ id: f.id, folder: title });
    if (S.view.type === 'folder' && S.view.id === target) S.view.id = title;
  } else {
    sync.saveFeed({ id: target, title, folder: formFeed.folder.value.trim(), fullText: formFeed.fullText.checked });
  }
  dlgFeed.close();
}

async function deleteFromDialog(btn) {
  // 按兩次才執行，取代原生確認視窗
  if (!btn.dataset.armed) {
    btn.dataset.armed = '1';
    btn.textContent = '再按一次確認';
    return;
  }
  const key = dlgFeed.dataset.key, target = key.slice(key.indexOf(':') + 1);
  dlgFeed.close();
  if (key.startsWith('folder:')) {
    for (const f of S.feeds.values()) if (f.folder === target) sync.saveFeed({ id: f.id, folder: '' });
    if (viewKey() === key) selectView('unread');
    return;
  }
  sync.deleteFeed(target);
  const ids = [...S.articles.values()].filter(a => a.feedId === target && !isStarred(a)).map(a => a.id);
  await db.deleteArticles(ids);
  for (const id of ids) S.articles.delete(id);
  if (viewKey() === key) selectView('unread');
}

async function importOPML(file) {
  try {
    const items = parseOPML(await file.text());
    let n = 0;
    await Promise.all(items.map(async it => {
      const id = await hashId(it.url);
      if (S.feeds.has(id)) return;
      n++;
      await sync.saveFeed({ id, ...it, fullText: false, added: Date.now() });
    }));
    toast(`已匯入 ${n} 個訂閱源`);
    if (n) { S.lastRefresh = 0; setTimeout(() => refreshAll(true), 300); }
  } catch (e) { toast(`匯入失敗：${e.message}`); }
}

/* ---------- 過濾規則 ---------- */
const ACTION_LABEL = { mute: '靜音隱藏', fold: '折疊降噪', star: '自動星號' };
function scopeLabel(scope) {
  if (scope === 'all') return '全部';
  if (scope.startsWith('folder:')) return `資料夾「${scope.slice(7)}」`;
  return S.feeds.get(scope.slice(5))?.title || '已刪除的訂閱源';
}

function renderRules() {
  const ul = $('#rules');
  ul.replaceChildren(...S.rules.map(r => {
    const li = document.createElement('li'), code = document.createElement('code'), del = document.createElement('button');
    code.textContent = r.regex ? `/${r.pattern}/` : r.pattern;
    del.className = 'icon-btn';
    del.dataset.delRule = r.id;
    del.title = '刪除';
    del.append(icon('i-close'));
    li.append(code, span('', scopeLabel(r.scope)), span('', ACTION_LABEL[r.action]), del);
    return li;
  }));
  const sel = $('#ruleScope'), keepValue = sel.value;
  const opt = (value, text) => Object.assign(document.createElement('option'), { value, textContent: text });
  const folders = [...new Set([...S.feeds.values()].map(f => f.folder).filter(Boolean))].sort(byName);
  sel.replaceChildren(
    opt('all', '全部訂閱源'),
    ...folders.map(f => opt(`folder:${f}`, `資料夾：${f}`)),
    ...[...S.feeds.values()].sort((a, b) => byName(a.title || '', b.title || '')).map(f => opt(`feed:${f.id}`, f.title || f.url)),
  );
  if (keepValue) sel.value = keepValue;
}

function addRule() {
  const input = $('#rulePattern'), pattern = input.value.trim(), regex = $('#ruleRegex').checked;
  if (!pattern) return input.focus();
  if (regex) { try { new RegExp(pattern); } catch { return toast('正則表達式格式錯誤'); } }
  sync.saveRules([...S.rules, { id: Date.now().toString(36), pattern, regex, scope: $('#ruleScope').value, action: $('#ruleAction').value }]);
  input.value = '';
}

/* ---------- 偏好設定 ---------- */
let serifLoaded = false;
function applyPrefs() {
  const root = document.documentElement;
  root.dataset.theme = prefs.theme;
  root.style.setProperty('--read-font', prefs.font === 'sans' ? 'var(--sans)' : 'var(--serif)');
  root.style.setProperty('--fs', `${prefs.size}px`);
  root.style.setProperty('--lh', prefs.lh);
  document.querySelector('meta[name="theme-color"]').content = getComputedStyle(root).getPropertyValue('--bg').trim(); // 跟著 app.css 的主題色
  document.body.classList.toggle('side-collapsed', !prefs.side);
  // 沒有內建宋體的系統（Windows、Android）才會真的下載字型檔
  if (prefs.font === 'serif' && !serifLoaded) {
    serifLoaded = true;
    document.head.append(Object.assign(document.createElement('link'), {
      rel: 'stylesheet', href: 'https://fonts.googleapis.com/css2?family=Noto+Serif+TC:wght@400;700&display=swap',
    }));
  }
  const pop = $('#aaPop');
  for (const seg of pop.querySelectorAll('.seg')) for (const b of seg.children) {
    const on = prefs[seg.dataset.pref] === b.dataset.v;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on);
  }
  for (const input of pop.querySelectorAll('input[data-pref]')) {
    if (input.type === 'checkbox') input.checked = prefs[input.dataset.pref];
    else input.value = prefs[input.dataset.pref];
  }
}

function setPref(key, value) {
  prefs[key] = value;
  savePrefs();
  applyPrefs();
  if (key === 'thumbs') buildList();
}

/* ---------- 手機分層導覽 ---------- */
const setView = v => { document.body.dataset.view = v; };
function go(v) {
  if (!isMobile() || document.body.dataset.view === v) return;
  history.pushState({ v }, '');
  setView(v);
}
addEventListener('popstate', e => setView(e.state?.v || 'list'));

/* ---------- 平板側欄抽屜 ---------- */
const drawerOpen = () => document.body.classList.contains('drawer-open');
function setDrawer(on) {
  if (on === drawerOpen()) return;
  const trigger = $('#listPane [data-action="toggle-sidebar"]');
  document.body.classList.toggle('drawer-open', on);
  $('#listPane').inert = $('#readerPane').inert = on; // 抽屜開著時，後面的內容不能操作
  trigger.setAttribute('aria-expanded', on);
  (on ? $('#sidebar .mid-only') : trigger).focus({ preventScroll: true });
}
midMq.addEventListener('change', () => setDrawer(false));

/* ---------- 點視窗外面關閉 ---------- */
// 有未儲存內容時，第一次先提醒、第二次才關
const formState = d => (d.id === 'dlgSettings' ? $('#rulePattern').value
  : [...d.querySelectorAll('input')].filter(i => i.type !== 'radio').map(i => (i.type === 'checkbox' ? i.checked : i.value)).join('\n'));
for (const d of document.querySelectorAll('dialog')) {
  let initial = '', warned = false, downOutside = false;
  new MutationObserver(() => {
    if (d.open) { initial = formState(d); warned = false; d.append($('#toast')); } // 還在顯示的提示也一起移到最上層
  }).observe(d, { attributeFilter: ['open'] });
  d.addEventListener('pointerdown', e => { downOutside = e.target === d; });
  d.addEventListener('click', e => {
    if (e.target !== d || !downOutside) return; // 在輸入框拖曳選字、放開時滑到外面不算
    if (formState(d) !== initial && !warned) {
      warned = true;
      return toast('內容還沒儲存，再點一次外面就會關閉');
    }
    d.close();
  });
  d.addEventListener('close', () => document.body.append($('#toast')));
}

/* ---------- UI 更新排程 ---------- */
let uiQueued = false;
function scheduleUI() {
  if (uiQueued) return;
  uiQueued = true;
  requestAnimationFrame(() => {
    uiQueued = false;
    syncItems();
    renderNav();
    updateReaderButtons();
  });
}

let toastTimer;
function toast(msg, action) {
  const t = $('#toast'), b = t.querySelector('button');
  // 視窗開著時要放進視窗裡，否則會被遮罩蓋住、按不到
  const host = document.querySelector('dialog[open]') || document.body;
  if (t.parentElement !== host) host.append(t);
  t.firstElementChild.textContent = msg;
  b.hidden = !action;
  if (action) {
    b.textContent = action[0];
    b.onclick = () => { t.hidden = true; action[1](); };
  }
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, action ? 5000 : 2400);
}

function toggleSearch() {
  const on = document.body.classList.toggle('searching');
  if (on) $('#search').focus();
  else if (S.query) { $('#search').value = ''; S.query = ''; buildList(); }
}

/* ---------- 事件 ---------- */
const ACTIONS = {
  login: () => sync.login().catch(e => { $('#loginErr').textContent = e.message; }),
  logout: () => sync.logout().then(() => location.reload()),
  add: openAdd,
  settings: () => { setDrawer(false); renderRules(); $('#dlgSettings').showModal(); },
  close: b => b.closest('dialog').close(),
  'toggle-sidebar': () => (midMq.matches ? setDrawer(!drawerOpen()) : setPref('side', !prefs.side)),
  back: () => history.back(),
  refresh: () => refreshAll(true),
  'mark-all': markAllRead,
  search: toggleSearch,
  prev: () => step(-1),
  next: () => step(1),
  fulltext: () => { const a = current(); if (a) { S.full = !S.full; renderReader(a); } },
  star: () => { const a = current(); if (a) setStar(a, !isStarred(a)); },
  read: () => {
    const a = current();
    if (!a || a.stub) return;
    const v = !isRead(a);
    setRead(a, v);
    if (isMobile()) toast(v ? '已標為已讀' : '已標為未讀'); // 手機看不到列表的未讀點，給個提示
  },
  export: exportMd,
  'open-original': () => { const u = httpUrl(current()?.link); if (u) open(u, '_blank', 'noopener'); },
  discover: runDiscover,
  'delete-feed': deleteFromDialog,
  'add-rule': addRule,
  'export-opml': () => download(new File([buildOPML([...S.feeds.values()])], 'subscriptions.opml', { type: 'text/x-opml' })),
};

document.addEventListener('click', e => {
  const b = e.target.closest('[data-action]');
  if (b) ACTIONS[b.dataset.action]?.(b);
});

let lastSwipe = 0;
list.addEventListener('click', e => {
  const li = e.target.closest('.item');
  if (li && performance.now() - lastSwipe > 400) openArticle(li.dataset.id);
});

// 滑動手勢：左滑切換已讀、右滑切換星號
const SWIPE = 72;
let sw = null;
list.addEventListener('pointerdown', e => {
  const li = e.target.closest('.item');
  if (e.pointerType === 'mouse' || !li || e.clientX < 24) return; // 避開 iOS 邊緣返回手勢
  sw = { li, id: e.pointerId, x: e.clientX, y: e.clientY, dx: 0, active: false };
});
list.addEventListener('pointermove', e => {
  if (!sw || e.pointerId !== sw.id) return;
  const dx = e.clientX - sw.x, dy = e.clientY - sw.y;
  if (!sw.active) {
    if (Math.abs(dy) > 10) { sw = null; return; }
    if (Math.abs(dx) < 10) return;
    sw.active = true;
    sw.li.classList.add('swiping');
  }
  sw.dx = dx;
  sw.li.style.transform = `translateX(${dx}px)`;
  sw.li.classList.toggle('swipe-left', dx < -SWIPE);
  sw.li.classList.toggle('swipe-right', dx > SWIPE);
});
function endSwipe(e) {
  if (!sw || e.pointerId !== sw.id) return;
  const { li, dx, active } = sw;
  sw = null;
  if (!active) return;
  lastSwipe = performance.now();
  li.classList.remove('swiping', 'swipe-left', 'swipe-right');
  li.classList.add('settle');
  li.style.transform = '';
  setTimeout(() => li.classList.remove('settle'), 250);
  const a = getArticle(li.dataset.id);
  if (e.type !== 'pointerup' || !a || a.stub) return;
  if (dx < -SWIPE) setRead(a, !isRead(a));
  else if (dx > SWIPE) setStar(a, !isStarred(a));
}
list.addEventListener('pointerup', endSwipe);
list.addEventListener('pointercancel', endSwipe);

$('#nav').addEventListener('click', e => {
  const more = e.target.closest('[data-more]');
  if (more) return openFeedDialog(more.dataset.more);
  const row = e.target.closest('[data-nav]');
  if (!row) return;
  const key = row.dataset.nav;
  if (e.target.closest('.chev') && key.startsWith('folder:')) {
    const name = key.slice(7), c = prefs.collapsed;
    prefs.collapsed = c.includes(name) ? c.filter(x => x !== name) : [...c, name];
    savePrefs();
    return renderNav();
  }
  selectView(key);
});
$('#nav').addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.dataset.nav) selectView(e.target.dataset.nav);
});

let searchTimer;
$('#search').addEventListener('input', e => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { S.query = e.target.value.trim(); buildList(); renderNav(); }, 150);
});

const aaPop = $('#aaPop');
aaPop.addEventListener('click', e => {
  const b = e.target.closest('.seg button');
  if (b) setPref(b.parentElement.dataset.pref, b.dataset.v);
});
aaPop.addEventListener('input', e => {
  const t = e.target;
  if (t.dataset.pref) setPref(t.dataset.pref, t.type === 'checkbox' ? t.checked : +t.value);
});

formAdd.addEventListener('submit', e => { e.preventDefault(); subscribe(); });
formAdd.url.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); runDiscover(); } });
formFeed.addEventListener('submit', e => { e.preventDefault(); saveFeedDialog(); });
$('#opmlFile').addEventListener('change', e => { const f = e.target.files[0]; if (f) importOPML(f); e.target.value = ''; });
$('#rulePattern').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addRule(); } });
$('#rules').addEventListener('click', e => {
  const id = e.target.closest('[data-del-rule]')?.dataset.delRule;
  if (id) sync.saveRules(S.rules.filter(r => r.id !== id));
});

const KEYS = { j: 'next', k: 'prev', m: 'read', s: 'star', f: 'fulltext', e: 'export', r: 'refresh', '[': 'toggle-sidebar' };
document.addEventListener('keydown', e => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
  const t = e.target;
  if (t.closest('input, textarea, select, [contenteditable]')) {
    if (e.key === 'Escape' && t.id === 'search') {
      t.value = ''; S.query = ''; t.blur(); buildList(); renderNav();
    }
    return;
  }
  if (document.querySelector('dialog[open]')) return;
  if (drawerOpen() && e.key !== '[') {
    if (e.key === 'Escape') setDrawer(false);
    return;
  }
  if (e.key === '/') {
    e.preventDefault();
    document.body.classList.add('searching');
    $('#search').focus();
    return;
  }
  const action = KEYS[e.key.toLowerCase()];
  if (action) { e.preventDefault(); ACTIONS[action](); }
});

document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.ready) maybeRefresh(); });

/* ---------- 啟動 ---------- */
applyPrefs();
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');

sync.onUser(async user => {
  $('#login').hidden = !!user;
  $('#app').hidden = !user;
  if (!user || S.uid === user.uid) return;
  S.uid = user.uid;
  $('#userEmail').textContent = user.email || '';
  for (const a of await db.allArticles()) S.articles.set(a.id, a);
  if (isMobile()) {
    history.replaceState({ v: 'nav' }, '');
    history.pushState({ v: 'list' }, '');
  }
  setView('list');
  renderReaderEmpty();

  // 訂閱、狀態、規則三者都到齊才第一次建列表，避免已讀文章閃現
  const got = new Set();
  const arrive = kind => {
    if (S.ready) return;
    got.add(kind);
    if (got.size < 3) return;
    S.ready = true;
    buildList();
    renderNav();
    maybeRefresh();
  };
  sync.watch({
    feeds: feeds => {
      S.feeds = new Map(feeds.map(f => [f.id, f]));
      ruleCache.clear();
      $('#folderList').replaceChildren(...[...new Set(feeds.map(f => f.folder).filter(Boolean))]
        .map(v => Object.assign(document.createElement('option'), { value: v })));
      if (S.ready) {
        if ((S.view.type === 'feed' && !S.feeds.has(S.view.id))
          || (S.view.type === 'folder' && !feeds.some(f => f.folder === S.view.id))) selectView('unread');
        else {
          if (!S.query) $('#listTitle').textContent = viewTitle();
          scheduleUI();
        }
        if ($('#dlgSettings').open) renderRules();
      }
      arrive('feeds');
    },
    states: changes => {
      for (const [bucket, data] of changes) {
        if (data) S.buckets.set(bucket, data); else S.buckets.delete(bucket);
      }
      if (S.ready) scheduleUI();
      arrive('states');
    },
    rules: rules => {
      S.rules = rules;
      compileRules();
      if (S.ready) { buildList(); renderNav(); }
      if ($('#dlgSettings').open) renderRules();
      arrive('rules');
    },
    error: e => toast(`同步錯誤：${e.message}`),
  });
});
