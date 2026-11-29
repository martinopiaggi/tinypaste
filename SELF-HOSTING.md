# Self-hosting tinypaste

tinypaste is one file, `main.js`, and keeps every paste in one local SQLite file. It runs on
[Deno](https://docs.deno.com/runtime/getting_started/installation/) 2. A reverse proxy or a
[Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) in front
provides HTTPS.

## Set up

1. Install the runtime, clone the repo, and make a directory for the database:

   ```sh
   curl -fsSL https://deno.land/install.sh | sh
   git clone https://github.com/martinopiaggi/tinypaste ~/tinypaste
   mkdir -p ~/.local/share/tinypaste
   ```

2. Save this as `~/.config/systemd/user/tinypaste.service`, with your domain in `BASE_URL`:

   ```ini
   [Unit]
   Description=tinypaste

   [Service]
   WorkingDirectory=%h/tinypaste
   Environment=HOST=127.0.0.1
   Environment=PORT=3000
   Environment=BASE_URL=https://paste.example.com
   Environment=KV_PATH=%h/.local/share/tinypaste/kv.sqlite3
   Environment=TRUSTED_IP_HEADER=cf-connecting-ip
   ExecStart=%h/.deno/bin/deno run --frozen --unstable-kv --allow-net --allow-env --allow-read=%h/tinypaste,%h/.local/share/tinypaste --allow-write=%h/.local/share/tinypaste main.js
   Restart=on-failure

   [Install]
   WantedBy=default.target
   ```

3. Start it, and keep it running after you log out:

   ```sh
   systemctl --user daemon-reload
   systemctl --user enable --now tinypaste
   sudo loginctl enable-linger "$USER"
   curl http://127.0.0.1:3000/health
   ```

4. Point your reverse proxy or tunnel at `http://127.0.0.1:3000`.

## Settings

- `HOST=127.0.0.1` listens on loopback only, so the app is reachable only through the proxy or tunnel.
  Without `HOST` it listens on all interfaces.
- `BASE_URL` is the public address used in the links the API returns. The proxy talks to the app over plain
  `http://`, so without it those links would start with `http://`.
- `KV_PATH` is the database file. The service needs `--allow-read` and `--allow-write` for its directory, and
  `--allow-read` for the checkout to serve the about page.
- `TRUSTED_IP_HEADER` is the request header with the visitor's IP, which the rate limit counts by. Behind a
  proxy every request comes from 127.0.0.1, so without it all visitors share one limit. Use
  `cf-connecting-ip` behind Cloudflare. With nginx (`proxy_set_header X-Real-IP $remote_addr;`) or Caddy
  (`header_up X-Real-IP {remote_host}`), use `x-real-ip`. Only name a header your proxy always sets itself,
  and keep the app reachable only through that proxy, or visitors can fake their IP.

The other settings (ID length, size limit, rate limit) are listed in
[`.env.example`](https://github.com/martinopiaggi/tinypaste/blob/main/.env.example). `MAX_MARKDOWN_BYTES`
(default 131072) can be raised to at most 737280, because each paste is written in a single database commit.

## Back up and update

- Back up: copy the database directory while the service is stopped.
- Update: run `git -C ~/tinypaste pull`, then `systemctl --user restart tinypaste`.

## Delete pastes

`delete.js` selects pastes by id or URL, by the sites they link to, or by a regular expression over their
Markdown. It lists what it selected and deletes nothing unless you add `--yes`. It can run while the
service is running: it deletes 100 pastes at a time, and a post that arrives meanwhile waits for it.
Back up first before deleting many pastes.

```sh
cd ~/tinypaste
# One paste, for example from an abuse report:
deno task delete --db ~/.local/share/tinypaste/kv.sqlite3 --id https://paste.example.com/AbC1234 --yes
# List every paste that links to these sites (or their subdomains) since 16 November:
deno task delete --db ~/.local/share/tinypaste/kv.sqlite3 --host spam.example --host spam2.example --since 2026-11-16
# Then delete them:
deno task delete --db ~/.local/share/tinypaste/kv.sqlite3 --host spam.example --host spam2.example --since 2026-11-16 --yes
```

`--hosts-file` reads the sites from a file, one per line. `--match` takes a regular expression, ignores case,
and lets `^` and `$` match at line breaks. `deno task delete --help` lists every option. The database file
does not shrink when pastes are deleted, because the space is reused for new pastes. To shrink it, stop the
service and run `sqlite3 kv.sqlite3 VACUUM`.
