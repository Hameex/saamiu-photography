// Creates (or resets) the admin account. Run on the server: npm run create-admin
import readline from 'node:readline';
import { db, audit } from '../src/db.js';
import { hashPassword, passwordProblem } from '../src/auth.js';

function ask(question, hidden = false) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) rl._writeToOutput = (s) => { if (s.includes(question)) process.stdout.write(question); };
    rl.question(question, (a) => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(a); });
  });
}

const username = (process.env.ADMIN_USER || await ask('Admin username: ')).trim();
if (!/^[A-Za-z0-9_.@-]{3,60}$/.test(username)) { console.error('Use 3 to 60 letters, numbers or . _ - @'); process.exit(1); }
const password = process.env.ADMIN_PASSWORD || await ask('Password (at least 12 characters): ', true);
const problem = passwordProblem(password);
if (problem) { console.error(problem); process.exit(1); }
if (!process.env.ADMIN_PASSWORD) {
  const again = await ask('Type it again: ', true);
  if (again !== password) { console.error('The two passwords do not match.'); process.exit(1); }
}
const hash = await hashPassword(password);
const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
if (existing) {
  db.prepare("UPDATE users SET pass_hash = ?, failed_count = 0, locked_until = 0, totp_enabled = 0, totp_secret = '' WHERE id = ?").run(hash, existing.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(existing.id);
  audit(existing.id, 'password_reset_cli');
  console.log(`Password reset for ${username}. Two-step sign-in was turned off; turn it on again in the admin.`);
} else {
  const id = db.prepare('INSERT INTO users(username, pass_hash) VALUES (?, ?)').run(username, hash).lastInsertRowid;
  audit(Number(id), 'user_created_cli');
  console.log(`Admin account ${username} created. Sign in at /admin and turn on two-step sign-in under Account.`);
}
