// 部署前只需要改這個檔案。
// FIREBASE_CONFIG 留空 → 「本機模式」：資料只存在這台裝置，不同步，可先試用介面。
export const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyAPTQvLda3gvcqpdSekR3AVytly9ew8Aak',
  authDomain: 'splitit-59961.firebaseapp.com',
  projectId: 'splitit-59961',
  appId: '1:264638858696:web:0f577cc4356c493852ecfd',
};

// Cloudflare Worker 網址（結尾不要加 /）
export const WORKER_URL = 'https://rss-proxy.YOUR-SUBDOMAIN.workers.dev';
