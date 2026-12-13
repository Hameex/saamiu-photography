import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { db, audit } from './db.js';
import { config } from './config.js';

const scrypt = promisify(crypto.scrypt);
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
export const COOKIE = config.secureCookies ? '__Host-saamiu' : 'saamiu';

// ---- Passwords (scrypt, a memory-hard hash built into Node) ----
export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password.normalize('NFKC'), salt, 64, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}
export async function verifyPassword(password, stored) {
  const [alg, N, r, p, salt, key] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const want = Buffer.from(key, 'base64');
  const got = await scrypt(password.normalize('NFKC'), Buffer.from(salt, 'base64'), want.length,
    { N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem });
  return crypto.timingSafeEqual(want, got);
}
// Used when the username is unknown, so a wrong name takes as long as a wrong password.
const DUMMY = await hashPassword(crypto.randomBytes(12).toString('hex'));

export function passwordProblem(pw) {
  if (typeof pw !== 'string' || pw.length < 12) return 'Use at least 12 characters.';
  if (pw.length > 200) return 'Use 200 characters or fewer.';
  if (/^(.)\1+$/.test(pw) || /^(password|123456|qwerty)/i.test(pw)) return 'Choose a less guessable password.';
  return null;
}

// ---- Two-step sign-in codes (TOTP, RFC 6238), works with Google Authenticator, 1Password etc. ----
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
function unbase32(str) {
  const clean = str.replace(/=+$/, '').toUpperCase();
  let bits = 0, value = 0; const out = [];
  for (const c of clean) {
    const i = B32.indexOf(c); if (i < 0) continue;
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
export function newTotpSecret() { return base32(crypto.randomBytes(20)); }
export function totpAt(secret, step) {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', unbase32(secret)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, '0');
}
/** Returns the matched time step, or 0. Accepts one step either side for clock drift. */
export function checkTotp(secret, code, lastStep = 0) {
  if (!/^\d{6}$/.test(String(code || ''))) return 0;
  const now = Math.floor(Date.now() / 30000);
  for (const s of [now, now - 1, now + 1]) {
    if (s <= lastStep) continue; // a code can only be used once
    const a = Buffer.from(totpAt(secret, s)), b = Buffer.from(String(code));
    if (crypto.timingSafeEqual(a, b)) return s;
  }
  return 0;
}
export function otpauthUrl(secret, username) {
  const label = encodeURIComponent(`Saamiu Photography:${username}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent('Saamiu Photography')}&algorithm=SHA1&digits=6&period=30`;
}

// ---- Sessions: random token in an HttpOnly cookie, only its hash is stored ----
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

export function createSession(userId, stage, req) {
  const token = crypto.randomBytes(32).toString('base64url');
  const csrf = crypto.randomBytes(24).toString('base64url');
  const now = Date.now();
  db.prepare('INSERT INTO sessions(id_hash, user_id, csrf, stage, created_at, last_seen, ip, ua) VALUES (?,?,?,?,?,?,?,?)')
    .run(sha(token), userId, csrf, stage, now, now, req.ip || '', String(req.headers['user-agent'] || '').slice(0, 200));
  return { token, csrf };
}

export function readSession(req) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (!token) return null;
  const row = db.prepare(`SELECT s.*, u.username, u.totp_enabled FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ?`).get(sha(token));
  if (!row) return null;
  const now = Date.now();
  const idle = config.session.idleMinutes * 60_000, abs = config.session.absoluteHours * 3_600_000;
  const pendingLimit = 10 * 60_000;
  if (now - row.last_seen > idle || now - row.created_at > abs || (row.stage !== 'full' && now - row.created_at > pendingLimit)) {
    db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(row.id_hash);
    return null;
  }
  if (now - row.last_seen > 60_000) db.prepare('UPDATE sessions SET last_seen = ? WHERE id_hash = ?').run(now, row.id_hash);
  return { ...row, token };
}

export function destroySession(token) { if (token) db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(sha(token)); }
export function destroyUserSessions(userId, exceptToken) {
  if (exceptToken) db.prepare('DELETE FROM sessions WHERE user_id = ? AND id_hash != ?').run(userId, sha(exceptToken));
  else db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
}

export function sessionCookie(token, maxAgeSec) {
  const parts = [`${COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAgeSec}`];
  if (config.secureCookies) parts.push('Secure');
  return parts.join('; ');
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const i = part.indexOf('='); if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

// ---- Sign-in with lockout after repeated failures ----
export async function attemptPassword(username, password, ip) {
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(String(username || '').trim());
  if (!user) { await verifyPassword(String(password || ''), DUMMY); audit(null, 'login_failed', `unknown user`, ip); return { ok: false }; }
  const now = Date.now();
  if (user.locked_until > now) { audit(user.id, 'login_locked', '', ip); return { ok: false, locked: Math.ceil((user.locked_until - now) / 60000) }; }
  const ok = await verifyPassword(String(password || ''), user.pass_hash);
  if (!ok) {
    const fails = user.failed_count + 1;
    const lock = fails >= config.login.maxFailures ? now + config.login.lockMinutes * 60_000 : 0;
    db.prepare('UPDATE users SET failed_count = ?, locked_until = ? WHERE id = ?').run(lock ? 0 : fails, lock, user.id);
    audit(user.id, 'login_failed', '', ip);
    return { ok: false, locked: lock ? config.login.lockMinutes : 0 };
  }
  db.prepare('UPDATE users SET failed_count = 0, locked_until = 0 WHERE id = ?').run(user.id);
  return { ok: true, user };
}
