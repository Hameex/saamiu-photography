// Loads sample photos and galleries so the site has something to show. Safe to run on an empty site only.
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { db, ensureHomeGallery, saveSetting, getSettings } from '../src/db.js';
import { saveOriginal, whenIdle } from '../src/images.js';

const dir = process.argv[2] || path.resolve('samples');
if (db.prepare('SELECT COUNT(*) n FROM photos').get().n) { console.log('This site already has photos, so nothing was added.'); process.exit(0); }
const plan = JSON.parse(fs.readFileSync(path.join(dir, 'samples.json'), 'utf8'));
const ids = {};
for (const s of plan.photos) {
  const r = await saveOriginal(Readable.from(fs.readFileSync(path.join(dir, s.file))), s.file);
  ids[s.file] = r.id ?? r.duplicateOf;
  db.prepare('UPDATE photos SET alt = ?, caption = ? WHERE id = ?').run(s.alt, s.caption || '', ids[s.file]);
}
const home = ensureHomeGallery();
const addAll = (gid, files) => files.forEach((f, i) => db.prepare('INSERT OR IGNORE INTO gallery_photos(gallery_id, photo_id, position) VALUES (?,?,?)').run(gid, ids[f], i));
addAll(home, plan.home);
plan.galleries.forEach((g, i) => {
  const id = Number(db.prepare('INSERT INTO galleries(title, slug, description, published, position, cover_photo_id) VALUES (?,?,?,?,?,?)')
    .run(g.title, g.slug, g.description, 1, i + 1, ids[g.cover] ?? null).lastInsertRowid);
  addAll(id, g.photos);
});
if (plan.about_photo) saveSetting('about', { ...getSettings().about, ...plan.about, photo_id: ids[plan.about_photo] });
console.log(`Added ${Object.keys(ids).length} sample photos. Making the sized copies…`);
await whenIdle();
console.log('Done.');
