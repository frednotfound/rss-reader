// Cloudflare Worker：CORS 代理 + Feed 自動偵測。
// 解析 XML 與 Readability 擷取都在瀏覽器端完成（瀏覽器有 DOM 與完整編碼支援），
// 所以這支 Worker 不需要任何 npm 套件，可直接貼進 Cloudflare 後台。
//
// 環境變數 ALLOWED_ORIGINS：允許的來源，逗號分隔，例如 https://frednotfound.github.io

const UA = 'Mozilla/5.0 (compatible; PersonalRSSReader/1.0; +https://github.com/frednotfound/rss-reader)';
const MAX_BYTES = 8 * 1024 * 1024;
const GUESSES = ['/feed', '/rss', '/feed.xml', '/rss.xml', '/atom.xml', '/index.xml', '/feeds/posts/default'];

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    const ok = allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
    const cors = { 'Access-Control-Allow-Origin': ok ? origin : 'null', 'Access-Control-Expose-Headers': 'X-Final-URL', Vary: 'Origin' };

    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...cors, 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Max-Age': '86400' } });
    }
    if (!ok) return text('Forbidden origin', 403, cors);
    if (req.method !== 'GET') return text('Method not allowed', 405, cors);

    const { pathname, searchParams } = new URL(req.url);
    const target = checkUrl(searchParams.get('url'));
    if (!target) return text('網址無效', 400, cors);

    try {
      if (pathname === '/fetch') return await proxy(target, cors);
      if (pathname === '/discover') return json({ feeds: await discover(target) }, cors);
      return text('Not found', 404, cors);
    } catch (e) {
      return text(`抓取失敗：${e.message}`, 502, cors);
    }
  },
};

function checkUrl(raw) {
  try {
    const u = new URL(raw);
    if (!/^https?:$/.test(u.protocol)) return null;
    // 擋掉內網位址，避免被當成探測內部網路的跳板
    if (/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.|\[)/i.test(u.hostname)) return null;
    return u.href;
  } catch { return null; }
}

const text = (body, status, headers) => new Response(body, { status, headers: { ...headers, 'Content-Type': 'text/plain; charset=utf-8' } });
const json = (data, headers) => new Response(JSON.stringify(data), { headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' } });

function get(url) {
  return fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, text/html;q=0.9, */*;q=0.8' },
    redirect: 'follow',
    cf: { cacheTtl: 600, cacheEverything: true }, // 同一網址 10 分鐘內走 Cloudflare 快取
  });
}

async function proxy(url, cors) {
  const r = await get(url);
  if (!r.ok) return text(`來源網站回應 ${r.status}`, 502, cors);
  if (+(r.headers.get('content-length') || 0) > MAX_BYTES) return text('檔案太大', 413, cors);
  return new Response(r.body, {
    headers: { ...cors, 'Content-Type': r.headers.get('content-type') || 'application/octet-stream', 'X-Final-URL': r.url },
  });
}

// 只讀前 512 KB 就足夠判斷，避免下載整個大頁面
async function head(r, limit = 512 * 1024) {
  const reader = r.body.getReader(), chunks = [];
  let size = 0;
  while (size < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  reader.cancel().catch(() => {});
  return new TextDecoder().decode(concat(chunks));
}
function concat(chunks) {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

const isFeed = (body, type) => /(rss|atom)\+xml|\/xml/i.test(type) && /<(rss|feed|rdf:RDF)[\s>]/i.test(body)
  || /^\s*(<\?xml[^>]*>\s*)?(<\?xml-stylesheet[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<(rss|feed|rdf:RDF)[\s>]/i.test(body);
// 非 UTF-8 網站的標題會變亂碼，留空讓前端抓取後用正確編碼補上
const titleOf = body => {
  const t = decode(body.match(/<title[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i)?.[1] || '').trim();
  return t.includes('\uFFFD') ? '' : t;
};
const decode = s => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");

function attrs(tag) {
  const out = {};
  for (const m of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) out[m[1].toLowerCase()] = decode(m[2] ?? m[3] ?? m[4]);
  return out;
}

async function discover(url) {
  const r = await get(url);
  if (!r.ok) throw new Error(`來源網站回應 ${r.status}`);
  const body = await head(r);
  if (isFeed(body, r.headers.get('content-type') || '')) return [{ url: r.url, title: titleOf(body) }];

  const found = [];
  for (const [tag] of body.matchAll(/<link\b[^>]*>/gi)) {
    const a = attrs(tag);
    if (/\balternate\b/i.test(a.rel || '') && /(rss|atom|rdf)\+xml/i.test(a.type || '') && a.href) {
      const href = new URL(a.href, r.url).href;
      if (!found.some(f => f.url === href)) found.push({ url: href, title: a.title || titleOf(body) });
    }
  }
  if (found.length) return found;

  // 頁面沒有宣告時，試常見路徑
  const base = new URL(r.url).origin;
  const tries = await Promise.all(GUESSES.map(async p => {
    try {
      const g = await get(base + p);
      if (!g.ok) return null;
      const b = await head(g, 64 * 1024);
      return isFeed(b, g.headers.get('content-type') || '') ? { url: g.url, title: titleOf(b) } : null;
    } catch { return null; }
  }));
  return [...new Map(tries.filter(Boolean).map(f => [f.url, f])).values()];
}
