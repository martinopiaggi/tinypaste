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

## Settings

The `vars` in `wrangler.jsonc`, and one secret:

- `BASE_URL` is the address used in the links the API returns and in each page's canonical link. Without
  it, the address the request came to is used.
- `ID_LENGTH` is the length of new paste ids (default 7).
- `MAX_MARKDOWN_BYTES` is the size limit for a paste, in bytes of UTF-8 (default 131072, at most 1048576).
- `RATE_LIMIT_POSTS` and `RATE_LIMIT_WINDOW_SECONDS` limit posts per visitor IP (default 20 an hour).
- `BLOCKED_ASNS` lists networks, by AS number and separated by commas, that cannot publish; reading stays
  open to them. It stops spam that takes a new IP address for every post. It is a secret rather than a
  var, so the list stays out of the repo: set it with `npx wrangler secret put BLOCKED_ASNS`, and see it
  with `npx wrangler secret list` (names only).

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

## Delete a paste

```sh
npx wrangler d1 execute tinypaste --remote --command "DELETE FROM pastes WHERE id = 'AbC1234'"
```

## Free plan limits

Each view is one request and reads one row; each post writes about four rows. The free plan allows
100,000 requests and 100,000 rows written a day, and the stylesheet and renderer are static files that do
not count as requests. A Worker request may use 10 ms of CPU, which is why the Worker never renders
Markdown.
