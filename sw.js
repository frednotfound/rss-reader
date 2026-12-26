// 修改前端檔案後把版本號 +1，使用者下次開啟就會更新
const VERSION = 'v5';
const SHELL = `rss-shell-${VERSION}`, CDN = 'rss-cdn';
const FILES = ['./', 'index.html', 'css/app.css', 'js/app.js', 'js/config.js', 'js/db.js', 'js/feeds.js',
  'js/reader.js', 'js/sync-firebase.js', 'js/sync-local.js', 'manifest.webmanifest', 'icons/icon-192.png'];
const CDN_HOSTS = ['www.gstatic.com', 'cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => /^(rss-|shell-v|cdn$)/.test(k) && k !== SHELL && k !== CDN).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// 先回快取、背景更新：離線可開、開啟零等待
// GitHub Pages 會讓瀏覽器快取 10 分鐘，同源檔案用 no-cache 向伺服器確認，更新才不會卡住
function staleWhileRevalidate(req, cacheName, key = req, init) {
  return caches.open(cacheName).then(async cache => {
    const hit = await cache.match(key, { ignoreSearch: true });
    const net = fetch(req, init).then(res => {
      if (res.ok) cache.put(key, res.clone());
      return res;
    });
    if (!hit) return net;
    net.catch(() => {}); // 離線時背景更新失敗是預期的
    return hit;
  });
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === location.origin) {
    e.respondWith(staleWhileRevalidate(req, SHELL, req.mode === 'navigate' ? 'index.html' : req, { cache: 'no-cache' }));
  } else if (CDN_HOSTS.includes(url.hostname)) {
    e.respondWith(staleWhileRevalidate(req, CDN));
  }
  // 其餘（Worker、Firestore）直接走網路：文章資料已存在 IndexedDB
});
