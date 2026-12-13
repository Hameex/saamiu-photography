import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Minimal .env loader, so no extra package is needed. Real environment variables win.
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

const env = process.env;
const flag = (v, d) => (v === undefined ? d : v === '1' || v === 'true');

export const config = {
  port: Number(env.PORT || 3000),
  host: env.HOST || '0.0.0.0',
  siteUrl: (env.SITE_URL || 'http://localhost:3000').replace(/\/$/, ''),
  dataDir: path.resolve(ROOT, env.DATA_DIR || './data'),
  secureCookies: flag(env.SECURE_COOKIES, env.NODE_ENV === 'production'),
  trustProxy: flag(env.TRUST_PROXY, false),
  maxUploadBytes: Number(env.MAX_UPLOAD_MB || 80) * 1024 * 1024,
  // Photo pipeline. Originals are never changed; these copies are made from them.
  widths: [480, 800, 1200, 1600, 2400, 3200],
  quality: { avif: 64, webp: 86, jpeg: 88 },
  maxInputPixels: 200_000_000, // about 14000 x 14000, enough for any camera
  session: { idleMinutes: 120, absoluteHours: 12 },
  login: { maxFailures: 5, lockMinutes: 15 },
};

export const paths = {
  db: path.join(config.dataDir, 'saamiu.db'),
  originals: path.join(config.dataDir, 'originals'),
  media: path.join(config.dataDir, 'media'),
};
for (const p of [config.dataDir, paths.originals, paths.media]) fs.mkdirSync(p, { recursive: true });
