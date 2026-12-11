import { proxyFetch, decodeBody } from './feeds.js';

// 白名單淨化：訂閱源與網頁 HTML 都不可信任。
// 在 DOMParser 的惰性文件中清理後直接搬移節點，不經過字串再解析（避免 mXSS）。
const KEEP = new Set(('a abbr b blockquote br caption cite code dd del details dl dt em figcaption figure '
  + 'h1 h2 h3 h4 h5 h6 hr i img ins kbd li mark ol p pre q s small strong sub summary sup '
  + 'table tbody td tfoot th thead tr u ul').split(' '));
const DROP = new Set(('script style noscript template iframe frame frameset object embed form input button '
  + 'select textarea svg math link meta base canvas audio video source track').split(' '));
const ATTRS = { a: ['href', 'title'], img: ['src', 'alt', 'title', 'width', 'height'], td: ['colspan', 'rowspan'],
  th: ['colspan', 'rowspan'], abbr: ['title'], details: ['open'], ol: ['start'] };

function safeUrl(v, base) {
  try {
    const u = new URL(v, base);
    return /^(https?|mailto):$/.test(u.protocol) ? u.href : '';
  } catch { return ''; }
}

export function sanitize(html, base) {
  const doc = new DOMParser().parseFromString(html || '', 'text/html');
  for (const el of [...doc.body.querySelectorAll('*')]) {
    if (!el.isConnected) continue;
    const tag = el.localName;
    if (tag === 'iframe' && el.getAttribute('src')) {
      // 嵌入影片改成連結，不執行第三方框架
      const src = safeUrl(el.getAttribute('src'), base);
      if (src) {
        const p = doc.createElement('p'), a = doc.createElement('a');
        a.href = src; a.textContent = '▶ 開啟嵌入內容';
        p.append(a); el.replaceWith(p);
        continue;
      }
    }
    if (DROP.has(tag)) { el.remove(); continue; }
    if (!KEEP.has(tag)) { el.replaceWith(...el.childNodes); continue; }
    const allow = ATTRS[tag] || [];
    for (const { name } of [...el.attributes]) if (!allow.includes(name)) el.removeAttribute(name);
    if (tag === 'a') {
      const href = safeUrl(el.getAttribute('href') || '', base);
      if (href) { el.href = href; el.target = '_blank'; el.rel = 'noopener noreferrer'; } else el.removeAttribute('href');
    } else if (tag === 'img') {
      const src = safeUrl(el.getAttribute('src') || '', base);
      if (!src || el.getAttribute('width') === '1' || el.getAttribute('height') === '1') { el.remove(); continue; }
      el.src = src;
      el.loading = 'lazy';
      el.decoding = 'async';
      el.referrerPolicy = 'no-referrer';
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
