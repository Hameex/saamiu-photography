// Writes a read-only copy of the public site into dist/, for previews. The live site does not need this.
import fs from 'node:fs';
import path from 'node:path';
import { buildServer } from '../src/server.js';
import { publishedGalleries } from '../src/render.js';
import { paths, ROOT } from '../src/config.js';

const out = path.join(ROOT, 'dist');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'assets', 'fonts'), { recursive: true });
const app = await buildServer({ logger: false });
const pages = [['/', 'index.html'], ['/portfolio', 'portfolio.html'], ['/about', 'about.html'], ['/contact', 'contact.html'],
  ...publishedGalleries().map((g) => [`/portfolio/${g.slug}`, `portfolio-${g.slug}.html`])];
const map = new Map(pages);
const media = new Set();
for (const [url, file] of pages) {
  let html = (await app.inject({ url })).body;
  html = html.replace(/href="(\/[^"]*)"/g, (m, u) => (map.has(u) ? `href="${map.get(u)}"` : u === '/#site-menu' ? m : m))
    .replace(/href="#site-menu"/g, 'href="#site-menu"')
    .replace(/(["\s(,])\/(assets|media)\//g, '$1$2/')
    .replace(/\?v=[0-9a-f]+/g, '')
    .replace('action="/api/enquiry"', 'action="#" data-preview="1"');
  for (const m of html.matchAll(/media\/([A-Za-z0-9_-]+\/[\w-]+\.(?:avif|webp|jpg))/g)) media.add(m[1]);
  fs.writeFileSync(path.join(out, file), html);
}
for (const f of ['site.js', 'favicon.svg']) fs.copyFileSync(path.join(ROOT, 'public', f), path.join(out, 'assets', f));
fs.writeFileSync(path.join(out, 'assets', 'site.css'), fs.readFileSync(path.join(ROOT, 'public', 'site.css'), 'utf8').replaceAll('url(/assets/fonts/', 'url(fonts/'));
for (const f of fs.readdirSync(path.join(ROOT, 'public', 'fonts'))) fs.copyFileSync(path.join(ROOT, 'public', 'fonts', f), path.join(out, 'assets', 'fonts', f));
for (const m of media) { fs.mkdirSync(path.join(out, 'media', path.dirname(m)), { recursive: true }); fs.copyFileSync(path.join(paths.media, m), path.join(out, 'media', m)); }
await app.close();
console.log(`Wrote ${pages.length} pages and ${media.size} photo files to dist/`);
