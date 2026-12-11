# 閱讀：個人 RSS 閱讀器

純前端 PWA ＋ Cloudflare Worker ＋ Firebase Firestore ＋ IndexedDB。全部在免費額度內運作，不需要自己的主機。

## 檔案結構

```
rss-reader/
├─ index.html              介面骨架與圖示
├─ css/app.css             所有樣式（三套主題色在最上面的 :root）
├─ js/
│  ├─ config.js            ← 部署時唯一要改的檔案
│  ├─ app.js               狀態、列表、閱讀、快捷鍵、手勢
│  ├─ feeds.js             RSS/Atom 解析、OPML、編碼判斷
│  ├─ reader.js            HTML 淨化、全文擷取（Readability）、Markdown 匯出
│  ├─ db.js                IndexedDB（文章與全文快取）
│  ├─ sync-firebase.js     Firestore 同步與 Google 登入
│  └─ sync-local.js        本機模式（config 沒填 Firebase 時自動使用）
├─ sw.js                   Service Worker（離線與更新）
├─ manifest.webmanifest    PWA 設定
├─ icons/                  App 圖示
├─ worker/worker.js        Cloudflare Worker（另外部署，不用放上 GitHub Pages）
└─ firestore.rules         Firestore 安全規則
```

## 資料放在哪裡

| 資料 | 位置 | 說明 |
| :--- | :--- | :--- |
| 訂閱源、資料夾、過濾規則 | Firestore | 跨裝置即時同步 |
| 已讀／星號 | Firestore | 依文章網址雜湊分成最多 256 份文件，冷啟動最多讀 256 次 |
| 文章列表、內文、擷取的全文 | 各裝置 IndexedDB | 切換零延遲、可離線閱讀 |
| 主題、字體、字級 | 各裝置 localStorage | 手機和電腦可以各自設定 |

超過 30 天的文章預設視為已讀，所以每週會自動清掉 60 天前的已讀紀錄，Firestore 不會無限長大。

---

## 部署步驟

### 1. Firebase（你已經有專案）

1. [Firebase Console](https://console.firebase.google.com/) → 選你的專案 → 齒輪「專案設定」→「一般」→ 最下方「你的應用程式」。
   沒有網頁應用程式的話按 `</>` 新增一個，把 `apiKey`、`authDomain`、`projectId`、`appId` 四個值貼進 `js/config.js`。
2. 左側「Authentication」→「Sign-in method」→ 啟用 **Google**。
3. 同一頁「設定」→「授權網域」→ 新增 `frednotfound.github.io`。
4. 左側「Firestore Database」→ 還沒建立的話按「建立資料庫」（位置選 `asia-east1` 台灣）。
5. 「規則」分頁 → 貼上 `firestore.rules` 的內容 →「發布」。

> ⚠️ **同一個專案若已經有其他網頁在用 Firestore（例如分帳網頁）**，不要整份覆蓋，否則那個網頁會壞掉。
> 只要把 `match /users/{uid}/{document=**} { ... }` 這一段**加進**原本規則的 `match /databases/{database}/documents { }` 裡面即可。

### 2. Cloudflare Worker

1. 註冊 / 登入 [Cloudflare](https://dash.cloudflare.com/)（免費方案即可）。
2. 左側「Workers & Pages」→「建立」→「建立 Worker」→ 名稱填 `rss-proxy` →「部署」。
3. 按「編輯程式碼」→ 刪掉預設內容，貼上 `worker/worker.js` 全文 →「部署」。
4. 回到這個 Worker →「設定」→「變數和密碼」→ 新增：
   - 名稱 `ALLOWED_ORIGINS`
   - 值 `https://frednotfound.github.io`
5. 複製 Worker 網址（例如 `https://rss-proxy.xxx.workers.dev`），貼到 `js/config.js` 的 `WORKER_URL`（結尾不要有 `/`）。

### 3. GitHub Pages

1. 建立 repo `rss-reader`，上傳整個資料夾（`worker/` 一起上傳也沒關係）。
2. repo「Settings」→「Pages」→ Source 選「Deploy from a branch」→ `main` / `(root)` →「Save」。
3. 約一分鐘後打開 `https://frednotfound.github.io/rss-reader/`，用 Google 登入。

### 4. 安裝到手機

- **iPhone**：用 Safari 開網址 → 分享 →「加入主畫面」→ 從主畫面圖示打開後再登入一次。
- **Android**：用 Chrome 開網址 → 選單 →「安裝應用程式」。

---

## 日常維護

- **修改前端後**：把 `sw.js` 第一行的 `VERSION` 改成 `'v2'`、`'v3'`…，使用者下次開啟就會拿到新版。
- **本機測試**：在資料夾裡執行 `python3 -m http.server 8000`，開 `http://localhost:8000`（Worker 已允許 localhost；Firebase 預設也允許 localhost 登入）。
- **先試介面**：`config.js` 的 Firebase 欄位留空就是「本機模式」，資料只存在那台裝置、不同步。

## 常見微調位置

| 想改 | 位置 |
| :--- | :--- |
| 主題顏色 | `css/app.css` 最上方三組 `--bg`、`--fg`、`--accent` |
| 閱讀字體順序 | `css/app.css` 的 `--serif`、`--sans` |
| 欄寬 | `css/app.css` 的 `--side`（側欄）、`--list`（列表）、`.prose` 的 `max-width` |
| 幾天前的文章預設已讀 | `js/app.js` 的 `UNREAD_WINDOW` |
| 每個訂閱源保留幾篇 | `js/app.js` 的 `PER_FEED` |
| 快捷鍵 | `js/app.js` 的 `KEYS` |

## 免費額度估算

| 服務 | 免費額度 | 一般使用（100 個訂閱源、每天開 10 次） |
| :--- | :--- | :--- |
| Cloudflare Worker | 每天 10 萬次請求 | 約 1,000–1,500 次 |
| Firestore 讀取 | 每天 5 萬次 | 冷啟動最多約 360 次 × 次數，通常數千次 |
| Firestore 寫入 | 每天 2 萬次 | 每讀一篇 1 次 |

## 已知限制

- **iPhone 主畫面版登入**：使用彈出視窗登入。若 iOS 版本擋住彈窗，會自動改用整頁跳轉；仍失敗時請回報 iOS 版本。
- **全文擷取**：需要登入或有反爬蟲保護的網站（例如部分付費媒體、Cloudflare 驗證頁）擷取不到，會自動退回 RSS 內文。
- **Worker 來源限制**：只能擋掉一般瀏覽器濫用；有心人仍可偽造來源標頭。免費方案超量只會暫停服務，不會扣款。
