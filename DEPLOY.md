# Deploy tinypaste

tinypaste is a Cloudflare Worker that keeps pastes in a D1 database. Pages render in the browser
(`client/`), so the Worker only stores and serves Markdown. It fits Cloudflare's free plan.

## Set up

1. Install Node.js 20 or later, then clone the repo and install its dependencies:

   ```sh
   git clone https://github.com/martinopiaggi/tinypaste
   cd tinypaste
   npm install
   ```

2. Sign in to Cloudflare, and create the database:

   ```sh
   npx wrangler login
   npx wrangler d1 create tinypaste
   ```

   Put the `database_id` it prints into `d1_databases` in `wrangler.jsonc`.

3. Create the tables, then deploy:

   ```sh
   npx wrangler d1 migrations apply tinypaste --remote
   npx wrangler deploy
   ```

   The Worker answers at `https://tinypaste.<your subdomain>.workers.dev`.

4. To serve it on your own domain, add a route to `wrangler.jsonc` and deploy again. The hostname needs a
   proxied DNS record in that zone:

   ```jsonc
   "routes": [{ "pattern": "paste.example.com/*", "zone_name": "example.com" }]
   ```

## Update

Apply new migrations before deploying new code:

```sh
npx wrangler d1 migrations apply tinypaste --remote
npx wrangler deploy
```

## Settings

The `vars` in `wrangler.jsonc`:

- `BASE_URL` is the address used in the links the API returns and in each page's canonical link. Without
  it, the address the request came to is used.
- `ID_LENGTH` is the length of new paste ids (default 7).
- `MAX_MARKDOWN_BYTES` is the size limit for a paste, in bytes of UTF-8 (default 131072, at most 1048576).
- `RATE_LIMIT_POSTS` and `RATE_LIMIT_WINDOW_SECONDS` limit posts per visitor (default 20 an hour). A
  visitor is an IPv4 address, or the /64 network of an IPv6 one.

Optional settings for keeping out abuse. Set them as secrets, with `npx wrangler secret put <NAME>`, so
your values stay out of the repo; `npx wrangler secret list` shows their names. All are off unless set.

- `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` turn on [Turnstile](https://developers.cloudflare.com/turnstile/)
  for the page's form: create a widget for your hostname in the dashboard under Turnstile. Visitors
  rarely see it. The API is not checked.
- `BLOCKED_LINK_HOSTS` lists sites, separated by commas or spaces, that pastes cannot mention. A site
  covers its subdomains, and `*` stands for any part of one label, as in `example-*.com`.
- `BLOCKED_WORDS` lists words or phrases, separated by `|` or line breaks, that pastes cannot contain.
  They match whole words, ignoring case and line breaks, and `*` stands for a few words on one line.
- `MAX_LINKS_PER_HOST` limits the links to any one site in a paste that has not passed Turnstile: every
  post with Turnstile off, posts to the API with it on. Links in code don't count.
- `MAX_PASTES_PER_WINDOW` and `MAX_BYTES_PER_WINDOW` cap the new pastes, and their bytes, across all
  visitors in each rate-limit window. Past either, posting answers 503 until the window ends.
- `BLOCKED_ASNS` lists networks, by AS number and separated by commas, that cannot publish; reading stays
  open to them.

Paste pages ask search engines not to index them or follow their links.

## Develop and test

```sh
npx wrangler d1 migrations apply tinypaste --local
npm run dev
npm test
```

`npm run dev` serves the Worker on http://localhost:8787 with a local database in `.wrangler/`.

## Back up

```sh
npx wrangler d1 export tinypaste --remote --output tinypaste.sql
```

D1 also keeps a history of the database that `npx wrangler d1 time-travel` can restore.

## Delete pastes

`npm run delete` selects pastes by id or URL, by the sites they mention, by words or phrases, or by a
regular expression, optionally within a time range. It lists them, and deletes them only with `--yes`:

```sh
npm run delete -- --id AbC1234
npm run delete -- --host example.com --since 2026-11-16
npm run delete -- --host example.com --since 2026-11-16 --yes
```

`npm run delete -- --help` shows every option; `--local` works on the database of `npm run dev`.

## Free plan limits

Each view is one request and reads one row; each post writes about five rows. The free plan allows
100,000 requests and 100,000 rows written a day, and the stylesheet and renderer are static files that do
not count as requests. A Worker request may use 10 ms of CPU, which is why the Worker never renders
Markdown.
