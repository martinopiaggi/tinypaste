import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  configFromEnv,
  createHandler,
  MAX_STORABLE_MARKDOWN_BYTES,
  rateLimitKey,
  savePaste,
} from "../src/app.js";
import { hostPattern } from "../src/links.js";
import { wordPattern } from "../src/words.js";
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

const TURNSTILE = { siteKey: "site-key-for-tests", secretKey: "secret" };

function handlerWith(overrides = {}, verifyHuman) {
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
    verifyHuman,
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

// Posts the page's form, as a browser does.
function postForm(handler, fields, { ip = "203.0.113.1" } = {}) {
  return handler(
    new Request("https://tnypst.example/", {
      method: "POST",
      headers: { "cf-connecting-ip": ip },
      body: new URLSearchParams(fields),
      redirect: "manual",
    }),
  );
}

// The text the form's textarea starts with, as the browser reads it.
function textareaText(html) {
  const match = html.match(/<textarea[^>]*>\n([\s\S]*?)<\/textarea>/);
  return match[1]
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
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

    expect(await savePaste(env.DB, "abc1234", first)).toEqual({
      id: "abc1234",
      created: true,
    });
    expect(
      await savePaste(env.DB, "abc1234", { ...first, markdown: "# Two" }),
    ).toBe(null);

    const row = await env.DB.prepare(
      "SELECT markdown FROM pastes WHERE id = 'abc1234'",
    ).first();
    expect(row.markdown).toBe("# One");
  });
});

describe("search engines", () => {
  it("are asked not to index paste pages or follow their links", async () => {
    const handler = handlerWith();
    const id = await publish(handler, "# Not for search\n\nhttps://example.com");

    const page = await handler(new Request(`https://tnypst.example/${id}`));
    expect(page.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(await page.text()).toContain(
      '<meta name="robots" content="noindex, nofollow">',
    );

    const raw = await handler(new Request(`https://tnypst.example/${id}.md`));
    expect(raw.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    await raw.body?.cancel();
  });

  it("may index the home and about pages", async () => {
    const handler = handlerWith();

    for (const path of ["/", "/about"]) {
      const response = await handler(new Request(`https://tnypst.example${path}`));
      expect(response.headers.get("x-robots-tag"), path).toBe(null);
      expect(await response.text(), path).not.toContain('name="robots"');
    }
  });
});

describe("duplicates", () => {
  it("posting the same Markdown again returns the existing paste", async () => {
    const handler = handlerWith();
    const markdown = "# Twice\n\nThe same text, posted twice.";

    const first = await postPaste(handler, markdown);
    expect(first.status).toBe(201);
    const { id, url } = await first.json();

    const again = await postPaste(handler, markdown, { ip: "198.51.100.9" });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ id, url });

    const form = await postForm(handler, { markdown });
    expect(form.status).toBe(303);
    expect(form.headers.get("location")).toBe(`/${id}`);

    const rows = await env.DB.prepare(
      "SELECT count(*) AS n FROM pastes WHERE markdown = ?",
    ).bind(markdown).first();
    expect(rows.n).toBe(1);
  });

  it("ignore \\r\\n versus \\n, as the form and a script send them", async () => {
    const handler = handlerWith();
    const fromScript = await publish(handler, "# Line ends\n\nsame text\n");

    const form = await postForm(handler, {
      markdown: "# Line ends\r\n\r\nsame text\r\n",
    });
    expect(form.headers.get("location")).toBe(`/${fromScript}`);
  });

  it("any difference, even whitespace, makes a new paste", async () => {
    const handler = handlerWith();
    const one = await publish(handler, "# Almost the same");
    const two = await publish(handler, "# Almost the same\n");

    expect(two).not.toBe(one);
  });

  it("are not looked up for pastes stored without a hash", async () => {
    const markdown = "# Stored before hashes";
    await savePaste(env.DB, "old0001", {
      createdAt: "2026-01-02T03:04:05.000Z",
      markdown,
    });

    const id = await publish(handlerWith(), markdown);
    expect(id).not.toBe("old0001");
  });
});

describe("the form", () => {
  it("shows the text again when publishing fails", async () => {
    const handler = handlerWith({
      blockedLinkHosts: hostPattern("blocked.example"),
    });
    const markdown = '\n# Keep me\n\n<b>"quoted"</b> & https://blocked.example';

    const response = await postForm(handler, { markdown });
    const html = await response.text();

    expect(response.status).toBe(422);
    expect(html).toContain('<p class="error" role="alert">');
    expect(textareaText(html)).toBe(markdown);
  });

  it("starts empty", async () => {
    const response = await handlerWith()(new Request("https://tnypst.example/"));
    expect(textareaText(await response.text())).toBe("");
  });
});

describe("Turnstile on the form", () => {
  it("is on only with both keys", async () => {
    const on = await handlerWith({ turnstile: TURNSTILE })(
      new Request("https://tnypst.example/"),
    );
    const html = await on.text();
    expect(html).toContain('data-sitekey="site-key-for-tests"');
    expect(html).toContain("challenges.cloudflare.com/turnstile/v0/api.js");
    expect(html).toContain("<form method=\"post\" action=\"/\" data-check>");

    const off = await handlerWith()(new Request("https://tnypst.example/"));
    expect(await off.text()).not.toContain("turnstile");

    expect(configFromEnv({ TURNSTILE_SITE_KEY: "a" }).turnstile).toBe(null);
    expect(
      configFromEnv({ TURNSTILE_SITE_KEY: "a", TURNSTILE_SECRET_KEY: "b" })
        .turnstile,
    ).toEqual({ siteKey: "a", secretKey: "b" });
  });

  it("publishes from the page once the token checks out", async () => {
    const calls = [];
    const handler = handlerWith({ turnstile: TURNSTILE }, (...args) => {
      calls.push(args);
      return args[1] === "good-token";
    });

    const response = await postForm(
      handler,
      { markdown: "# Checked", "cf-turnstile-response": "good-token" },
      { ip: "192.0.2.10" },
    );

    expect(response.status).toBe(303);
    expect(calls).toEqual([["secret", "good-token", "192.0.2.10"]]);
  });

  it("refuses the page's post without a valid token, keeping the text", async () => {
    const handler = handlerWith({ turnstile: TURNSTILE }, () => false);

    const response = await postForm(handler, {
      markdown: "# Unchecked",
      "cf-turnstile-response": "bad-token",
    });
    const html = await response.text();

    expect(response.status).toBe(403);
    expect(html).toContain("did not finish");
    expect(textareaText(html)).toBe("# Unchecked");
    expect(html).toContain('data-sitekey="site-key-for-tests"');
  });

  it("leaves the API alone", async () => {
    const handler = handlerWith({ turnstile: TURNSTILE }, () => false);
    expect((await postPaste(handler, "# From a script")).status).toBe(201);
  });
});

describe("links", () => {
  it("to blocked sites are refused, through the API and the form", async () => {
    const handler = handlerWith({
      blockedLinkHosts: hostPattern("blocked.example, spam-*.example"),
    });

    for (
      const markdown of [
        "[site](https://www.blocked.example/page)",
        "bare blocked.example too",
        "https://shop.spam-anything.example/",
      ]
    ) {
      const api = await postPaste(handler, markdown);
      expect(api.status, markdown).toBe(422);
      expect((await api.json()).error).toMatch(/does not accept links/);
    }

    const fine = await postPaste(handler, "# Fine\n\nhttps://notblocked.example");
    expect(fine.status).toBe(201);
  });

  it("blocked words or phrases are refused, keeping the form's text", async () => {
    const handler = handlerWith({
      blockedWords: wordPattern("cheap widgets | widget * sale"),
    });

    const api = await postPaste(handler, "# Shop\n\nThe best CHEAP\nwidgets.");
    expect(api.status).toBe(422);
    expect((await api.json()).error).toBe(
      "This paste contains text that tinypaste does not accept.",
    );

    const form = await postForm(handler, {
      markdown: "# Shop\n\nBig widget clearance sale",
    });
    expect(form.status).toBe(422);
    expect(textareaText(await form.text())).toBe(
      "# Shop\n\nBig widget clearance sale",
    );

    const fine = await postPaste(handler, "# Shop\n\nwidgets, but not cheap ones");
    expect(fine.status).toBe(201);
  });

  it("to one site are limited when MAX_LINKS_PER_HOST is set", async () => {
    const handler = handlerWith({ maxLinksPerHost: 3 });
    const links = (n) =>
      Array.from({ length: n }, (_, i) => `- https://many.example/${i}`)
        .join("\n");

    expect((await postPaste(handler, `# Three\n\n${links(3)}`)).status)
      .toBe(201);

    const four = await postPaste(handler, `# Four\n\n${links(4)}`);
    expect(four.status).toBe(422);
    expect((await four.json()).error).toBe(
      "This paste has too many links to one site.",
    );

    // Code is not links.
    const code = await postPaste(
      handler,
      `# Code\n\n\`\`\`\n${links(10)}\n\`\`\``,
    );
    expect(code.status).toBe(201);
  });

  it("past that limit can still be published from the page with Turnstile", async () => {
    const handler = handlerWith(
      { maxLinksPerHost: 2, turnstile: TURNSTILE },
      () => true,
    );
    const markdown = [1, 2, 3].map((n) => `https://list.example/${n}`).join(
      "\n",
    );

    const api = await postPaste(handler, markdown);
    expect(api.status).toBe(422);
    expect((await api.json()).error).toBe(
      "This paste has too many links to one site. Publish it from https://tnypst.example/ instead.",
    );

    const form = await postForm(handler, {
      markdown,
      "cf-turnstile-response": "token",
    });
    expect(form.status).toBe(303);
  });
});

describe("limits on all new pastes", () => {
  it("MAX_PASTES_PER_WINDOW answers 503 with Retry-After once reached", async () => {
    await env.DB.prepare("DELETE FROM totals").run();
    const handler = handlerWith({ maxPastesPerWindow: 2 });

    expect((await postPaste(handler, "# Cap 1", { ip: "192.0.2.21" })).status)
      .toBe(201);
    expect((await postPaste(handler, "# Cap 2", { ip: "192.0.2.22" })).status)
      .toBe(201);

    const full = await postPaste(handler, "# Cap 3", { ip: "192.0.2.23" });
    expect(full.status).toBe(503);
    expect(Number(full.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await full.json()).error).toMatch(/too many new pastes/);

    const form = await postForm(handler, { markdown: "# Cap from the page" });
    expect(form.status).toBe(503);
    expect(textareaText(await form.text())).toBe("# Cap from the page");
  });

  it("MAX_BYTES_PER_WINDOW counts the bytes of new pastes", async () => {
    await env.DB.prepare("DELETE FROM totals").run();
    const handler = handlerWith({ maxBytesPerWindow: 12 });

    expect((await postPaste(handler, "# 12345")).status).toBe(201);
    expect((await postPaste(handler, "# 6789")).status).toBe(503);
    expect((await postPaste(handler, "# 67")).status).toBe(201);
  });

  it("are not counted when off", async () => {
    await env.DB.prepare("DELETE FROM totals").run();
    await publish(handlerWith(), "# Uncounted");

    const totals = await env.DB.prepare("SELECT count(*) AS n FROM totals")
      .first();
    expect(totals.n).toBe(0);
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

  it("counts an IPv6 visitor by its /64 network", async () => {
    const handler = handlerWith({ rateLimitPosts: 2 });

    expect((await postPaste(handler, "# v6 1", { ip: "2001:db8:7:1::1" }))
      .status).toBe(201);
    expect(
      (await postPaste(handler, "# v6 2", { ip: "2001:db8:7:1:ffff::2" }))
        .status,
    ).toBe(201);

    const limited = await postPaste(handler, "# v6 3", {
      ip: "2001:0db8:0007:0001:abcd:1:2:3",
    });
    expect(limited.status).toBe(429);
    await limited.body?.cancel();

    expect((await postPaste(handler, "# v6 4", { ip: "2001:db8:7:2::1" }))
      .status).toBe(201);
  });

  it("keys IPv4 addresses as they are and IPv6 ones by /64", () => {
    expect(rateLimitKey("192.0.2.1")).toBe("192.0.2.1");
    expect(rateLimitKey("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(rateLimitKey("2001:0DB8:0001:0002::")).toBe("2001:db8:1:2::/64");
    expect(rateLimitKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(rateLimitKey("::ffff:192.0.2.5")).toBe("192.0.2.5");
    expect(rateLimitKey("unknown")).toBe("unknown");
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
    expect(defaults.blockedLinkHosts).toBe(null);
    expect(defaults.blockedWords).toBe(null);
    expect(defaults.idLength).toBe(7);
    expect(defaults.maxMarkdownBytes).toBe(MAX_MARKDOWN_BYTES);
    expect(defaults.maxLinksPerHost).toBe(0);
    expect(defaults.maxPastesPerWindow).toBe(0);
    expect(defaults.maxBytesPerWindow).toBe(0);
    expect(defaults.rateLimitPosts).toBe(20);
    expect(defaults.rateLimitWindowSeconds).toBe(3600);
    expect(defaults.turnstile).toBe(null);

    const set = configFromEnv({
      BASE_URL: " https://paste.example ",
      BLOCKED_ASNS: "64496, 64511 junk",
      BLOCKED_LINK_HOSTS: "one.example two.example",
      BLOCKED_WORDS: "first phrase | second\nthird one",
      ID_LENGTH: "9",
      MAX_LINKS_PER_HOST: "6",
      MAX_PASTES_PER_WINDOW: "50",
      MAX_BYTES_PER_WINDOW: "nope",
      RATE_LIMIT_POSTS: "-3",
    });
    expect(set.baseUrl).toBe("https://paste.example");
    expect([...set.blockedAsns]).toEqual([64496, 64511]);
    expect(set.blockedLinkHosts.test("see two.example")).toBe(true);
    expect(set.blockedWords.test("a THIRD  one")).toBe(true);
    expect(set.idLength).toBe(9);
    expect(set.maxLinksPerHost).toBe(6);
    expect(set.maxPastesPerWindow).toBe(50);
    expect(set.maxBytesPerWindow).toBe(0);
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
