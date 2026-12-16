// IndexedDB：文章清單（articles）、RSS 內文（bodies）、擷取的全文（fulltext）只存在本機。
let dbp;
const open = () => (dbp ??= new Promise((res, rej) => {
  const r = indexedDB.open('rss-reader', 1);
  r.onupgradeneeded = () => {
    const d = r.result;
    d.createObjectStore('articles', { keyPath: 'id' }).createIndex('feed', 'feedId');
    d.createObjectStore('bodies');
    d.createObjectStore('fulltext');
  };
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
}));

async function run(stores, mode, fn) {
  const d = await open();
  return new Promise((res, rej) => {
    const t = d.transaction(stores, mode);
    const out = fn(t);
    t.oncomplete = () => res(out instanceof IDBRequest ? out.result : out);
    t.onerror = t.onabort = () => rej(t.error);
  });
}

export const allArticles = () => run('articles', 'readonly', t => t.objectStore('articles').getAll());
export const getBody = id => run('bodies', 'readonly', t => t.objectStore('bodies').get(id));
export const getFull = id => run('fulltext', 'readonly', t => t.objectStore('fulltext').get(id));
export const putFull = (id, html) => run('fulltext', 'readwrite', t => { t.objectStore('fulltext').put(html, id); });

// 文章 meta 與內文分開存：啟動時只載入 meta，記憶體不會隨內文長度膨脹
export const putArticles = items => run(['articles', 'bodies'], 'readwrite', t => {
  const a = t.objectStore('articles'), b = t.objectStore('bodies');
  for (const { content, ...meta } of items) { a.put(meta); b.put(content || '', meta.id); }
});

export const deleteArticles = ids => run(['articles', 'bodies', 'fulltext'], 'readwrite', t => {
  for (const s of ['articles', 'bodies', 'fulltext']) {
    const store = t.objectStore(s);
    for (const id of ids) store.delete(id);
  }
  const full = t.objectStore('fulltext');
  for (const id of ids) full.delete(`orig:${id}`); // 作者原樣式快取
});
