# Saamiu Photography website

A fast, mobile-first photography portfolio in the style of a clean photo wall, with a secure admin to manage photos, galleries and text.

## What is in it
- **Public site**: home photo wall (2 columns on phones, 3 on computers), Portfolio with one page per gallery, About, Contact with an enquiry form, full-screen photo viewer with swipe and keyboard.
- **Admin** at `/admin`: upload photos (drag and drop, many at once), descriptions and captions, galleries (order, cover, publish or hide), home page photo order, About and Contact text, site details and social links, enquiries inbox, password change, two-step sign-in codes, activity log.

## Photo quality
- The original file is stored untouched (byte for byte) and can be downloaded again from the admin.
- The site shows copies made from it with Lanczos resizing: AVIF, WebP and JPEG at 480, 800, 1200, 1600, 2400 and 3200 px wide (never enlarged), full colour detail (4:4:4) and the photo's own colour profile kept.
- Location data (GPS) is removed from the copies; a copyright line is added to the JPEGs.
- Browsers pick the smallest copy that is sharp for their screen. Settings are in `src/config.js`.

## Speed
- Pages are built once, compressed (Brotli and gzip) and served from memory; they rebuild only when you change something.
- Photo layout is worked out on the server, so nothing jumps while photos load; each photo shows a tiny blurred preview first.
- Photo files have content-based names and are cached by browsers for a year.
- The site needs about 12 KB of CSS and JavaScript, with no outside scripts.

## Security
- Passwords hashed with scrypt; sign-in locks for 15 minutes after 5 wrong tries; login is rate-limited.
- Two-step sign-in with any authenticator app (codes cannot be reused).
- Session cookie is HttpOnly, SameSite=Strict and Secure; sessions expire after 2 hours idle or 12 hours.
- Every admin change needs a CSRF token and a same-site origin.
- Strict Content-Security-Policy (no outside scripts), HSTS, no framing, nosniff.
- Uploads are checked by actually decoding them; anything that is not a photo is rejected. Size and pixel limits apply.
- Originals are never served publicly. The admin is hidden from search engines.

## Run it
Needs Node.js 22.5 or newer.
```
npm install
cp .env.example .env      # then edit it
npm run create-admin      # choose a username and password
npm start                 # http://localhost:3000, admin at /admin
```
Optional sample content: `npm run seed`. Tests: `npm test`.

## Hosting
It is one small Node app with an SQLite database and a folder of photos (`DATA_DIR`). It needs a host with a **persistent disk**, for example a small VPS (DigitalOcean, Hetzner) or Render with a disk. Put Cloudflare in front for HTTPS and a worldwide cache. Back up `DATA_DIR` regularly: it holds everything.
