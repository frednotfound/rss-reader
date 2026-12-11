// 部署前只需要改這個檔案。
// FIREBASE_CONFIG 留空 → 「本機模式」：資料只存在這台裝置，不同步，可先試用介面。
export const FIREBASE_CONFIG = {
  apiKey: '',
  authDomain: '',
  projectId: '',
  appId: '',
};

// Cloudflare Worker 網址（結尾不要加 /）
export const WORKER_URL = 'https://rss-proxy.YOUR-SUBDOMAIN.workers.dev';
