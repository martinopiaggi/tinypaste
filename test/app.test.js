import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  configFromEnv,
  createHandler,
  MAX_STORABLE_MARKDOWN_BYTES,
  savePaste,
} from "../src/app.js";
import { socialPreviewFromMarkdown } from "../src/markdown.js";

const encoder = new TextEncoder();
const MAX_MARKDOWN_BYTES = 128 * 1024;

function byteLength(value) {
  return encoder.encode(value).byteLength;
}

// Reports where long texts diverge instead of printing them whole.
function expectSameText(actual, expected) {
  if (actual === expected) {
    return;
  }

  let index = 0;

  while (actual[index] === expected[index]) {
    index += 1;
  }

  throw new Error(
    `Texts differ at index ${index} (lengths ${actual.length} and ${expected.length})`,
  );
}

// prefix, then unit repeated, then ASCII padding: exactly targetBytes of UTF-8.
function markdownOfBytes(prefix, unit, targetBytes) {
  const room = targetBytes - byteLength(prefix);
  const count = Math.floor(room / byteLength(unit));
  return prefix + unit.repeat(count) +
    "x".repeat(room - count * byteLength(unit));
}

function handlerWith(overrides = {}) {
  return createHandler({
    db: env.DB,
    config: {
      baseUrl: "https://tnypst.example",
      blockedAsns: new Set(),
      idLength: 7,
      maxMarkdownBytes: MAX_MARKDOWN_BYTES,
      rateLimitPosts: 1000,
      rateLimitWindowSeconds: 3600,
      ...overrides,
    },
  });
}

function postPaste(handler, markdown, { ip = "203.0.113.1", cf } = {}) {
  return handler(
    new Request("https://tnypst.example/api/pastes", {
      method: "POST",
      headers: {
        "content-type": "text/plain; charset=utf-8",
        accept: "application/json",
        "cf-connecting-ip": ip,
      },
      body: markdown,
      cf,
    }),
  );
}

async function publish(handler, markdown) {
  const response = await postPaste(handler, markdown);
  const body = await response.json();

  if (response.status !== 201) {
    throw new Error(`Expected 201, got ${response.status}: ${body.error}`);
  }

  return body.id;
}

async function fetchPath(handler, path, init) {
  const response = await handler(
    new Request(`https://tnypst.example${path}`, init),
  );
  return { status: response.status, text: await response.text() };
}

// The Markdown a page carries for view.js, as the browser reads it.
function embeddedMarkdown(html) {
  const match = html.match(/<pre class="markdown-source">\n([\s\S]*?)<\/pre>/);
  return match[1]
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
}

describe("link previews", () => {
  it("use plain Markdown text", () => {
    const preview = socialPreviewFromMarkdown(
      "# A **useful** title\n\nRead [the guide](https://example.com) before running `deploy`.",
    );

    expect(preview.title).toBe("A useful title");
    expect(preview.description).toBe(
      "A useful title Read the guide before running deploy.",
    );
  });

  it("truncate long descriptions on a word boundary", () => {
    const preview = socialPreviewFromMarkdown(
      `# Title\n\n${"preview ".repeat(40)}`,
    );

    expect([...preview.description].length).toBeLessThanOrEqual(200);
    expect(preview.description.endsWith("preview…")).toBe(true);
  });

  it("come from the start of a long paste", () => {
    const preview = socialPreviewFromMarkdown(
      `# Long\n\n${"word ".repeat(200_000)}`,
    );

    expect(preview.title).toBe("Long");
    expect(preview.description.startsWith("Long word word")).toBe(true);
  });
});

describe("paste pages", () => {
  it("include escaped Open Graph and Twitter metadata", async () => {
    const handler = handlerWith();
    const id = await publish(
      handler,
      '# Cats & Dogs\n\nA "shareable" <preview>.',
    );
    const { status, text } = await fetchPath(handler, `/${id}`);

    expect(status).toBe(200);
    expect(text).toContain(
      '<meta property="og:title" content="Cats &amp; Dogs">',
    );
    expect(text).toContain(
      'content="Cats &amp; Dogs A “shareable” &lt;preview&gt;."',
    );
    expect(text).toContain(
      `<meta property="og:url" content="https://tnypst.example/${id}">`,
    );
    expect(text).toContain('<meta name="twitter:card" content="summary">');
    expect(text).toContain(
      `<link rel="canonical" href="https://tnypst.example/${id}">`,
    );
  });

  it("carry the Markdown for the browser to render, not HTML", async () => {
    const handler = handlerWith();
    const markdown = '# Hi\n\n<b>bold</b> & "quoted" </pre> text';
    const id = await publish(handler, markdown);
    const { text } = await fetchPath(handler, `/${id}`);

    expect(embeddedMarkdown(text)).toBe(markdown);
    expect(text).not.toContain("<h1>");
    expect(text).not.toContain("<b>bold</b>");
    expect(text).toContain('<script type="module" src="/view.js"');
    expect(text).toContain('classList.add("js")');
  });

  it("keep a paste's leading newline through the HTML parser", async () => {
    const handler = handlerWith();
    const id = await publish(handler, "\n\n# Title");
    const { text } = await fetchPath(handler, `/${id}`);

    // The parser drops one newline after <pre>, so the page writes an extra.
    expect(text).toContain('<pre class="markdown-source">\n\n\n# Title</pre>');
  });

  it("answer 404 for unknown pastes, and for the old .html form", async () => {
    const handler = handlerWith();
    const id = await publish(handler, "# Exists");

    expect((await fetchPath(handler, "/nope123")).status).toBe(404);
    expect((await fetchPath(handler, "/nope123.md")).status).toBe(404);
    expect((await fetchPath(handler, `/${id}.html`)).status).toBe(404);
  });
});

describe("storage", () => {
  it("an ASCII paste over 64 KiB saves and reads back intact", async () => {
    const handler = handlerWith();
    const markdown = `# Large paste\n\n${"0123456789 abcdefghij\n".repeat(3500)}`;
    expect(byteLength(markdown)).toBeGreaterThan(64 * 1024);

    const id = await publish(handler, markdown);
    const raw = await fetchPath(handler, `/${id}.md`);
    const view = await fetchPath(handler, `/${id}`);

    expect(raw.status).toBe(200);
    expectSameText(raw.text, markdown);
    expect(view.status).toBe(200);
    expectSameText(embeddedMarkdown(view.text), markdown);
  });

  it("a non-Latin-1 paste at the size limit saves and reads back intact", async () => {
    const handler = handlerWith();
    const markdown = markdownOfBytes(
      "# Unicode\n\n",
      "漢字かな🙂\n",
      MAX_MARKDOWN_BYTES,
    );
    expect(byteLength(markdown)).toBe(MAX_MARKDOWN_BYTES);

    const id = await publish(handler, markdown);
    const raw = await fetchPath(handler, `/${id}.md`);

    expect(raw.status).toBe(200);
    expectSameText(raw.text, markdown);
  });

  it("a paste over the size limit is rejected with 413", async () => {
    const handler = handlerWith();

    const ascii = await postPaste(handler, "x".repeat(MAX_MARKDOWN_BYTES + 1));
    expect(ascii.status).toBe(413);
    expect((await ascii.json()).error).toBe(
      `Markdown is too large. Limit is ${MAX_MARKDOWN_BYTES} bytes.`,
    );

    // 80,000 UTF-16 code units, but 160,000 bytes of UTF-8.
    const emoji = await postPaste(handler, "🙂".repeat(40_000));
    expect(emoji.status).toBe(413);
    await emoji.body?.cancel();

    const form = await handler(
      new Request("https://tnypst.example/", {
        method: "POST",
        headers: { "cf-connecting-ip": "203.0.113.1" },
        body: new URLSearchParams({
          markdown: "x".repeat(MAX_MARKDOWN_BYTES + 1),
        }),
      }),
    );
    expect(form.status).toBe(413);
    expect(await form.text()).toContain("Markdown is too large.");
  });

  it("MAX_MARKDOWN_BYTES is capped at what one D1 row holds", async () => {
    const handler = handlerWith({ maxMarkdownBytes: 4 * 1024 * 1024 });
    const largest = markdownOfBytes(
      "# Largest paste\n\n",
      "Grüße 🙂 ",
      MAX_STORABLE_MARKDOWN_BYTES,
    );

    const id = await publish(handler, largest);
    const raw = await fetchPath(handler, `/${id}.md`);
    expect(raw.status).toBe(200);
    expectSameText(raw.text, largest);

    const tooLarge = await postPaste(
      handler,
      "x".repeat(MAX_STORABLE_MARKDOWN_BYTES + 1),
    );
    expect(tooLarge.status).toBe(413);
    expect((await tooLarge.json()).error).toBe(
      `Markdown is too large. Limit is ${MAX_STORABLE_MARKDOWN_BYTES} bytes.`,
    );
  });

  it("a taken id is not overwritten", async () => {
    const first = { createdAt: "2026-01-02T03:04:05.000Z", markdown: "# One" };

    expect(await savePaste(env.DB, "abc1234", first)).toBe(true);
    expect(
      await savePaste(env.DB, "abc1234", { ...first, markdown: "# Two" }),
    ).toBe(false);

    const row = await env.DB.prepare(
      "SELECT markdown FROM pastes WHERE id = 'abc1234'",
    ).first();
    expect(row.markdown).toBe("# One");
  });
});

describe("rate limit", () => {
  it("counts posts per visitor IP and answers 429 with Retry-After", async () => {
    const handler = handlerWith({ rateLimitPosts: 2 });

    expect((await postPaste(handler, "# 1", { ip: "198.51.100.1" })).status)
      .toBe(201);
    expect((await postPaste(handler, "# 2", { ip: "198.51.100.1" })).status)
      .toBe(201);

    const limited = await postPaste(handler, "# 3", { ip: "198.51.100.1" });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await limited.json()).error).toMatch(/^Rate limit exceeded/);

    expect((await postPaste(handler, "# 4", { ip: "198.51.100.2" })).status)
      .toBe(201);
  });

  it("deletes the counts of earlier windows", async () => {
    await env.DB.prepare(
      "INSERT INTO rate_limits (window_start, ip, count) VALUES (0, 'old', 5)",
    ).run();

    await publish(handlerWith(), "# New window");

    const old = await env.DB.prepare(
      "SELECT count(*) AS n FROM rate_limits WHERE ip = 'old'",
    ).first();
    expect(old.n).toBe(0);
  });
});

describe("blocked networks", () => {
  it("cannot publish, through the API or the form", async () => {
    const handler = handlerWith({ blockedAsns: new Set([64496]) });

    const api = await postPaste(handler, "# Spam", {
      ip: "192.0.2.77",
      cf: { asn: 64496 },
    });
    expect(api.status).toBe(403);
    expect((await api.json()).error).toMatch(/blocked because of spam/);

    const form = await handler(
      new Request("https://tnypst.example/", {
        method: "POST",
        headers: { "cf-connecting-ip": "192.0.2.78" },
        body: new URLSearchParams({ markdown: "# Spam" }),
        cf: { asn: 64496 },
      }),
    );
    expect(form.status).toBe(403);
    expect(await form.text()).toContain('<p class="error" role="alert">');

    // Refused before counting, so nothing was written.
    const counted = await env.DB.prepare(
      "SELECT count(*) AS n FROM rate_limits WHERE ip IN ('192.0.2.77', '192.0.2.78')",
    ).first();
    expect(counted.n).toBe(0);
  });

  it("can still read, and other networks can publish", async () => {
    const handler = handlerWith({ blockedAsns: new Set([64496]) });

    const other = await postPaste(handler, "# Fine", { cf: { asn: 64510 } });
    expect(other.status).toBe(201);
    const { id } = await other.json();

    const read = await fetchPath(handler, `/${id}`, { cf: { asn: 64496 } });
    expect(read.status).toBe(200);
  });
});

describe("configuration", () => {
  it("reads the vars, with defaults for missing or invalid ones", () => {
    const defaults = configFromEnv({});
    expect(defaults.baseUrl).toBe("");
    expect([...defaults.blockedAsns]).toEqual([]);
    expect(defaults.idLength).toBe(7);
    expect(defaults.maxMarkdownBytes).toBe(MAX_MARKDOWN_BYTES);
    expect(defaults.rateLimitPosts).toBe(20);
    expect(defaults.rateLimitWindowSeconds).toBe(3600);

    const set = configFromEnv({
      BASE_URL: " https://paste.example ",
      BLOCKED_ASNS: "64496, 64511 junk",
      ID_LENGTH: "9",
      RATE_LIMIT_POSTS: "-3",
    });
    expect(set.baseUrl).toBe("https://paste.example");
    expect([...set.blockedAsns]).toEqual([64496, 64511]);
    expect(set.idLength).toBe(9);
    expect(set.rateLimitPosts).toBe(20);
  });
});

describe("the Worker as deployed", () => {
  it("serves the readme on /about", async () => {
    const response = await SELF.fetch("https://tnypst.example/about");
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('<pre class="markdown-source">\n# Tinypaste');
  });

  it("answers health checks", async () => {
    const response = await SELF.fetch("https://tnypst.example/health");
    expect(await response.text()).toBe("ok\n");
  });
});
