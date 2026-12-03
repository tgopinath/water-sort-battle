// Document store with two backends:
//  - Firestore (firebase-admin) in production: FIREBASE_SERVICE_ACCOUNT env (JSON or base64) or
//    ./firebase-service-account.json locally.
//  - In-memory, for tests and zero-setup local dev (WSB_STORE=memory, or no credentials found).
// Paths are 'collection/doc' strings. Transactions buffer writes until commit, so code may read
// after writing (Firestore requires every read before any write inside a transaction).
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const P = 'wsb_'; // collection prefix: the Firebase project is shared with other apps

function credentials() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (raw) return JSON.parse(raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString());
  const file = process.env.FIREBASE_KEY_FILE || join(ROOT, 'firebase-service-account.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
}

// ---------- Firestore backend ----------
async function firestoreStore(key) {
  const { initializeApp, cert, getApps } = await import('firebase-admin/app');
  const { getFirestore } = await import('firebase-admin/firestore');
  const { getAuth } = await import('firebase-admin/auth');
  const app = getApps()[0] || initializeApp({ credential: cert(key), projectId: key.project_id });
  const fs = getFirestore(app);
  try { fs.settings({ ignoreUndefinedProperties: true }); } catch {}
  const ref = (path) => fs.doc(path);
  const snapData = (s) => (s.exists ? s.data() : null);
  function build(q, { where = [], orderBy, limit, startAt, endAt } = {}) {
    for (const [f, op, v] of where) q = q.where(f, op, v);
    if (orderBy) q = q.orderBy(orderBy[0], orderBy[1] || 'asc');
    if (startAt !== undefined) q = q.startAt(startAt);
    if (endAt !== undefined) q = q.endAt(endAt);
    if (limit) q = q.limit(limit);
    return q;
  }
  return {
    kind: 'firestore', projectId: key.project_id, auth: getAuth(app),
    get: async (path) => snapData(await ref(path).get()),
    getMany: async (paths) => (paths.length ? (await fs.getAll(...paths.map(ref))).map(snapData) : []),
    set: (path, data, merge = false) => ref(path).set(data, { merge }),
    del: (path) => ref(path).delete(),
    add: async (coll, data) => (await fs.collection(coll).add(data)).id,
    query: async (coll, opts) => (await build(fs.collection(coll), opts).get()).docs.map((d) => ({ id: d.id, ...d.data() })),
    count: async (coll, opts) => (await build(fs.collection(coll), opts).count().get()).data().count,
    batch: async (ops) => {
      for (let i = 0; i < ops.length; i += 400) {
        const b = fs.batch();
        for (const o of ops.slice(i, i + 400)) o.del ? b.delete(ref(o.path)) : b.set(ref(o.path), o.data, { merge: !!o.merge });
        await b.commit();
      }
    },
    tx: (fn) => fs.runTransaction(async (t) => {
      const writes = new Map();
      const api = {
        get: async (path) => { if (writes.has(path)) return writes.get(path).data; return snapData(await t.get(ref(path))); },
        set: (path, data) => writes.set(path, { data }),
        del: (path) => writes.set(path, { data: null, del: true }),
      };
      const out = await fn(api);
      for (const [path, w] of writes) w.del ? t.delete(ref(path)) : t.set(ref(path), w.data);
      return out;
    }, { maxAttempts: 8 }),
  };
}

// ---------- in-memory backend ----------
function memoryStore() {
  const docs = new Map(); // path -> data
  let chain = Promise.resolve();
  let autoId = 0;
  const clone = (v) => (v == null ? null : structuredClone(v));
  const field = (obj, f) => f.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
  const cmp = (a, b) => (a === b ? 0 : a === undefined ? 1 : b === undefined ? -1 : a < b ? -1 : 1);
  function rows(coll, { where = [], orderBy, limit, startAt, endAt } = {}) {
    let out = [];
    for (const [path, data] of docs) {
      const i = path.lastIndexOf('/');
      if (path.slice(0, i) !== coll) continue;
      out.push({ id: path.slice(i + 1), ...clone(data) });
    }
    for (const [f, op, v] of where) {
      out = out.filter((r) => {
        const x = field(r, f);
        switch (op) {
          case '==': return x === v; case '!=': return x !== v && x !== undefined;
          case '>': return x > v; case '>=': return x >= v; case '<': return x < v; case '<=': return x <= v;
          case 'array-contains': return Array.isArray(x) && x.includes(v);
          case 'in': return v.includes(x);
          default: throw new Error('op ' + op);
        }
      });
    }
    if (orderBy) {
      out = out.filter((r) => field(r, orderBy[0]) !== undefined);
      out.sort((a, b) => cmp(field(a, orderBy[0]), field(b, orderBy[0])) * (orderBy[1] === 'desc' ? -1 : 1));
      if (startAt !== undefined) out = out.filter((r) => field(r, orderBy[0]) >= startAt);
      if (endAt !== undefined) out = out.filter((r) => field(r, orderBy[0]) <= endAt);
    }
    return limit ? out.slice(0, limit) : out;
  }
  const setDoc = (path, data, merge) => docs.set(path, merge ? { ...(docs.get(path) || {}), ...clone(data) } : clone(data));
  return {
    kind: 'memory', projectId: 'memory', auth: null,
    get: async (path) => clone(docs.get(path)),
    getMany: async (paths) => paths.map((p) => clone(docs.get(p))),
    set: async (path, data, merge = false) => setDoc(path, data, merge),
    del: async (path) => docs.delete(path),
    add: async (coll, data) => { const id = 'm' + (++autoId).toString(36) + Date.now().toString(36); docs.set(`${coll}/${id}`, clone(data)); return id; },
    query: async (coll, opts) => rows(coll, opts),
    count: async (coll, opts) => rows(coll, opts).length,
    batch: async (ops) => { for (const o of ops) o.del ? docs.delete(o.path) : setDoc(o.path, o.data, o.merge); },
    tx: (fn) => {
      const run = chain.then(async () => {
        const writes = new Map();
        const api = {
          get: async (path) => (writes.has(path) ? clone(writes.get(path).data) : clone(docs.get(path))),
          set: (path, data) => writes.set(path, { data: clone(data) }),
          del: (path) => writes.set(path, { data: null, del: true }),
        };
        const out = await fn(api);
        for (const [path, w] of writes) w.del ? docs.delete(path) : docs.set(path, w.data);
        return out;
      });
      chain = run.catch(() => {});
      return run;
    },
    _docs: docs,
  };
}

let cached = null;
export function openStore() {
  if (!cached) {
    cached = (async () => {
      if (process.env.WSB_STORE === 'memory') return memoryStore();
      const key = credentials();
      return key ? firestoreStore(key) : memoryStore();
    })();
    cached.catch(() => { cached = null; });
  }
  return cached;
}
export function resetStore() { cached = null; }
