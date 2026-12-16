import { proxyFetch, decodeBody } from './feeds.js';

// 白名單淨化：訂閱源與網頁 HTML 都不可信任。
// 在 DOMParser 的惰性文件中清理後直接搬移節點，不經過字串再解析（避免 mXSS）。
const KEEP = new Set(('a abbr aside b blockquote br caption cite code dd del details div dl dt em figcaption figure '
  + 'h1 h2 h3 h4 h5 h6 hr i img ins kbd li mark ol p pre q rp rt ruby s small span strong sub summary sup '
  + 'table tbody td tfoot th thead tr u ul video audio source').split(' '));
const DROP = new Set(('script style noscript template iframe frame frameset object embed form input button '
  + 'select textarea svg math link meta base canvas track').split(' '));
const ATTRS = { a: ['href', 'title'], img: ['src', 'alt', 'title', 'width', 'height'], td: ['colspan', 'rowspan'],
  th: ['colspan', 'rowspan'], abbr: ['title'], details: ['open'], ol: ['start'],
  video: ['src', 'poster', 'width', 'height'], audio: ['src'], source: ['src', 'type'] };
const URL_ATTRS = ['href', 'src', 'poster'];

// 只留排版相關的 inline style；顏色、背景、字體交給主題
const STYLE_OK = /^(text-align|letter-spacing|word-spacing|font-style|font-weight|text-decoration(-line|-style)?|white-space|(margin|padding)(-(top|right|bottom|left))?)$/;

function safeUrl(v, base) {
  try {
    const u = new URL(v, base);
    return /^(https?|mailto):$/.test(u.protocol) ? u.href : '';
  } catch { return ''; }
}

function keepStyle(el) {
  const out = [];
  for (const name of el.style) {
    const v = el.style.getPropertyValue(name);
    if (STYLE_OK.test(name) && !/url\(|expression|var\(/i.test(v)) out.push(`${name}:${v}`);
  }
  return out.join(';');
}

// YouTube／Vimeo 才在閱讀器內播放，其他嵌入維持連結
function embedFor(src) {
  const u = new URL(src);
  const yt = u.hostname.replace(/^www\./, '').match(/^(youtube\.com|youtube-nocookie\.com)$/) && u.pathname.match(/^\/embed\/([\w-]+)/);
  if (yt) return `https://www.youtube-nocookie.com/embed/${yt[1]}${u.search}`;
  if (u.hostname === 'player.vimeo.com') return u.href;
  return '';
}

function replaceIframe(el, doc, base) {
  const src = safeUrl(el.getAttribute('src') || '', base);
  if (!src) return el.remove();
  const embed = embedFor(src);
  if (embed) {
    const box = doc.createElement('div'), f = doc.createElement('iframe');
    box.className = 'embed';
    Object.assign(f, { src: embed, loading: 'lazy', allowFullscreen: true, referrerPolicy: 'strict-origin-when-cross-origin' });
    f.setAttribute('allow', 'fullscreen; picture-in-picture; encrypted-media');
    f.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation allow-popups');
    box.append(f);
    return el.replaceWith(box);
  }
  const p = doc.createElement('p'), a = doc.createElement('a');
  Object.assign(a, { href: src, target: '_blank', rel: 'noopener noreferrer', textContent: '▶ 開啟嵌入內容' });
  p.append(a);
  el.replaceWith(p);
}

// 各家部落格的提示框（Docusaurus、GitHub、Hugo…）class 名稱不同，統一轉成 .callout
const CALLOUT = /admonition(?!Heading|-heading|-title|Content|-content|Icon)|callout(?!-title)|markdown-alert(?!-title)|\balert\b/i;
const CALLOUT_TITLE = /admonition-?heading|admonition-title|callout-title|markdown-alert-title/i;

export function sanitize(html, base) {
  const doc = new DOMParser().parseFromString(html || '', 'text/html');
  for (const el of [...doc.body.querySelectorAll('*')]) {
    if (!el.isConnected) continue;
    const tag = el.localName, cls = el.getAttribute('class') || '';
    if (tag === 'iframe') { replaceIframe(el, doc, base); continue; }
    if (DROP.has(tag)) { el.remove(); continue; }
    if (cls && /^(div|aside|blockquote)$/.test(tag) && CALLOUT.test(cls)) {
      const box = doc.createElement('aside');
      box.className = 'callout';
      box.append(...el.childNodes);
      el.replaceWith(box);
      continue;
    }
    if (cls && CALLOUT_TITLE.test(cls)) {
      const t = doc.createElement('p');
      t.className = 'callout-title';
      t.append(...el.childNodes);
      el.replaceWith(t);
      continue;
    }
    if (!KEEP.has(tag)) { el.replaceWith(...el.childNodes); continue; }
    const style = keepStyle(el), allow = ATTRS[tag] || [];
    for (const { name } of [...el.attributes]) if (!allow.includes(name)) el.removeAttribute(name);
    if (style) el.setAttribute('style', style);
    for (const name of URL_ATTRS) {
      if (!el.hasAttribute(name)) continue;
      const v = safeUrl(el.getAttribute(name), base);
      if (v) el.setAttribute(name, v); else el.removeAttribute(name);
    }
    if (tag === 'a' && el.href) { el.target = '_blank'; el.rel = 'noopener noreferrer'; }
    else if (tag === 'img') {
      if (!el.src || el.getAttribute('width') === '1' || el.getAttribute('height') === '1') { el.remove(); continue; }
      Object.assign(el, { loading: 'lazy', decoding: 'async', referrerPolicy: 'no-referrer' });
    } else if (tag === 'video' || tag === 'audio') {
      Object.assign(el, { controls: true, preload: 'metadata' });
      if (tag === 'video') el.playsInline = true;
    }
  }
  const frag = document.createDocumentFragment();
  frag.append(...[...doc.body.childNodes].map(n => document.adoptNode(n)));
  return frag;
}

let Readability;

export async function extract(url) {
  const [res, mod] = await Promise.all([
    proxyFetch(url),
    Readability ? null : import('https://cdn.jsdelivr.net/npm/@mozilla/readability@0.5.0/+esm'),
  ]);
  Readability ??= mod.Readability || mod.default?.Readability;
  const doc = new DOMParser().parseFromString(await decodeBody(res), 'text/html');
  const base = doc.createElement('base');
  base.href = res.headers.get('X-Final-URL') || url;
  doc.head.prepend(base);
  const art = new Readability(doc).parse();
  if (!art?.content) throw new Error('這個頁面無法擷取正文');
  return art.content;
}

let turndown;
async function getTurndown() {
  if (turndown) return turndown;
  const [{ default: T }, gfm] = await Promise.all([
    import('https://cdn.jsdelivr.net/npm/turndown@7.2.0/+esm'),
    import('https://cdn.jsdelivr.net/npm/turndown-plugin-gfm@1.0.2/+esm'),
  ]);
  turndown = new T({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-', emDelimiter: '*' });
  turndown.use(gfm.gfm || gfm.default?.gfm);
  return turndown;
}

const y = s => JSON.stringify(String(s ?? '')); // JSON 字串即合法的 YAML 雙引號字串

export async function toMarkdown(article, feed, contentEl) {
  const td = await getTurndown();
  const tags = feed?.folder ? [feed.folder] : [];
  return [
    '---',
    `title: ${y(article.title)}`,
    `source: ${y(feed?.title || '')}`,
    `url: ${y(article.link)}`,
    `published: ${new Date(article.published).toISOString()}`,
    `tags: [${tags.map(y).join(', ')}]`,
    '---',
    '',
    `# ${article.title}`,
    '',
    td.turndown(contentEl.cloneNode(true)),
    '',
  ].join('\n');
}

export const mdFileName = title =>
  (title.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 60) || 'article') + '.md';
