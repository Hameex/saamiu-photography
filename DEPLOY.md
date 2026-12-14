# Putting Saamiu Photography online with Cloudflare (free plan)

The whole site runs on Cloudflare's free plan:

- **Workers** runs the pages, the contact form and the admin (100,000 requests a day free).
- **D1** is the database. One holds the galleries, page text, enquiries and the admin account. Four more hold the photos: your untouched originals and the sized copies. No card or subscription is needed.
- The CSS, fonts and admin files are served free and do not count toward the request limit.

What the free plan comfortably covers: a few thousand page views a day and about 1.3 GB of photos, which is roughly 100 to 150 full-size photos (each photo takes its original, up to 50 MB, plus about 5 MB of copies). The admin tells you when the photo storage is full. Cloudflare does not charge you for going over the Workers limit on the free plan: extra requests that day are refused until the daily reset (midnight UTC, 5 AM in the Maldives).

A Cloudflare account on the free plan can have 10 D1 databases. This site uses five, so two copies of it fit in one account.

## Steps (about 15 minutes, all in the Cloudflare dashboard)

1. **Make a free Cloudflare account** at dash.cloudflare.com, or sign in.
2. **Connect the code**: open **Workers & Pages**, choose **Create**, then **Import a repository**. Connect GitHub if asked, and pick `saamiu-photography`. Keep the suggested settings (deploy command `npx wrangler deploy`) and press **Deploy**. The first deploy creates the five databases by itself.
3. **Add the setup code**: open the new Worker, go to **Settings**, then **Variables and Secrets**, and **Add** a variable of type **Secret**, named `SETUP_CODE`, with any long phrase you will remember for a minute (for example `coral reef at noon 2026`). Save.
4. **Make your admin account**: open your site address (shown on the Worker's page, ending in `.workers.dev`) followed by `/admin`. Type the setup code, a username and a password of at least 12 characters. This works only once.
5. **Turn on two-step sign-in** under **Account and security** in the admin, with Google Authenticator, 1Password or a similar app.
6. Upload photos under **Photos**, choose the home page photos under **Home page**, and fill in **Site details** and **About and contact**.

After step 4 you can delete the `SETUP_CODE` secret if you like; it is never needed again.

## Your own domain later

When you have a domain (for example saamiuphotography.com), add it to Cloudflare and connect it under the Worker's **Settings**, **Domains and Routes**. Then add a variable `SITE_URL` with the full address (`https://saamiuphotography.com`) so links shared on social media use it.

## How updates work

Every push to the `main` branch on GitHub deploys again by itself. Your photos and text live in D1, so they are never touched by a deploy.
