# Putting Saamiu Photography online with Cloudflare (free plan)

The whole site runs on Cloudflare's free plan:

- **Workers** runs the pages, the contact form and the admin (100,000 requests a day free).
- **D1** is the database: photos list, galleries, page text, enquiries, the admin account (5 GB free).
- **R2** stores the photos: your untouched originals and the sized copies (10 GB free, no charge for visitors downloading them).
- The CSS, fonts and admin files are served free and do not count toward the request limit.

What the free plan comfortably covers: a few thousand page views a day and roughly 500 to 1,000 full-size photos (each photo takes its original plus about 5 MB of copies). Cloudflare does not charge you for going over the Workers limit on the free plan: extra requests that day are refused until the daily reset (midnight UTC, 5 AM in the Maldives).

## One thing to know first

To switch on R2 (photo storage), Cloudflare asks for a card or PayPal on file, even on the free plan. Nothing is charged while you stay under 10 GB of photos. You can see usage under R2 in the dashboard at any time.

## Steps (about 15 minutes, all in the Cloudflare dashboard)

1. **Make a free Cloudflare account** at dash.cloudflare.com, or sign in.
2. **Switch on R2**: in the left menu open **R2 Object Storage** and follow the steps to enable it (this is where the card or PayPal is asked for). You do not need to make a bucket: the first deploy makes it.
3. **Connect the code**: open **Workers & Pages**, choose **Create**, then **Import a repository**. Connect GitHub if asked, and pick `saamiu-photography`. Keep the suggested settings (deploy command `npx wrangler deploy`) and press **Deploy**. The first deploy creates the database and the photo bucket by itself.
4. **Add the setup code**: open the new Worker, go to **Settings**, then **Variables and Secrets**, and **Add** a variable of type **Secret**, named `SETUP_CODE`, with any long phrase you will remember for a minute (for example `coral reef at noon 2026`). Save.
5. **Make your admin account**: open your site address (shown on the Worker's page, ending in `.workers.dev`) followed by `/admin`. Type the setup code, a username and a password of at least 12 characters. This works only once.
6. **Turn on two-step sign-in** under **Account and security** in the admin, with Google Authenticator, 1Password or a similar app.
7. Upload photos under **Photos**, choose the home page photos under **Home page**, and fill in **Site details** and **About and contact**.

After step 5 you can delete the `SETUP_CODE` secret if you like; it is never needed again.

## Your own domain later

When you have a domain (for example saamiuphotography.com), add it to Cloudflare and connect it under the Worker's **Settings**, **Domains and Routes**. Then add a variable `SITE_URL` with the full address (`https://saamiuphotography.com`) so links shared on social media use it.

## How updates work

Every push to the `main` branch on GitHub deploys again by itself. Your photos and text live in D1 and R2, so they are never touched by a deploy.
