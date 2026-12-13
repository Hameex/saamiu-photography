// Works out a short fingerprint of the public files, so browsers can keep them for a year and still get updates.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const root = new URL('..', import.meta.url).pathname;
const hash = createHash('sha1');
const walk = (dir) => readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  .forEach((e) => (e.isDirectory() ? walk(join(dir, e.name)) : hash.update(e.name).update(readFileSync(join(dir, e.name)))));
walk(join(root, 'public/assets'));
const v = hash.digest('hex').slice(0, 10);
const out = join(root, 'src/asset-version.js'), text = `// Made by scripts/build.js. Do not edit.\nexport const ASSET_VERSION = '${v}';\n`;
if (!existsSync(out) || readFileSync(out, 'utf8') !== text) writeFileSync(out, text); // only when it changed, so the dev server does not loop
console.log(`Asset version ${v}`);
