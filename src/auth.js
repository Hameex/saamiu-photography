// Sign-in, sessions and two-step codes, using the Web Crypto built into Cloudflare Workers.
import { one, run, stmt, batch, audit } from './db.js';

export const SESSION = { idleMinutes: 120, absoluteHours: 12, pendingMinutes: 10 };
export const LOGIN = { maxFailures: 5, lockMinutes: 15 };
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));
export const randomToken = (n = 32) => b64(randomBytes(n)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const sha256hex = async (data) => hex(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? enc.encode(data) : data));

/** Compares two strings in constant time. */
export function sameText(a, b) {
  a = String(a); b = String(b);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

// ---- Passwords ----
// The admin page stretches the password in the browser (PBKDF2-SHA256, 600,000 rounds, salted with the
// username) and sends only that 256-bit key. The server never sees the password itself. It stores a salted
// hash of the key, which keeps the work for each sign-in inside the free plan's small CPU allowance while an
// attacker who stole the database would still have to redo the 600,000 rounds for every guess.
export const isKey = (k) => typeof k === 'string' && /^[0-9a-f]{64}$/.test(k);
export async function hashKey(key) {
  const salt = randomBytes(16);
  const h = await crypto.subtle.digest('SHA-256', new Uint8Array([...salt, ...enc.encode(key)]));
  return `k1$${b64(salt)}$${b64(h)}`;
}
export async function verifyKey(key, stored) {
  const [alg, salt, want] = String(stored).split('$');
  if (alg !== 'k1' || !isKey(key)) return false;
  const h = await crypto.subtle.digest('SHA-256', new Uint8Array([...unb64(salt), ...enc.encode(key)]));
  return sameText(b64(h), want);
}

// ---- Two-step sign-in codes (TOTP, RFC 6238) ----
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
  let bits = 0, value = 0; const out = [];
  for (const c of str.replace(/=+$/, '').toUpperCase()) {
    const i = B32.indexOf(c); if (i < 0) continue;
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return new Uint8Array(out);
}
export const newTotpSecret = () => base32(randomBytes(20));
export async function totpAt(secret, step) {
  const key = await crypto.subtle.importKey('raw', unbase32(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const msg = new DataView(new ArrayBuffer(8)); msg.setBigUint64(0, BigInt(step));
  const h = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg.buffer));
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, '0');
}
/** Returns the matched time step, or 0. Accepts one step either side for clock drift; each code works once. */
export async function checkTotp(secret, code, lastStep = 0) {
  code = String(code || '').replace(/\s/g, '');
  if (!secret || !/^\d{6}$/.test(code)) return 0;
  const now = Math.floor(Date.now() / 30000);
  for (const s of [now, now - 1, now + 1]) {
    if (s <= lastStep) continue;
    if (sameText(await totpAt(secret, s), code)) return s;
  }
  return 0;
}
export function otpauthUrl(secret, username) {
  const label = encodeURIComponent(`Saamiu Photography:${username}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent('Saamiu Photography')}&algorithm=SHA1&digits=6&period=30`;
}

// ---- Sessions: a random token in an HttpOnly cookie; only its hash is stored ----
export const cookieName = (secure) => (secure ? '__Host-saamiu' : 'saamiu');
export function sessionCookie(token, maxAgeSec, secure) {
  const parts = [`${cookieName(secure)}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAgeSec}`];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}
export function parseCookies(header = '') {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('='); if (i < 0) continue;
    try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* skip */ }
  }
  return out;
}

export async function createSession(env, userId, stage, ctx) {
  const token = randomToken(32), csrf = randomToken(24), now = Date.now();
  await run(env, 'INSERT INTO sessions(id_hash, user_id, csrf, stage, created_at, last_seen, ip, ua) VALUES (?,?,?,?,?,?,?,?)',
    await sha256hex(token), userId, csrf, stage, now, now, ctx.ip, ctx.ua);
  return { token, csrf };
}

export async function readSession(env, req, secure) {
  const token = parseCookies(req.headers.get('cookie'))[cookieName(secure)];
  if (!token || token.length > 100) return null;
  const idHash = await sha256hex(token);
  const row = await one(env, 'SELECT s.*, u.username, u.totp_enabled FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ?', idHash);
  if (!row) return null;
  const now = Date.now();
  if (now - row.last_seen > SESSION.idleMinutes * 60_000 || now - row.created_at > SESSION.absoluteHours * 3_600_000
    || (row.stage !== 'full' && now - row.created_at > SESSION.pendingMinutes * 60_000)) {
    await run(env, 'DELETE FROM sessions WHERE id_hash = ?', idHash);
    return null;
  }
  if (now - row.last_seen > 60_000) await run(env, 'UPDATE sessions SET last_seen = ? WHERE id_hash = ?', now, idHash);
  return { ...row, token };
}

export async function destroySession(env, token) { if (token) await run(env, 'DELETE FROM sessions WHERE id_hash = ?', await sha256hex(token)); }
export async function destroyUserSessions(env, userId, exceptToken) {
  if (exceptToken) await run(env, 'DELETE FROM sessions WHERE user_id = ? AND id_hash != ?', userId, await sha256hex(exceptToken));
  else await run(env, 'DELETE FROM sessions WHERE user_id = ?', userId);
}

// ---- Sign-in with a lockout after repeated failures ----
export async function recordFailure(env, user, action, ip) {
  const now = Date.now();
  const fails = user.failed_count + 1;
  const lock = fails >= LOGIN.maxFailures ? now + LOGIN.lockMinutes * 60_000 : 0;
  await batch(env, [
    stmt(env, 'UPDATE users SET failed_count = ?, locked_until = ? WHERE id = ?', lock ? 0 : fails, lock, user.id),
    stmt(env, 'INSERT INTO audit_log(user_id, action, ip) VALUES (?, ?, ?)', user.id, action, ip),
  ]);
  return lock ? LOGIN.lockMinutes : 0;
}

export async function attemptPassword(env, username, key, ip) {
  const user = await one(env, 'SELECT * FROM users WHERE username = ?', String(username || '').trim().slice(0, 60));
  if (!user) { await verifyKey(String(key || ''), 'k1$AAAAAAAAAAAAAAAAAAAAAA==$x'); await audit(env, null, 'login_failed', 'unknown user', ip); return { ok: false }; }
  const now = Date.now();
  if (user.locked_until > now) { await audit(env, user.id, 'login_locked', '', ip); return { ok: false, locked: Math.ceil((user.locked_until - now) / 60000) }; }
  if (!(await verifyKey(String(key || ''), user.pass_hash))) return { ok: false, locked: await recordFailure(env, user, 'login_failed', ip) };
  if (user.failed_count) await run(env, 'UPDATE users SET failed_count = 0, locked_until = 0 WHERE id = ?', user.id);
  return { ok: true, user };
}
