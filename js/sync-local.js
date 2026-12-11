// 本機模式：未設定 Firebase 時使用，介面與 sync-firebase.js 相同，資料只存在 localStorage。
const KEY = 'rss-local-sync';
const data = (() => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } })();
data.feeds ??= {}; data.states ??= {}; data.rules ??= [];
let h;
const save = () => localStorage.setItem(KEY, JSON.stringify(data));
const emitFeeds = () => h?.feeds(Object.entries(data.feeds).map(([id, f]) => ({ ...f, id })));

export const onUser = cb => queueMicrotask(() => cb({ uid: 'local', email: '本機模式（未同步）' }));
export const login = async () => {};
export const logout = async () => {};

export function watch(handlers) {
  h = handlers;
  emitFeeds();
  h.states(Object.entries(data.states).map(([b, v]) => [b, v]));
  h.rules(data.rules);
}
export const stopWatch = () => { h = null; };

export async function saveFeed({ id, ...f }) { data.feeds[id] = { ...data.feeds[id], ...f }; save(); emitFeeds(); }
export async function deleteFeed(id) { delete data.feeds[id]; save(); emitFeeds(); }
export async function saveRules(list) { data.rules = list; save(); h?.rules(list); }

export async function setStates(entries) {
  const changed = new Set();
  for (const [id, v] of entries) {
    const b = id.slice(0, 2);
    const bucket = data.states[b] ??= {};
    if (v === null) delete bucket[id]; else bucket[id] = { ...bucket[id], ...v };
    changed.add(b);
  }
  save();
  h?.states([...changed].map(b => [b, data.states[b]]));
}
