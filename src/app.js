// tinypaste as a Cloudflare Worker. Pastes are rows in a D1 database, and the
// browser renders them (client/view.js): the Worker only stores and serves
// Markdown, which keeps every request well inside the free plan's CPU limit.
import README from "../README.md";
import { escapeHtml, socialPreviewFromMarkdown } from "./markdown.js";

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
const encoder = new TextEncoder();

function intVar(env, name, fallback) {
  const value = Number(env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function stringVar(env, name) {
  return String(env[name] ?? "").trim();
}

// The settings, from the vars in wrangler.jsonc.
export function configFromEnv(env = {}) {
  return {
    baseUrl: stringVar(env, "BASE_URL"),
    blockedAsns: new Set(
      stringVar(env, "BLOCKED_ASNS")
        .split(/[\s,]+/)
        .map(Number)
        .filter((asn) => Number.isInteger(asn) && asn > 0),
    ),
    idLength: intVar(env, "ID_LENGTH", 7),
    maxMarkdownBytes: intVar(
      env,
      "MAX_MARKDOWN_BYTES",
      DEFAULT_MAX_MARKDOWN_BYTES,
    ),
    rateLimitPosts: intVar(env, "RATE_LIMIT_POSTS", 20),
    rateLimitWindowSeconds: intVar(env, "RATE_LIMIT_WINDOW_SECONDS", 3600),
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

function assertMarkdownSize(value, maxMarkdownBytes) {
  if (byteLength(value) <= maxMarkdownBytes) {
    return;
  }

  throw makeHttpError(
    413,
    `Markdown is too large. Limit is ${maxMarkdownBytes} bytes.`,
  );
}

async function extractMarkdown(request, maxMarkdownBytes) {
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

    return value;
  }

  if (
    contentType.includes("application/x-www-form-urlencoded") ||
    contentType.includes("multipart/form-data")
  ) {
    const form = await request.formData();
    const value = form.get("markdown");

    if (typeof value !== "string") {
      throw makeHttpError(400, "Expected Markdown in the markdown form field.");
    }

    assertMarkdownSize(value, maxMarkdownBytes);

    return value;
  }

  const value = await request.text();

  assertMarkdownSize(value, maxMarkdownBytes);

  return value;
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

function editorPage(error = "") {
  const errorHtml = error
    ? `<p class="error" role="alert">${escapeHtml(error)}</p>`
    : "";

  return page(
    "tinypaste",
    `<main class="shell">
  ${navHtml({ showAbout: true })}
  ${errorHtml}
  <form method="post" action="/">
    <label class="visually-hidden" for="markdown">Markdown</label>
    <textarea id="markdown" name="markdown" autofocus spellcheck="true" placeholder="# Paste Markdown"></textarea>
    <button type="submit">publish</button>
  </form>
</main>`,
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
    head: `<meta name="description" content="${description}">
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

// Writes a new paste. Returns false if the id is taken.
export async function savePaste(db, id, paste) {
  const { meta } = await db
    .prepare(
      `INSERT INTO pastes (id, created_at, markdown) VALUES (?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
    )
    .bind(id, paste.createdAt, paste.markdown)
    .run();

  return meta.changes === 1;
}

async function hitRate(db, ip, limit, windowSeconds) {
  const now = Math.floor(Date.now() / 1000);
  const windowStart = Math.floor(now / windowSeconds) * windowSeconds;
  const resetSeconds = windowStart + windowSeconds - now;
  const [, counted] = await db.batch([
    // Counts from earlier windows are no longer needed.
    db.prepare("DELETE FROM rate_limits WHERE window_start < ?").bind(
      windowStart,
    ),
    db.prepare(
      `INSERT INTO rate_limits (window_start, ip, count) VALUES (?, ?, 1)
       ON CONFLICT (window_start, ip) DO UPDATE SET count = count + 1
       RETURNING count`,
    ).bind(windowStart, ip),
  ]);
  const count = counted.results[0].count;

  return {
    allowed: count <= limit,
    remaining: Math.max(0, limit - count),
    resetSeconds,
  };
}

// Cloudflare sets this header on every request that reaches a Worker.
function clientIp(request) {
  return request.headers.get("cf-connecting-ip") || "unknown";
}

// BLOCKED_ASNS refuses posts from whole networks. Spam has come from
// Cloudflare WARP addresses (AS13335), each post from a new one, which a
// per-IP limit cannot stop. Reading stays open to everyone.
function assertPostingAllowed(request, config) {
  if (config.blockedAsns.has(request.cf?.asn)) {
    throw makeHttpError(
      403,
      "Publishing from this network is blocked because of spam. If you use a VPN or a privacy relay such as Cloudflare WARP, turn it off to publish.",
    );
  }
}

async function createPaste(request, db, config) {
  assertPostingAllowed(request, config);

  const rate = await hitRate(
    db,
    clientIp(request),
    config.rateLimitPosts,
    config.rateLimitWindowSeconds,
  );

  if (!rate.allowed) {
    const error = makeHttpError(
      429,
      `Rate limit exceeded. Retry in ${rate.resetSeconds} seconds.`,
    );
    error.resetSeconds = rate.resetSeconds;
    throw error;
  }

  const markdown = await extractMarkdown(
    request,
    Math.min(config.maxMarkdownBytes, MAX_STORABLE_MARKDOWN_BYTES),
  );

  if (!markdown.trim()) {
    throw makeHttpError(400, "Markdown cannot be empty.");
  }

  const paste = {
    createdAt: new Date().toISOString(),
    markdown,
  };

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const id = makeId(config.idLength);

    if (RESERVED_IDS.has(id.toLowerCase())) {
      continue;
    }

    if (await savePaste(db, id, paste)) {
      return { id, paste, rate };
    }
  }

  throw makeHttpError(503, "Could not allocate a paste id.");
}

function acceptsJson(request) {
  const accept = request.headers.get("accept") || "";

  return accept.split(",").some((part) => {
    const type = part.split(";")[0].trim().toLowerCase();
    return type === "application/json" || type.endsWith("+json");
  });
}

function handleError(error, request) {
  const status = error.status || 500;
  const message = status === 500 ? "Internal server error." : error.message;
  const headers = {};
  const url = new URL(request.url);
  const isApiRequest = url.pathname === "/api/pastes";

  if (status === 429 && error.resetSeconds) {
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

  if (request.method === "POST" && url.pathname === "/" && status < 500) {
    return response(
      editorPage(message),
      status,
      "text/html; charset=utf-8",
      headers,
    );
  }

  return response(`${message}\n`, status, "text/plain; charset=utf-8", headers);
}

// /style.css, /view.js and the renderer's chunks are static files (dist/),
// which Cloudflare serves without running the Worker.
export function createHandler({ db, config }) {
  if (!db) {
    throw new Error("A D1 database is required.");
  }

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
        return response(editorPage(), 200, "text/html; charset=utf-8");
      }

      if (request.method === "GET" && pathname === "/about") {
        return response(aboutPage(), 200, "text/html; charset=utf-8");
      }

      if (request.method === "POST" && pathname === "/") {
        const { id } = await createPaste(request, db, config);
        return new Response(null, {
          status: 303,
          headers: { location: `/${id}` },
        });
      }

      if (request.method === "POST" && pathname === "/api/pastes") {
        const { id, rate } = await createPaste(request, db, config);
        const url = publicUrl(request, config, `/${id}`);
        const headers = corsHeaders({
          "x-ratelimit-limit": String(config.rateLimitPosts),
          "x-ratelimit-remaining": String(rate.remaining),
          "x-ratelimit-reset": String(rate.resetSeconds),
        });

        if (acceptsJson(request)) {
          return response(
            JSON.stringify({ id, url }),
            201,
            "application/json; charset=utf-8",
            headers,
          );
        }

        return response(`${url}\n`, 201, "text/plain; charset=utf-8", headers);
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

        return response(paste.markdown, 200, "text/markdown; charset=utf-8");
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
        );
      }

      return response("Not found.\n", 404);
    } catch (error) {
      if (!error.status || error.status >= 500) {
        console.error(error);
      }

      return handleError(error, request);
    }
  };
}
