import { DatabaseSync } from 'node:sqlite';
import { paths } from './config.js';

export const db = new DatabaseSync(paths.db);
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS photos (
  id INTEGER PRIMARY KEY,
  uid TEXT NOT NULL UNIQUE,
  original_name TEXT NOT NULL,
  original_file TEXT NOT NULL,
  format TEXT NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  hash TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#d8d8d8',
  lqip TEXT NOT NULL DEFAULT '',
  alt TEXT NOT NULL DEFAULT '',
  caption TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'processing',
  error TEXT NOT NULL DEFAULT '',
  variants TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS photos_hash ON photos(hash);

CREATE TABLE IF NOT EXISTS galleries (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'gallery',
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  cover_photo_id INTEGER REFERENCES photos(id) ON DELETE SET NULL,
  published INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS gallery_photos (
  gallery_id INTEGER NOT NULL REFERENCES galleries(id) ON DELETE CASCADE,
  photo_id INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (gallery_id, photo_id)
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pass_hash TEXT NOT NULL,
  totp_secret TEXT NOT NULL DEFAULT '',
  totp_enabled INTEGER NOT NULL DEFAULT 0,
  totp_last_step INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  last_login TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf TEXT NOT NULL,
  stage TEXT NOT NULL DEFAULT 'full',
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  ip TEXT NOT NULL DEFAULT '',
  ua TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS enquiries (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT '',
  event_date TEXT NOT NULL DEFAULT '',
  place TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL DEFAULT '',
  is_read INTEGER NOT NULL DEFAULT 0,
  ip TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  user_id INTEGER,
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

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
  },
};

export function getSettings() {
  const out = structuredClone(DEFAULT_SETTINGS);
  for (const row of db.prepare('SELECT key, value FROM settings').all()) {
    try { out[row.key] = { ...(out[row.key] || {}), ...JSON.parse(row.value) }; } catch { /* ignore a bad row */ }
  }
  return out;
}

export function saveSetting(key, value) {
  db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value));
}

export function ensureHomeGallery() {
  const home = db.prepare("SELECT id FROM galleries WHERE kind = 'home'").get();
  if (home) return home.id;
  return Number(db.prepare("INSERT INTO galleries(kind, slug, title, published) VALUES ('home', 'home', 'Home page', 1)").run().lastInsertRowid);
}
ensureHomeGallery();

export function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}

export function audit(userId, action, detail = '', ip = '') {
  db.prepare('INSERT INTO audit_log(user_id, action, detail, ip) VALUES (?, ?, ?, ?)').run(userId ?? null, action, String(detail).slice(0, 500), ip);
}
