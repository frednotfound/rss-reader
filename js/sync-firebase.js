// Firestore 只存輕量狀態：訂閱源、已讀／星號、過濾規則。
// 已讀狀態依文章 ID 前兩碼分進 256 個文件（users/{uid}/states/{xx}），
// 冷啟動最多讀 256 份文件，不會隨文章數成長而耗盡每日讀取額度。
import { FIREBASE_CONFIG } from './config.js';
import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js';
import { getAuth, GoogleAuthProvider, signInWithPopup, signInWithRedirect, onAuthStateChanged, signOut }
  from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js';
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager, collection, doc, onSnapshot,
  setDoc, deleteDoc, writeBatch, deleteField } from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js';

const app = initializeApp(FIREBASE_CONFIG);
const auth = getAuth(app);
const db = initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
let uid, unsubs = [];

export const onUser = cb => onAuthStateChanged(auth, u => { uid = u?.uid; cb(u && { uid: u.uid, email: u.email }); });

export async function login() {
  const p = new GoogleAuthProvider();
  try { await signInWithPopup(auth, p); } catch (e) {
    if (['auth/popup-blocked', 'auth/operation-not-supported-in-this-environment'].includes(e.code)) return signInWithRedirect(auth, p);
    if (e.code !== 'auth/popup-closed-by-user' && e.code !== 'auth/cancelled-popup-request') throw e;
  }
}

export const logout = () => { stopWatch(); return signOut(auth); };

const col = name => collection(db, 'users', uid, name);

export function watch(h) {
  stopWatch();
  unsubs = [
    onSnapshot(col('feeds'), s => h.feeds(s.docs.map(d => ({ ...d.data(), id: d.id }))), h.error),
    onSnapshot(col('states'), s => h.states(s.docChanges().map(c => [c.doc.id, c.type === 'removed' ? null : c.doc.data()])), h.error),
    onSnapshot(doc(db, 'users', uid, 'meta', 'rules'), s => h.rules(s.data()?.list || []), h.error),
  ];
}

export function stopWatch() { unsubs.forEach(u => u()); unsubs = []; }

export const saveFeed = f => { const { id, ...data } = f; return setDoc(doc(col('feeds'), id), data, { merge: true }); };
export const deleteFeed = id => deleteDoc(doc(col('feeds'), id));
export const saveRules = list => setDoc(doc(db, 'users', uid, 'meta', 'rules'), { list });

// entries: [[articleId, {r, s, ...} | null]]；null 代表刪除該筆
export function setStates(entries) {
  const byBucket = new Map();
  for (const [id, v] of entries) {
    const b = id.slice(0, 2);
    if (!byBucket.has(b)) byBucket.set(b, {});
    byBucket.get(b)[id] = v === null ? deleteField() : v;
  }
  const batch = writeBatch(db);
  for (const [b, data] of byBucket) batch.set(doc(col('states'), b), data, { merge: true });
  return batch.commit();
}
