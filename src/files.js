// Photo file storage kept in Cloudflare's free D1 databases, so no paid storage plan is needed.
//
// Each file is cut into pieces of about 1.5 MB (a D1 row holds at most 2 MB) and stored as base64 text,
// which D1 hands back to the Worker far more cheaply than binary. The list of files lives in the main
// database (DB); the pieces live in up to four extra databases (FILES_1 to FILES_4, 500 MB each on the
// free plan). A new piece goes to the first of them that still has room.
//
// It offers the small part of the R2 bucket interface the site uses: put, get, head, list and delete.

const PIECE = 1_490_000;            // raw bytes per piece; about 1.99 MB once in base64
const ROOM = 440 * 1024 * 1024;     // stop filling a database here, well below the 500 MB free limit
export const MAX_STORES = 4;

const INDEX_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS file_index (key TEXT PRIMARY KEY, size INTEGER NOT NULL, type TEXT NOT NULL DEFAULT '',
    parts TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE TABLE IF NOT EXISTS file_stores (store INTEGER PRIMARY KEY, used INTEGER NOT NULL DEFAULT 0)`,
];
const PIECE_SCHEMA = `CREATE TABLE IF NOT EXISTS pieces (key TEXT NOT NULL, n INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (key, n))`;
export { INDEX_SCHEMA };

const storesOf = (env) => {
  const out = [];
  for (let i = 1; i <= MAX_STORES; i++) if (env[`FILES_${i}`]) out.push({ n: i, db: env[`FILES_${i}`] });
  return out;
};
const ready = new WeakMap();
function storeReady(db) {
  let p = ready.get(db);
  if (!p) { p = db.prepare(PIECE_SCHEMA).run().catch((e) => { ready.delete(db); throw e; }); ready.set(db, p); }
  return p;
}
const isFull = (e) => /SQLITE_FULL|maximum (database|DB) size|exceeded.*size|too big/i.test(String(e?.message || e));
const toB64 = (u8) => (typeof u8.toBase64 === 'function' ? u8.toBase64() : btoa(String.fromCharCode(...u8)));
const fromB64 = (s) => (typeof Uint8Array.fromBase64 === 'function' ? Uint8Array.fromBase64(s) : Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));

async function sha256Hex(chunks) {
  const ds = new crypto.DigestStream('SHA-256');
  const w = ds.getWriter();
  for (const c of chunks) await w.write(c);
  await w.close();
  return [...new Uint8Array(await ds.digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function fileStore(env) {
  const stores = storesOf(env);
  const byNum = new Map(stores.map((s) => [s.n, s.db]));

  async function removeParts(key, parts) {
    const per = new Map();
    for (const [store, bytes] of parts) per.set(store, (per.get(store) || 0) + bytes);
    await Promise.all([...per.keys()].map((s) => byNum.get(s)?.prepare('DELETE FROM pieces WHERE key = ?').bind(key).run()));
    return per;
  }

  const api = {
    /** Stores a stream under key. With sha256, the bytes must match it (checked for files up to 8 MB). */
    async put(key, stream, { sha256, httpMetadata = {} } = {}) {
      if (!stores.length) throw new Error('No photo databases are connected (FILES_1 to FILES_4).');
      const old = await env.DB.prepare('SELECT parts FROM file_index WHERE key = ?').bind(key).first();
      const used = new Map((await env.DB.prepare('SELECT store, used FROM file_stores').all()).results.map((r) => [r.store, r.used]));
      const parts = [], kept = [];
      let size = 0, buf = new Uint8Array(PIECE), fill = 0, at = 0;

      const writePiece = async (bytes) => {
        const data = toB64(bytes);
        while (at < stores.length) {
          const s = stores[at];
          if ((used.get(s.n) || 0) + data.length > ROOM) { at++; continue; }
          await storeReady(s.db);
          try {
            await s.db.prepare('INSERT OR REPLACE INTO pieces(key, n, data) VALUES (?, ?, ?)').bind(key, parts.length, data).run();
          } catch (e) {
            if (!isFull(e)) throw e;
            used.set(s.n, ROOM); at++; continue;
          }
          used.set(s.n, (used.get(s.n) || 0) + data.length);
          parts.push([s.n, data.length]);
          return;
        }
        throw Object.assign(new Error('The photo storage is full. Delete some photos to make room.'), { status: 507 });
      };

      try {
        const reader = stream.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          let chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
          size += chunk.byteLength;
          if (sha256 && size <= 8 * 1024 * 1024) kept.push(chunk.slice());
          while (chunk.byteLength) {
            const take = Math.min(PIECE - fill, chunk.byteLength);
            buf.set(chunk.subarray(0, take), fill); fill += take; chunk = chunk.subarray(take);
            if (fill === PIECE) { await writePiece(buf); buf = new Uint8Array(PIECE); fill = 0; }
          }
        }
        if (fill || !parts.length) await writePiece(buf.subarray(0, fill));
        if (sha256 && size <= 8 * 1024 * 1024 && (await sha256Hex(kept)) !== sha256) {
          throw Object.assign(new Error('The upload did not arrive whole. Please try again.'), { status: 400 });
        }
      } catch (e) {
        // Leave nothing half-written behind.
        await removeParts(key, parts).catch(() => {});
        throw e;
      }

      // Pieces of an older file under the same key, beyond the new length, are no longer needed.
      const oldParts = old ? JSON.parse(old.parts) : [];
      const stale = oldParts.slice(parts.length);
      await Promise.all(stale.map(([s], i) => byNum.get(s)?.prepare('DELETE FROM pieces WHERE key = ? AND n = ?').bind(key, parts.length + i).run()));
      const delta = new Map();
      for (const [s, b] of parts) delta.set(s, (delta.get(s) || 0) + b);
      for (const [s, b] of oldParts) delta.set(s, (delta.get(s) || 0) - b);
      await env.DB.batch([
        env.DB.prepare('INSERT OR REPLACE INTO file_index(key, size, type, parts) VALUES (?, ?, ?, ?)').bind(key, size, httpMetadata.contentType || '', JSON.stringify(parts)),
        ...[...delta].filter(([, b]) => b).map(([s, b]) => env.DB.prepare(
          'INSERT INTO file_stores(store, used) VALUES (?1, MAX(?2, 0)) ON CONFLICT(store) DO UPDATE SET used = MAX(used + ?2, 0)').bind(s, b)),
      ]);
      return { key, size };
    },

    async head(key) {
      const r = await env.DB.prepare('SELECT size, type FROM file_index WHERE key = ?').bind(key).first();
      return r ? { key, size: r.size, httpMetadata: { contentType: r.type } } : null;
    },

    /** Returns the file as a stream that reads one piece at a time. */
    async get(key) {
      const r = await env.DB.prepare('SELECT size, type, parts FROM file_index WHERE key = ?').bind(key).first();
      if (!r) return null;
      const parts = JSON.parse(r.parts);
      let n = 0;
      const body = new ReadableStream({
        async pull(ctrl) {
          if (n >= parts.length) { ctrl.close(); return; }
          const [s] = parts[n];
          const row = await byNum.get(s)?.prepare('SELECT data FROM pieces WHERE key = ? AND n = ?').bind(key, n).first();
          if (!row) { ctrl.error(new Error('A piece of this file is missing.')); return; }
          ctrl.enqueue(fromB64(row.data));
          n++;
        },
      }, { highWaterMark: 0 });
      return { key, size: r.size, httpMetadata: { contentType: r.type }, body };
    },

    async list({ prefix = '' } = {}) {
      const like = prefix.replace(/[\\%_]/g, (c) => `\\${c}`) + '%';
      const rows = (await env.DB.prepare("SELECT key, size FROM file_index WHERE key LIKE ? ESCAPE '\\'").bind(like).all()).results;
      return { objects: rows.map((x) => ({ key: x.key, size: x.size })), truncated: false };
    },

    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const key of list) {
        const r = await env.DB.prepare('SELECT parts FROM file_index WHERE key = ?').bind(key).first();
        if (!r) continue;
        const per = await removeParts(key, JSON.parse(r.parts));
        await env.DB.batch([
          env.DB.prepare('DELETE FROM file_index WHERE key = ?').bind(key),
          ...[...per].map(([s, b]) => env.DB.prepare('UPDATE file_stores SET used = MAX(used - ?, 0) WHERE store = ?').bind(b, s)),
        ]);
      }
    },

    /** How full the photo storage is, for the admin. */
    async usage() {
      const rows = (await env.DB.prepare('SELECT store, used FROM file_stores').all()).results;
      const used = rows.filter((r) => byNum.has(r.store)).reduce((s, r) => s + r.used, 0);
      return { used_bytes: Math.round(used * 0.75), room_bytes: Math.round(stores.length * ROOM * 0.75) };
    },
  };
  return api;
}
