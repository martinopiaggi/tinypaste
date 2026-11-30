// tinypaste as a Cloudflare Worker. Pastes are rows in a D1 database, and the
// browser renders them (client/view.js): the Worker only stores and serves
// Markdown, which keeps every request well inside the free plan's CPU limit.
import README from "../README.md";
import { hostPattern, mostLinksToOneHost } from "./links.js";
import { escapeHtml, socialPreviewFromMarkdown } from "./markdown.js";
import { wordPattern } from "./words.js";

const ID_ALPHABET =
  "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const RESERVED_IDS = new Set([
  "about",
  "api",
  "chunks",
  "favicon",
  "health",
  "mermaid",
  "readme",
  "robots",
  "style",
  "view",
]);
const DEFAULT_MAX_MARKDOWN_BYTES = 128 * 1024;
// A paste is one row, and D1 caps a row at 2,000,000 bytes.
export const MAX_STORABLE_MARKDOWN_BYTES = 1024 * 1024;
const TURNSTILE_VERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";
// Paste pages stay out of search results, and their links pass nothing on.
const NOT_FOR_SEARCH = "noindex, nofollow";
const encoder = new TextEncoder();

function intVar(env, name, fallback) {
  const value = Number(env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

// A limit that is off (0) unless set to a positive integer.
function limitVar(env, name) {
  return intVar(env, name, 0);
}

function stringVar(env, name) {
  return String(env[name] ?? "").trim();
}

// The settings, from the vars in wrangler.jsonc and the secrets.
export function configFromEnv(env = {}) {
  const siteKey = stringVar(env, "TURNSTILE_SITE_KEY");
  const secretKey = stringVar(env, "TURNSTILE_SECRET_KEY");

  return {
    baseUrl: stringVar(env, "BASE_URL"),
    blockedAsns: new Set(
      stringVar(env, "BLOCKED_ASNS")
        .split(/[\s,]+/)
        .map(Number)
        .filter((asn) => Number.isInteger(asn) && asn > 0),
    ),
    blockedLinkHosts: hostPattern(stringVar(env, "BLOCKED_LINK_HOSTS")),
    blockedWords: wordPattern(stringVar(env, "BLOCKED_WORDS")),
    idLength: intVar(env, "ID_LENGTH", 7),
    maxBytesPerWindow: limitVar(env, "MAX_BYTES_PER_WINDOW"),
    maxLinksPerHost: limitVar(env, "MAX_LINKS_PER_HOST"),
    maxMarkdownBytes: intVar(
      env,
      "MAX_MARKDOWN_BYTES",
      DEFAULT_MAX_MARKDOWN_BYTES,
    ),
    maxPastesPerWindow: limitVar(env, "MAX_PASTES_PER_WINDOW"),
    rateLimitPosts: intVar(env, "RATE_LIMIT_POSTS", 20),
    rateLimitWindowSeconds: intVar(env, "RATE_LIMIT_WINDOW_SECONDS", 3600),
    turnstile: siteKey && secretKey ? { siteKey, secretKey } : null,
  };
}

function randomIndex(max) {
  const limit = Math.floor(256 / max) * max;
  const bytes = new Uint8Array(1);

  do {
    crypto.getRandomValues(bytes);
  } while (bytes[0] >= limit);

  return bytes[0] % max;
}

function makeId(length) {
  let id = "";

  for (let index = 0; index < length; index += 1) {
    id += ID_ALPHABET[randomIndex(ID_ALPHABET.length)];
  }

  return id;
}

function makeHttpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function publicUrl(request, config, path) {
  const requestUrl = new URL(request.url);
  const baseUrl = config.baseUrl || requestUrl.origin;
  return new URL(path, baseUrl).toString();
}

function byteLength(value) {
  return encoder.encode(value).byteLength;
}

// What finds a paste with the same Markdown: the SHA-256 of the text with
// \n line breaks, since a browser's form sends \r\n where a script sends \n.
export async function markdownHash(markdown) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(markdown.replaceAll("\r\n", "\n")),
  );

  return Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

function assertMarkdownSize(value, maxMarkdownBytes) {
  if (byteLength(value) <= maxMarkdownBytes) {
    return;
  }

  throw makeHttpError(
    413,
    `Markdown is too large. Limit is ${maxMarkdownBytes} bytes.`,
  );
}

// The Markdown of a post and, from the page's form, its Turnstile token.
async function readSubmission(request, maxMarkdownBytes) {
  const contentType = request.headers.get("content-type") || "";

  if (
    contentType.includes("application/json") || contentType.includes("+json")
  ) {
    const body = await request.text();
    let json;

    try {
      json = JSON.parse(body);
    } catch {
      throw makeHttpError(400, 'Expected JSON like {"markdown":"# text"}.');
    }

    const value = json.markdown ?? json.content ?? json.text;

    if (typeof value !== "string") {
      throw makeHttpError(400, 'Expected JSON like {"markdown":"# text"}.');
    }

    assertMarkdownSize(value, maxMarkdownBytes);

    return { markdown: value, token: "" };
  }

  if (
    contentType.includes("application/x-www-form-urlencoded") ||
    contentType.includes("multipart/form-data")
  ) {
    const form = await request.formData();
    const value = form.get("markdown");
    const token = form.get("cf-turnstile-response");

    if (typeof value !== "string") {
      throw makeHttpError(400, "Expected Markdown in the markdown form field.");
    }

    assertMarkdownSize(value, maxMarkdownBytes);

    return {
      markdown: value,
      token: typeof token === "string" ? token : "",
    };
  }

  const value = await request.text();

  assertMarkdownSize(value, maxMarkdownBytes);

  return { markdown: value, token: "" };
}

// Asks Turnstile whether a token from the page's form is valid. Each token
// passes once.
export async function verifyTurnstile(secretKey, token, ip) {
  if (!token || token.length > 2048) {
    return false;
  }

  const body = new FormData();
  body.set("secret", secretKey);
  body.set("response", token);

  if (ip && ip !== "unknown") {
    body.set("remoteip", ip);
  }

  try {
    const response = await fetch(TURNSTILE_VERIFY_URL, {
      method: "POST",
      body,
    });
    const outcome = await response.json();
    return outcome.success === true;
  } catch {
    return false;
  }
}

function response(
  body,
  status = 200,
  contentType = "text/plain; charset=utf-8",
  headers = {},
) {
  return new Response(body, {
    status,
    headers: {
      "content-type": contentType,
      ...headers,
    },
  });
}

function corsHeaders(headers = {}) {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type, accept",
    "access-control-max-age": "86400",
    ...headers,
  };
}

function page(title, body, scripts = "", head = "") {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
${head}
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#101010" media="(prefers-color-scheme: dark)">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@100..900&amp;family=JetBrains+Mono:wght@100..800&amp;display=swap">
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.16.22/dist/katex.min.css">
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/highlight.js@11.11.1/styles/github.min.css" media="(prefers-color-scheme: light)">
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/highlight.js@11.11.1/styles/github-dark.min.css" media="(prefers-color-scheme: dark)">
<link rel="stylesheet" href="/style.css">
${scripts}
</head>
<body>
${body}
</body>
</html>`;
}

function navHtml(options = {}) {
  const about = options.showAbout
    ? '<a class="about-link" href="/about">about</a>'
    : "";

  return `<nav aria-label="Main">
    <a class="brand" href="/">tinypaste</a>
    ${about}
  </nav>`;
}

// With Turnstile on, publishing waits for its check, which usually finishes
// before anyone clicks; if the check cannot run, the form posts anyway and
// the Worker says what went wrong.
const TURNSTILE_SCRIPTS = `<script>
(() => {
  let ready = false;
  let waiting = false;
  const go = () => {
    ready = true;
    if (waiting) document.querySelector("form[data-check]").requestSubmit();
  };
  window.tinypasteVerified = go;
  window.tinypasteUnavailable = go;
  window.tinypasteExpired = () => { ready = false; };
  document.addEventListener("DOMContentLoaded", () => {
    const form = document.querySelector("form[data-check]");
    form?.addEventListener("submit", (event) => {
      if (ready) return;
      event.preventDefault();
      if (waiting) return;
      waiting = true;
      form.querySelector("button").textContent = "checking…";
      setTimeout(go, 15000);
    });
  });
})();
</script>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer onerror="tinypasteUnavailable()"></script>`;

// The form, with what was typed into it when publishing failed. The HTML
// parser drops a newline right after <textarea>, so the one written there
// keeps the text's own leading newline.
function editorPage({ error = "", markdown = "", turnstile = null } = {}) {
  const errorHtml = error
    ? `<p class="error" role="alert">${escapeHtml(error)}</p>`
    : "";
  const check = turnstile
    ? `<div class="cf-turnstile" data-sitekey="${
      escapeHtml(turnstile.siteKey)
    }" data-appearance="interaction-only" data-callback="tinypasteVerified" data-expired-callback="tinypasteExpired"></div>`
    : "";

  return page(
    "tinypaste",
    `<main class="shell">
  ${navHtml({ showAbout: true })}
  ${errorHtml}
  <form method="post" action="/"${turnstile ? " data-check" : ""}>
    <label class="visually-hidden" for="markdown">Markdown</label>
    <textarea id="markdown" name="markdown" autofocus spellcheck="true" placeholder="# Paste Markdown">
${escapeHtml(markdown)}</textarea>
    ${check}
    <button type="submit">publish</button>
  </form>
</main>`,
    turnstile ? TURNSTILE_SCRIPTS : "",
  );
}

// view.js renders the Markdown in the browser. Until it has, or for good if
// JavaScript is off or view.js fails to load, the page shows it as it is.
const RENDER_SCRIPTS =
  `<script>document.documentElement.classList.add("js")</script>
<script type="module" src="/view.js" onerror="document.documentElement.classList.remove('js')"></script>`;

// The HTML parser drops a newline right after <pre>, so the one written there
// keeps a paste's own leading newline.
function markdownPage(title, markdown, { nav = "", head = "" } = {}) {
  return page(
    title,
    `<main class="shell">
  ${nav}
  <article class="markdown" data-markdown><pre class="markdown-source">
${escapeHtml(markdown)}</pre></article>
</main>`,
    RENDER_SCRIPTS,
    head,
  );
}

function aboutPage() {
  return markdownPage("tinypaste readme", README, { nav: navHtml() });
}

function viewPage(paste, canonicalUrl) {
  const preview = socialPreviewFromMarkdown(paste.markdown);
  const title = escapeHtml(preview.title);
  const description = escapeHtml(preview.description);
  const url = escapeHtml(canonicalUrl);

  return markdownPage(preview.title, paste.markdown, {
    head: `<meta name="robots" content="${NOT_FOR_SEARCH}">
<meta name="description" content="${description}">
<link rel="canonical" href="${url}">
<meta property="og:type" content="article">
<meta property="og:site_name" content="tinypaste">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<meta property="og:url" content="${url}">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="${title}">
<meta name="twitter:description" content="${description}">`,
  });
}

export async function getPaste(db, id) {
  return await db
    .prepare("SELECT created_at AS createdAt, markdown FROM pastes WHERE id = ?")
    .bind(id)
    .first();
}

// Stores a paste under `id`, unless a paste with the same Markdown (by hash)
// exists. Returns { id, created } for the paste that has the Markdown, or
// null if `id` is taken by another one.
export async function savePaste(db, id, paste) {
  const hash = paste.hash ?? null;
  const { meta } = await db
    .prepare(
      `INSERT INTO pastes (id, created_at, markdown, hash)
       SELECT ?1, ?2, ?3, ?4
       WHERE ?4 IS NULL OR NOT EXISTS (SELECT 1 FROM pastes WHERE hash = ?4)
       ON CONFLICT (id) DO NOTHING`,
    )
    .bind(id, paste.createdAt, paste.markdown, hash)
    .run();

  if (meta.changes === 1) {
    return { id, created: true };
  }

  if (hash) {
    const existing = await db
      .prepare("SELECT id FROM pastes WHERE hash = ? LIMIT 1")
      .bind(hash)
      .first();

    if (existing) {
      return { id: existing.id, created: false };
    }
  }

  return null;
}

function hasWindowLimits(config) {
  return Boolean(config.maxPastesPerWindow || config.maxBytesPerWindow);
}

// Counts a post against its visitor's limit and, when the limits on all new
// pastes are on, reads how many there were in this window.
async function countPost(db, key, config) {
  const windowSeconds = config.rateLimitWindowSeconds;
  const now = Math.floor(Date.now() / 1000);
  const windowStart = Math.floor(now / windowSeconds) * windowSeconds;
  const resetSeconds = windowStart + windowSeconds - now;
  const statements = [
    // Counts from earlier windows are no longer needed.
    db.prepare("DELETE FROM rate_limits WHERE window_start < ?").bind(
      windowStart,
    ),
    db.prepare(
      `INSERT INTO rate_limits (window_start, ip, count) VALUES (?, ?, 1)
       ON CONFLICT (window_start, ip) DO UPDATE SET count = count + 1
       RETURNING count`,
    ).bind(windowStart, key),
  ];

  if (hasWindowLimits(config)) {
    statements.push(
      db.prepare("DELETE FROM totals WHERE window_start < ?").bind(windowStart),
      db.prepare("SELECT pastes, bytes FROM totals WHERE window_start = ?")
        .bind(windowStart),
    );
  }

  const results = await db.batch(statements);
  const count = results[1].results[0].count;

  return {
    rate: {
      allowed: count <= config.rateLimitPosts,
      remaining: Math.max(0, config.rateLimitPosts - count),
      resetSeconds,
    },
    totals: results[3]?.results[0] ?? { pastes: 0, bytes: 0 },
    windowStart,
  };
}

async function addToTotals(db, windowStart, bytes) {
  await db
    .prepare(
      `INSERT INTO totals (window_start, pastes, bytes) VALUES (?, 1, ?)
       ON CONFLICT (window_start) DO UPDATE
       SET pastes = pastes + 1, bytes = bytes + excluded.bytes`,
    )
    .bind(windowStart, bytes)
    .run();
}

// Cloudflare sets this header on every request that reaches a Worker.
function clientIp(request) {
  return request.headers.get("cf-connecting-ip") || "unknown";
}

// What the rate limit counts: an IPv4 address, or the /64 network of an IPv6
// one, since a single connection usually has a whole /64 to pick addresses
// from.
export function rateLimitKey(ip) {
  if (!ip.includes(":")) {
    return ip;
  }

  const mapped = ip.match(/^::(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/i);

  if (mapped) {
    return mapped[1];
  }

  const [head, tail] = ip.toLowerCase().split("::");
  const groups = head ? head.split(":") : [];

  if (tail !== undefined) {
    const tailGroups = tail ? tail.split(":") : [];
    const missing = Math.max(0, 8 - groups.length - tailGroups.length);
    groups.push(...Array(missing).fill("0"), ...tailGroups);
  }

  const network = groups
    .slice(0, 4)
    .map((group) => (parseInt(group, 16) || 0).toString(16));

  return `${network.join(":")}::/64`;
}

// BLOCKED_ASNS refuses posts from whole networks, for spam that takes a new
// IP address for every post, which a per-IP limit cannot stop. Reading stays
// open to everyone.
function assertPostingAllowed(request, config) {
  if (config.blockedAsns.has(request.cf?.asn)) {
    throw makeHttpError(
      403,
      "Publishing from this network is blocked because of spam. If you use a VPN or a privacy relay, turn it off to publish.",
    );
  }
}

// BLOCKED_LINK_HOSTS refuses pastes that mention those sites, and
// BLOCKED_WORDS pastes that contain those words or phrases. A post that has
// not passed Turnstile may also have at most MAX_LINKS_PER_HOST links to one
// site: link lists can still be published from the page.
function assertContentAllowed(request, markdown, config, verified) {
  if (config.blockedLinkHosts?.test(markdown)) {
    throw makeHttpError(
      422,
      "This paste links to a site that tinypaste does not accept links to.",
    );
  }

  if (config.blockedWords?.test(markdown)) {
    throw makeHttpError(
      422,
      "This paste contains text that tinypaste does not accept.",
    );
  }

  if (
    !verified && config.maxLinksPerHost &&
    mostLinksToOneHost(markdown) > config.maxLinksPerHost
  ) {
    const fromPage = config.turnstile
      ? ` Publish it from ${publicUrl(request, config, "/")} instead.`
      : "";

    throw makeHttpError(
      422,
      `This paste has too many links to one site.${fromPage}`,
    );
  }
}

// MAX_PASTES_PER_WINDOW and MAX_BYTES_PER_WINDOW cap new pastes across all
// visitors, so a flood from many addresses cannot fill the database.
function assertRoomLeft(totals, bytes, config, resetSeconds) {
  const full =
    (config.maxPastesPerWindow &&
      totals.pastes >= config.maxPastesPerWindow) ||
    (config.maxBytesPerWindow &&
      totals.bytes + bytes > config.maxBytesPerWindow);

  if (full) {
    const minutes = Math.max(1, Math.ceil(resetSeconds / 60));
    const error = makeHttpError(
      503,
      `tinypaste is taking too many new pastes right now. Try again in ${minutes} minute${
        minutes === 1 ? "" : "s"
      }.`,
    );
    error.resetSeconds = resetSeconds;
    throw error;
  }
}

async function createPaste(request, db, config, verifyHuman, { fromPage }) {
  assertPostingAllowed(request, config);

  const ip = clientIp(request);
  const { rate, totals, windowStart } = await countPost(
    db,
    rateLimitKey(ip),
    config,
  );

  if (!rate.allowed) {
    const error = makeHttpError(
      429,
      `Rate limit exceeded. Retry in ${rate.resetSeconds} seconds.`,
    );
    error.resetSeconds = rate.resetSeconds;
    throw error;
  }

  const { markdown, token } = await readSubmission(
    request,
    Math.min(config.maxMarkdownBytes, MAX_STORABLE_MARKDOWN_BYTES),
  );

  try {
    if (!markdown.trim()) {
      throw makeHttpError(400, "Markdown cannot be empty.");
    }

    const checked = fromPage && config.turnstile;
    const verified = checked &&
      await verifyHuman(config.turnstile.secretKey, token, ip);

    if (checked && !verified) {
      throw makeHttpError(
        403,
        "The check that you are a person did not finish. Publish again.",
      );
    }

    assertContentAllowed(request, markdown, config, verified);

    const bytes = byteLength(markdown);
    assertRoomLeft(totals, bytes, config, rate.resetSeconds);

    const paste = {
      createdAt: new Date().toISOString(),
      markdown,
      hash: await markdownHash(markdown),
    };

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const id = makeId(config.idLength);

      if (RESERVED_IDS.has(id.toLowerCase())) {
        continue;
      }

      const saved = await savePaste(db, id, paste);

      if (saved) {
        if (saved.created && hasWindowLimits(config)) {
          await addToTotals(db, windowStart, bytes);
        }

        return { ...saved, rate };
      }
    }

    throw makeHttpError(503, "Could not allocate a paste id.");
  } catch (error) {
    // So the form can show the text again.
    error.markdown = markdown;
    throw error;
  }
}

function acceptsJson(request) {
  const accept = request.headers.get("accept") || "";

  return accept.split(",").some((part) => {
    const type = part.split(";")[0].trim().toLowerCase();
    return type === "application/json" || type.endsWith("+json");
  });
}

function handleError(error, request, config) {
  const status = error.status || 500;
  const message = status === 500 ? "Internal server error." : error.message;
  const headers = {};
  const url = new URL(request.url);
  const isApiRequest = url.pathname === "/api/pastes";

  if ((status === 429 || status === 503) && error.resetSeconds) {
    headers["retry-after"] = String(error.resetSeconds);
  }

  if (isApiRequest) {
    Object.assign(headers, corsHeaders());
    if (acceptsJson(request)) {
      return response(
        JSON.stringify({ error: message }),
        status,
        "application/json; charset=utf-8",
        headers,
      );
    }
  }

  if (
    request.method === "POST" && url.pathname === "/" &&
    (status < 500 || status === 503)
  ) {
    return response(
      editorPage({
        error: message,
        markdown: error.markdown ?? "",
        turnstile: config.turnstile,
      }),
      status,
      "text/html; charset=utf-8",
      headers,
    );
  }

  return response(`${message}\n`, status, "text/plain; charset=utf-8", headers);
}

// /style.css, /view.js and the renderer's chunks are static files (dist/),
// which Cloudflare serves without running the Worker. Settings missing from
// `config` take their defaults, and `verifyHuman` checks Turnstile tokens.
export function createHandler({
  db,
  config: settings = {},
  verifyHuman = verifyTurnstile,
}) {
  if (!db) {
    throw new Error("A D1 database is required.");
  }

  const config = { ...configFromEnv(), ...settings };

  return async (request) => {
    const url = new URL(request.url);
    const { pathname } = url;

    try {
      if (request.method === "GET" && pathname === "/health") {
        return response("ok\n");
      }

      if (request.method === "GET" && pathname === "/favicon.ico") {
        return new Response(null, { status: 204 });
      }

      if (request.method === "GET" && pathname === "/") {
        return response(
          editorPage({ turnstile: config.turnstile }),
          200,
          "text/html; charset=utf-8",
        );
      }

      if (request.method === "GET" && pathname === "/about") {
        return response(aboutPage(), 200, "text/html; charset=utf-8");
      }

      if (request.method === "POST" && pathname === "/") {
        const { id } = await createPaste(request, db, config, verifyHuman, {
          fromPage: true,
        });
        return new Response(null, {
          status: 303,
          headers: { location: `/${id}` },
        });
      }

      if (request.method === "POST" && pathname === "/api/pastes") {
        const { id, created, rate } = await createPaste(
          request,
          db,
          config,
          verifyHuman,
          { fromPage: false },
        );
        const url = publicUrl(request, config, `/${id}`);
        const headers = corsHeaders({
          "x-ratelimit-limit": String(config.rateLimitPosts),
          "x-ratelimit-remaining": String(rate.remaining),
          "x-ratelimit-reset": String(rate.resetSeconds),
        });
        // An existing paste with the same Markdown is answered with 200.
        const status = created ? 201 : 200;

        if (acceptsJson(request)) {
          return response(
            JSON.stringify({ id, url }),
            status,
            "application/json; charset=utf-8",
            headers,
          );
        }

        return response(`${url}\n`, status, "text/plain; charset=utf-8", headers);
      }

      if (request.method === "OPTIONS" && pathname === "/api/pastes") {
        return new Response(null, {
          status: 204,
          headers: corsHeaders(),
        });
      }

      const rawMatch = pathname.match(/^\/([0-9a-zA-Z]+)\.md$/);

      if (request.method === "GET" && rawMatch) {
        const paste = await getPaste(db, rawMatch[1]);

        if (!paste) {
          throw makeHttpError(404, "Paste not found.");
        }

        return response(paste.markdown, 200, "text/markdown; charset=utf-8", {
          "x-robots-tag": NOT_FOR_SEARCH,
        });
      }

      const viewMatch = pathname.match(/^\/([0-9a-zA-Z]+)$/);

      if (request.method === "GET" && viewMatch) {
        const paste = await getPaste(db, viewMatch[1]);

        if (!paste) {
          throw makeHttpError(404, "Paste not found.");
        }

        const canonicalUrl = publicUrl(request, config, pathname);
        return response(
          viewPage(paste, canonicalUrl),
          200,
          "text/html; charset=utf-8",
          { "x-robots-tag": NOT_FOR_SEARCH },
        );
      }

      return response("Not found.\n", 404);
    } catch (error) {
      if (!error.status || error.status >= 500) {
        console.error(error);
      }

      return handleError(error, request, config);
    }
  };
}
