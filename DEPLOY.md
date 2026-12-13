# Putting Saamiu Photography on Render

## What gets created
1. A private GitHub repository `saamiu-photography` with this code.
2. On Render, from `render.yaml`: one web service `saamiu-photography` (Starter, Singapore) with a 10 GB disk at `/var/data`.

## Monthly cost (Render price list, checked Dec 13, 2026)
- Starter web service: US$7
- 10 GB disk: US$2.50 (US$0.25 per GB)
- Bandwidth: the free Hobby workspace includes 5 GB a month, then US$0.15 per GB; a Pro workspace includes 25 GB.
  A photo site can use this up. Putting Cloudflare (free) in front of the domain caches the photos and cuts this a lot.
- Render takes a disk snapshot every 24 hours and keeps it for 7 days.
- With a disk, each deploy has a short pause (a few seconds), and the service runs as one instance.

## Steps
1. Push this folder to the private repo (branch `main`).
2. In Render: New > Blueprint, pick the repo, check the plan and disk, and create it.
3. When it is live, open the service's Shell and run `npm run create-admin` to choose the admin username and password.
4. Sign in at `/admin`, turn on two-step sign-in under Account and security, then upload photos.
5. Later: connect the domain in Render (Settings > Custom Domains), then change `SITE_URL` to it.
