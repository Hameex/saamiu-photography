// Database helpers for Cloudflare D1, plus the site's default text.
import { INDEX_SCHEMA } from './files.js';
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS photos (
    id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE, original_name TEXT NOT NULL, original_key TEXT NOT NULL,
    format TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL, bytes INTEGER NOT NULL, hash TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '#d8d8d8', lqip TEXT NOT NULL DEFAULT '', alt TEXT NOT NULL DEFAULT '', caption TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'uploading', error TEXT NOT NULL DEFAULT '', variants TEXT NOT NULL DEFAULT '[]', pending TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE INDEX IF NOT EXISTS photos_hash ON photos(hash)`,
  `CREATE TABLE IF NOT EXISTS galleries (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'gallery', slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '', cover_photo_id INTEGER REFERENCES photos(id) ON DELETE SET NULL,
    published INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE TABLE IF NOT EXISTS gallery_photos (
    gallery_id INTEGER NOT NULL REFERENCES galleries(id) ON DELETE CASCADE,
    photo_id INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    position INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (gallery_id, photo_id))`,
  `CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, pass_hash TEXT NOT NULL,
    totp_secret TEXT NOT NULL DEFAULT '', totp_enabled INTEGER NOT NULL DEFAULT 0, totp_last_step INTEGER NOT NULL DEFAULT 0,
    failed_count INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0, last_login TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE TABLE IF NOT EXISTS sessions (
    id_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, csrf TEXT NOT NULL,
    stage TEXT NOT NULL DEFAULT 'full', created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL,
    ip TEXT NOT NULL DEFAULT '', ua TEXT NOT NULL DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS enquiries (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT '', event_date TEXT NOT NULL DEFAULT '', place TEXT NOT NULL DEFAULT '', message TEXT NOT NULL DEFAULT '',
    is_read INTEGER NOT NULL DEFAULT 0, ip TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY, user_id INTEGER, action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
    ip TEXT NOT NULL DEFAULT '', at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE TABLE IF NOT EXISTS rate_limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, reset_at INTEGER NOT NULL)`,
  `INSERT OR IGNORE INTO galleries(kind, slug, title, published) VALUES ('home', 'home', 'Home page', 1)`,
  `INSERT OR IGNORE INTO settings(key, value) VALUES ('_version', '1')`,
  ...INDEX_SCHEMA,
  `INSERT OR REPLACE INTO settings(key, value) VALUES ('_schema', '2')`,
];

const nul = (a) => a.map((x) => (x === undefined ? null : x));
export const one = (env, sql, ...args) => env.DB.prepare(sql).bind(...nul(args)).first();
export const all = async (env, sql, ...args) => (await env.DB.prepare(sql).bind(...nul(args)).all()).results;
export const run = (env, sql, ...args) => env.DB.prepare(sql).bind(...nul(args)).run();
export const stmt = (env, sql, ...args) => env.DB.prepare(sql).bind(...nul(args));
/** Runs several statements as one all-or-nothing step. */
export const batch = (env, list) => (list.length ? env.DB.batch(list) : Promise.resolve([]));

let ready = null;
/** Makes the tables the first time the site runs, so no separate setup step is needed. */
export function ensureSchema(env) {
  if (!ready) {
    ready = (async () => {
      try {
        const r = await env.DB.prepare("SELECT value FROM settings WHERE key = '_schema'").first();
        if (r && r.value === '2') return;
      } catch { /* tables not there yet */ }
      await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

export const DEFAULT_SETTINGS = {
  site: {
    name: 'Saamiu Photography',
    wordmark: 'Saamiu',
    tagline: 'Wedding, travel and portrait photographer in the Maldives',
    description: 'Saamiu Photography: natural, light-filled wedding, travel and portrait photography across the Maldives.',
    location: 'Malé, Maldives',
    email: '',
    phone: '',
    whatsapp: '',
    instagram: '',
    facebook: '',
    tiktok: '',
    youtube: '',
    pinterest: '',
    linkedin: '',
    x: '',
    threads: '',
    behance: '',
    copyright: 'Saamiu Photography',
  },
  about: {
    title: 'About',
    lead: 'Quiet, natural pictures of real days.',
    body: 'Write a few short paragraphs about yourself here.\n\nSay what you love to photograph, where you work and what it is like to work with you.',
    photo_id: null,
  },
  contact: {
    title: 'Contact',
    intro: 'Tell me about your day, your trip or your project, and I will reply within two days.',
    types: ['Wedding', 'Travel or holiday', 'Portrait', 'Commercial', 'Something else'],
    footer_lead: 'Planning a wedding, a trip or a shoot?',
    footer_button: 'Check your date',
  },
};

export function mergeSettings(rows) {
  const out = structuredClone(DEFAULT_SETTINGS);
  for (const row of rows) {
    if (!(row.key in DEFAULT_SETTINGS)) continue;
    try { out[row.key] = { ...out[row.key], ...JSON.parse(row.value) }; } catch { /* ignore a bad row */ }
  }
  return out;
}
export async function getSettings(env) {
  return mergeSettings(await all(env, "SELECT key, value FROM settings WHERE key IN ('site','about','contact')"));
}
export const saveSettingStmt = (env, key, value) =>
  stmt(env, 'INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));

/** The public pages are cached by this number; any change in the admin raises it. */
export const bumpVersionStmt = (env) => stmt(env, "UPDATE settings SET value = CAST(value AS INTEGER) + 1 WHERE key = '_version'");
export async function siteVersion(env) {
  const r = await one(env, "SELECT value FROM settings WHERE key = '_version'");
  return r ? String(r.value) : '1';
}

export const auditStmt = (env, userId, action, detail = '', ip = '') =>
  stmt(env, 'INSERT INTO audit_log(user_id, action, detail, ip) VALUES (?, ?, ?, ?)', userId ?? null, action, String(detail).slice(0, 500), ip);
export const audit = (env, ...a) => auditStmt(env, ...a).run();

/** A simple fixed-window limit kept in the database. Returns true when the call is allowed. */
export async function rateLimit(env, key, max, windowSec) {
  const now = Date.now();
  const r = await one(env, `INSERT INTO rate_limits(key, count, reset_at) VALUES (?1, 1, ?2)
    ON CONFLICT(key) DO UPDATE SET count = CASE WHEN reset_at < ?3 THEN 1 ELSE count + 1 END,
      reset_at = CASE WHEN reset_at < ?3 THEN ?2 ELSE reset_at END
    RETURNING count`, key, now + windowSec * 1000, now);
  return !r || r.count <= max;
}
