# Tinypaste

Tiny public Markdown pastebin.

- Rendered Markdown, Mermaid as zoomable SVG via [Pele](https://pele.run), LaTeX math
- No account. No token.
- Works from any shell, script, or agent.
- Self-hosts on any server with Deno: one file, pastes in a local SQLite-backed Deno KV.
- RaggioProietto palette: coral accents, hairline borders, Inter and JetBrains Mono, light and dark from your system setting

Most paste tools are cluttered editing environments that require an account or token and don't render Markdown, Mermaid, and LaTeX all in one. This one is for quickly sharing: paste Markdown, get a short public URL, move on.

Example: https://tnypst.xyz/6XvGcED

## API

POST Markdown. The default response is the short URL. A paste can be up to 128 KiB of UTF-8; a larger one gets HTTP 413.

```sh
curl -X POST https://tnypst.xyz/api/pastes \
  -H "Content-Type: text/plain" \
  --data-binary '# hello'
```

```sh
curl -X POST https://tnypst.xyz/api/pastes \
  -H "Content-Type: application/json" \
  -H "Accept: application/json" \
  -d '{"markdown":"# hello\n\n- one\n- two"}'
```

```sh
curl -X POST https://tnypst.xyz/api/pastes \
  -H "Content-Type: text/markdown" \
  --data-binary @README.md
```

## Self-host

[Deno Deploy shuts down in April 2027](https://deno.com/blog/cloudflare), so run tinypaste on your own server. It needs [Deno](https://docs.deno.com/runtime/getting_started/installation/) 2 and stores pastes in a local Deno KV database (SQLite). A reverse proxy or a [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) in front provides HTTPS.

### Your own server

1. Install Deno, clone the repo, and make a directory for the database:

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

What the settings do:

- `HOST=127.0.0.1` listens on loopback only, so the app is reachable only through the proxy or tunnel. Without `HOST` it listens on all interfaces.
- `BASE_URL` is the public address used in the links the API returns. The proxy talks to the app over plain `http://`, so without it those links would start with `http://`.
- `KV_PATH` is the database file. Deno needs `--allow-read` and `--allow-write` for its directory, and `--allow-read` for the checkout to serve the about page. To back up your pastes, copy that directory while the service is stopped.
- `TRUSTED_IP_HEADER` is the request header with the visitor's IP, which the rate limit counts by. Behind a proxy every request comes from 127.0.0.1, so without it all visitors share one limit. Use `cf-connecting-ip` behind Cloudflare. With nginx (`proxy_set_header X-Real-IP $remote_addr;`) or Caddy (`header_up X-Real-IP {remote_host}`), use `x-real-ip`. Only name a header your proxy always sets itself, and keep the app reachable only through that proxy, or visitors can fake their IP.

The other settings (ID length, size limit, rate limit) are listed in [`.env.example`](https://github.com/martinopiaggi/tinypaste/blob/main/.env.example). To update, run `git -C ~/tinypaste pull` and `systemctl --user restart tinypaste`.

### Deno Deploy

Deno Deploy still works until it shuts down in April 2027. Leave `HOST`, `KV_PATH` and `TRUSTED_IP_HEADER` unset there.

1. Fork [this repo](https://github.com/martinopiaggi/tinypaste) and push it to GitHub.
2. Open https://console.deno.com.
3. Create an app from the GitHub repo.
4. Use this build config: no preset, dynamic runtime, entrypoint `main.js`, empty install and build command.
5. Provision a Deno KV database.
6. Assign that KV database to the app.

Optional settings are environment variables, listed in `.env.example`. `MAX_MARKDOWN_BYTES` (default 131072) can be raised to at most 737280, because each paste is written in a single Deno KV commit.

## Raycast 

Easy to integrate with existing tools. Here's the script to use it with [Raycast](https://www.raycast.com).

![demo.gif](https://raw.githubusercontent.com/martinopiaggi/tinypaste/refs/heads/main/tinypaste.gif)

```pwsh
#!/usr/bin/env pwsh

$content = Get-Clipboard -Raw

if ([string]::IsNullOrEmpty($content)) {
    Write-Output "Clipboard is empty"
    exit 1
}

try {
    $url = Invoke-RestMethod -Uri "https://tnypst.xyz/api/pastes" `
        -Method Post `
        -ContentType "text/plain" `
        -Body $content
} catch {
    Write-Output "Failed: $_"
    exit 1
}

Set-Clipboard -Value $url
Write-Output "Copied: $url"
```


## Legal

The instance at https://tnypst.xyz is live and free. Do not paste secrets, private data, illegal material, or content you do not have the right to publish. Pastes are public.
