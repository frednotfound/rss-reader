import { WORKER_URL } from './config.js';

export async function hashId(s) {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].slice(0, 10).map(x => x.toString(16).padStart(2, '0')).join('');
}

export async function proxyFetch(url, endpoint = 'fetch') {
  const r = await fetch(`${WORKER_URL.replace(/\/+$/, '')}/${endpoint}?url=${encodeURIComponent(url)}`, { signal: AbortSignal.timeout(20000) })
    .catch(() => { throw new Error('連不上伺服器，請檢查網路後再試一次'); });
  if (!r.ok) throw new Error((await r.text()).slice(0, 120) || `HTTP ${r.status}`);
  return r;
}

// Worker 不轉碼；在瀏覽器依 header / XML 宣告 / meta 判斷編碼，Big5 等舊站才不會亂碼
export async function decodeBody(res) {
  const buf = await res.arrayBuffer();
  const head = new TextDecoder('latin1').decode(buf.slice(0, 2048));
  const cs = (res.headers.get('content-type') || '').match(/charset=["']?([\w-]+)/i)?.[1]
    || head.match(/<\?xml[^>]+encoding=["']([\w-]+)/i)?.[1]
    || head.match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1]
    || 'utf-8';
  try { return new TextDecoder(cs).decode(buf); } catch { return new TextDecoder().decode(buf); }
}

export const discover = async url => (await (await proxyFetch(url, 'discover')).json()).feeds;

const kid = (el, ...names) => {
  for (const n of names) for (const c of el.children) if (c.localName === n) return c;
  return null;
};
const txt = (el, ...names) => kid(el, ...names)?.textContent.trim() || '';
const abs = (u, base) => { try { return new URL(u, base).href; } catch { return ''; } };

export function stripTags(html) {
  if (!/[<&]/.test(html)) return html.replace(/\s+/g, ' ').trim();
  return (new DOMParser().parseFromString(html, 'text/html').body.textContent || '').replace(/\s+/g, ' ').trim();
}

// RSS 的 <link> 可能混著空的 atom:link，取第一個有文字的
const rssLink = (el, base) => abs([...el.children].find(c => c.localName === 'link' && c.textContent.trim())?.textContent.trim() || '', base);

function atomLink(el, base) {
  const links = [...el.children].filter(c => c.localName === 'link');
  const l = links.find(x => (x.getAttribute('rel') || 'alternate') === 'alternate') || links[0];
  return l ? abs(l.getAttribute('href') || '', base) : '';
}

function rawContent(el) {
  if (!el) return '';
  return el.getAttribute('type') === 'xhtml' ? el.innerHTML : el.textContent;
}

function findImage(item, html) {
  for (const c of item.children) {
    const url = c.getAttribute('url');
    if (!url) continue;
    if (c.localName === 'thumbnail') return url;
    if (c.localName === 'content' && (c.getAttribute('medium') === 'image' || /^image\//.test(c.getAttribute('type') || ''))) return url;
    if (c.localName === 'enclosure' && /^image\//.test(c.getAttribute('type') || '')) return url;
  }
  return html.match(/<img[^>]+src=["']([^"']+)/i)?.[1] || '';
}

export async function parseFeed(xml, feedUrl, feedId) {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('不是有效的 RSS/Atom');
  const root = doc.documentElement;
  const atom = root.localName === 'feed';
  const ch = atom ? root : (kid(root, 'channel') || root);
  const siteUrl = atom ? atomLink(ch, feedUrl) : rssLink(ch, feedUrl);
  const nodes = atom ? [...root.children].filter(c => c.localName === 'entry') : [...root.getElementsByTagNameNS('*', 'item')];
  const now = Date.now();
  const linkOf = it => (atom ? atomLink(it, feedUrl) : rssLink(it, feedUrl));
  const byLink = Map.groupBy(nodes, linkOf); // Podcast 常讓每一集連到同一頁，這時改用 guid 區分

  const items = await Promise.all(nodes.map(async (it, i) => {
    const guid = txt(it, 'guid', 'id');
    const own = linkOf(it), link = own || (/^https?:/.test(guid) ? guid : '');
    // RSS 的 media:content 也叫 content，只有 Atom 才把 <content> 當內文
    const content = rawContent(kid(it, 'encoded')) || (atom ? rawContent(kid(it, 'content')) : '')
      || rawContent(kid(it, 'description', 'summary'));
    const summarySrc = rawContent(kid(it, 'description', 'summary')) || content;
    const date = Date.parse(txt(it, 'pubDate', 'published', 'updated', 'date', 'issued', 'modified'));
    const authorEl = kid(it, 'creator', 'author');
    const title = stripTags(txt(it, 'title')) || '（無標題）';
    return {
      id: await hashId((byLink.get(own).length === 1 || !guid) && link || guid || title + i),
      feedId,
      title,
      link,
      published: Math.min(Number.isNaN(date) ? now : date, now),
      summary: stripTags(summarySrc).slice(0, 220),
      author: authorEl ? (txt(authorEl, 'name') || authorEl.textContent.trim()) : '',
      image: abs(findImage(it, content), link || feedUrl),
      content,
    };
  }));
  return { title: stripTags(txt(ch, 'title')), siteUrl, items };
}

export function parseOPML(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  const body = doc.querySelector('body');
  if (!body) throw new Error('不是有效的 OPML 檔');
  const out = [];
  const walk = (node, folder) => {
    for (const o of node.children) {
      if (o.localName !== 'outline') continue;
      const name = o.getAttribute('title') || o.getAttribute('text') || '';
      const url = o.getAttribute('xmlUrl');
      if (url) out.push({ url, title: name, siteUrl: o.getAttribute('htmlUrl') || '', folder });
      else walk(o, name || folder);
    }
  };
  walk(body, '');
  return out;
}

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function buildOPML(feeds) {
  const line = f => `<outline type="rss" text="${esc(f.title)}" title="${esc(f.title)}" xmlUrl="${esc(f.url)}" htmlUrl="${esc(f.siteUrl || '')}"/>`;
  const groups = Map.groupBy(feeds, f => f.folder || '');
  const body = [...groups].map(([folder, list]) => folder
    ? `<outline text="${esc(folder)}" title="${esc(folder)}">\n${list.map(f => '  ' + line(f)).join('\n')}\n</outline>`
    : list.map(line).join('\n')).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0">\n<head><title>RSS 訂閱</title></head>\n<body>\n${body}\n</body>\n</opml>\n`;
}
