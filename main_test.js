import {
  configFromEnv,
  createHandler,
  MAX_STORABLE_MARKDOWN_BYTES,
  renderMarkdown,
  socialPreviewFromMarkdown,
  VIEW_SCRIPT,
} from "./main.js";

const encoder = new TextEncoder();
const MAX_MARKDOWN_BYTES = 128 * 1024;

function assertEquals(actual, expected) {
  if (actual !== expected) {
    throw new Error(
      `Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function assertStringIncludes(actual, expected) {
  if (!actual.includes(expected)) {
    throw new Error(`Expected string to include ${JSON.stringify(expected)}`);
  }
}

// Reports where long texts diverge instead of printing them whole.
function assertSameText(actual, expected) {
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

function byteLength(value) {
  return encoder.encode(value).byteLength;
}

// prefix, then unit repeated, then ASCII padding: exactly targetBytes of UTF-8.
function markdownOfBytes(prefix, unit, targetBytes) {
  const room = targetBytes - byteLength(prefix);
  const count = Math.floor(room / byteLength(unit));
  return prefix + unit.repeat(count) +
    "x".repeat(room - count * byteLength(unit));
}

function storageConfig(overrides = {}) {
  return {
    baseUrl: "https://tnypst.example",
    idLength: 7,
    maxMarkdownBytes: MAX_MARKDOWN_BYTES,
    port: 3000,
    rateLimitPosts: 1000,
    rateLimitWindowSeconds: 3600,
    ...overrides,
  };
}

// A real in-memory KV store, so its 64 KiB value cap applies as in production.
async function withKv(test) {
  const kv = await Deno.openKv(":memory:");

  try {
    await test(kv);
  } finally {
    kv.close();
  }
}

function postPaste(handler, markdown) {
  return handler(
    new Request("https://tnypst.example/api/pastes", {
      method: "POST",
      headers: {
        "content-type": "text/plain; charset=utf-8",
        accept: "application/json",
      },
      body: markdown,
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

async function fetchPath(handler, path) {
  const response = await handler(new Request(`https://tnypst.example${path}`));
  return { status: response.status, text: await response.text() };
}

Deno.test("social preview uses plain Markdown text", () => {
  const preview = socialPreviewFromMarkdown(
    "# A **useful** title\n\nRead [the guide](https://example.com) before running `deploy`.",
  );

  assertEquals(preview.title, "A useful title");
  assertEquals(
    preview.description,
    "A useful title Read the guide before running deploy.",
  );
});

Deno.test("social preview truncates long descriptions on a word boundary", () => {
  const preview = socialPreviewFromMarkdown(
    `# Title\n\n${"preview ".repeat(40)}`,
  );

  assertEquals([...preview.description].length <= 200, true);
  assertEquals(preview.description.endsWith("preview…"), true);
});

Deno.test("bin page includes escaped Open Graph and Twitter metadata", async () => {
  const kv = {
    get() {
      return Promise.resolve({
        value: {
          createdAt: "2026-09-04T00:00:00.000Z",
          markdown: '# Cats & Dogs\n\nA "shareable" <preview>.',
        },
      });
    },
  };
  const handler = createHandler({
    kv,
    config: {
      baseUrl: "https://tnypst.example",
      idLength: 7,
      maxMarkdownBytes: 1024,
      port: 3000,
      rateLimitPosts: 20,
      rateLimitWindowSeconds: 3600,
    },
  });

  const response = await handler(
    new Request("https://internal.example/abc1234"),
  );
  const html = await response.text();

  assertEquals(response.status, 200);
  assertStringIncludes(
    html,
    '<meta property="og:title" content="Cats &amp; Dogs">',
  );
  assertStringIncludes(
    html,
    'content="Cats &amp; Dogs A “shareable” &lt;preview&gt;."',
  );
  assertStringIncludes(
    html,
    '<meta property="og:url" content="https://tnypst.example/abc1234">',
  );
  assertStringIncludes(html, '<meta name="twitter:card" content="summary">');
  assertStringIncludes(
    html,
    '<link rel="canonical" href="https://tnypst.example/abc1234">',
  );
});

Deno.test("Mermaid fences render a Pele diagram figure", () => {
  const html = renderMarkdown("```mermaid\nflowchart LR\n  A --> B\n```");

  assertStringIncludes(html, '<figure class="diagram" data-diagram>');
  assertStringIncludes(html, '<pre class="diagram-source">');
  assertStringIncludes(html, "flowchart LR");
  assertEquals(html.includes("mermaid-diagram"), false);
});

Deno.test("paste pages load Pele instead of Mermaid.js", async () => {
  const kv = {
    get() {
      return Promise.resolve({
        value: { createdAt: "2026-09-04T00:00:00.000Z", markdown: "# Diagram" },
      });
    },
  };
  const handler = createHandler({
    kv,
    config: {
      baseUrl: "https://tnypst.example",
      idLength: 7,
      maxMarkdownBytes: 1024,
      port: 3000,
      rateLimitPosts: 20,
      rateLimitWindowSeconds: 3600,
    },
  });

  const response = await handler(
    new Request("https://internal.example/abc1234"),
  );
  const html = await response.text();

  assertStringIncludes(html, '<script type="module" src="/view.js"></script>');
  assertEquals(html.includes("mermaid@"), false);
  assertEquals(html.includes("svg-pan-zoom"), false);
});

Deno.test("view script renders diagrams with Pele", () => {
  assertStringIncludes(
    VIEW_SCRIPT,
    'import("https://cdn.jsdelivr.net/npm/pele@1.12.0/dist/pele.js")',
  );
  assertStringIncludes(VIEW_SCRIPT, "pele.mount(");
  assertStringIncludes(VIEW_SCRIPT, 'querySelectorAll("[data-diagram]")');
  assertEquals(VIEW_SCRIPT.includes("mermaid"), false);
});

Deno.test("an ASCII paste over 64 KiB saves and reads back intact", async () => {
  await withKv(async (kv) => {
    const handler = createHandler({ kv, config: storageConfig() });
    const line = "0123456789 abcdefghij\n";
    const markdown = `# Large paste\n\n${line.repeat(3500)}`;
    assertEquals(byteLength(markdown) > 64 * 1024, true);

    const id = await publish(handler, markdown);
    const raw = await fetchPath(handler, `/${id}.md`);
    const view = await fetchPath(handler, `/${id}`);
    const html = await fetchPath(handler, `/${id}.html`);

    assertEquals(raw.status, 200);
    assertSameText(raw.text, markdown);
    assertEquals(view.status, 200);
    assertStringIncludes(view.text, "<h1>Large paste</h1>");
    assertEquals(html.status, 200);
    assertStringIncludes(html.text, "<h1>Large paste</h1>");

    const { value } = await kv.get(["paste", id]);
    assertEquals(value.markdown, undefined);
    assertEquals(value.chunks, 2);
    assertEquals(value.byteLength, byteLength(markdown));
  });
});

Deno.test("a non-Latin-1 paste at the size limit saves and reads back intact", async () => {
  await withKv(async (kv) => {
    const handler = createHandler({ kv, config: storageConfig() });
    const markdown = markdownOfBytes(
      "# Unicode\n\n",
      "漢字かな🙂\n",
      MAX_MARKDOWN_BYTES,
    );
    assertEquals(byteLength(markdown), MAX_MARKDOWN_BYTES);

    const id = await publish(handler, markdown);
    const raw = await fetchPath(handler, `/${id}.md`);
    const view = await fetchPath(handler, `/${id}`);

    assertEquals(raw.status, 200);
    assertSameText(raw.text, markdown);
    assertEquals(view.status, 200);
    assertStringIncludes(view.text, "漢字かな🙂");

    // The chunk boundaries fall inside multi-byte characters.
    const second = await kv.get(["paste_chunk", id, 1]);
    assertEquals(second.value[0] >> 6, 0b10);
  });
});

Deno.test("one emoji does not shrink how much ASCII a paste can hold", async () => {
  await withKv(async (kv) => {
    const handler = createHandler({ kv, config: storageConfig() });
    const markdown = `# Mostly ASCII 🙂\n\n${"plain ascii text ".repeat(2400)}`;

    const id = await publish(handler, markdown);
    const raw = await fetchPath(handler, `/${id}.md`);

    assertEquals(raw.status, 200);
    assertSameText(raw.text, markdown);
  });
});

Deno.test("short pastes keep the original single-value format", async () => {
  await withKv(async (kv) => {
    const handler = createHandler({ kv, config: storageConfig() });
    const markdown = "# Short\n\nFits in one KV value. 🙂";

    const id = await publish(handler, markdown);
    const { value } = await kv.get(["paste", id]);

    assertEquals(Object.keys(value).sort().join(","), "createdAt,markdown");
    assertEquals(value.markdown, markdown);
  });
});

Deno.test("pastes stored in the original single-value format still read", async () => {
  await withKv(async (kv) => {
    const handler = createHandler({ kv, config: storageConfig() });
    // Longer than new pastes keep inline, as Latin-1 pastes could be before.
    const markdown = `# Legacy\n\n${"Café au lait. ".repeat(4000)}`;
    await kv.set(["paste", "legacy1"], {
      createdAt: "2026-01-02T03:04:05.000Z",
      markdown,
    });

    const raw = await fetchPath(handler, "/legacy1.md");
    const view = await fetchPath(handler, "/legacy1");
    const html = await fetchPath(handler, "/legacy1.html");

    assertEquals(raw.status, 200);
    assertSameText(raw.text, markdown);
    assertEquals(view.status, 200);
    assertStringIncludes(view.text, "<h1>Legacy</h1>");
    assertEquals(html.status, 200);
    assertStringIncludes(html.text, "<h1>Legacy</h1>");
  });
});

Deno.test("a paste over the size limit is rejected with 413", async () => {
  await withKv(async (kv) => {
    const handler = createHandler({ kv, config: storageConfig() });

    const ascii = await postPaste(handler, "x".repeat(MAX_MARKDOWN_BYTES + 1));
    assertEquals(ascii.status, 413);
    assertEquals(
      (await ascii.json()).error,
      `Markdown is too large. Limit is ${MAX_MARKDOWN_BYTES} bytes.`,
    );

    // 80,000 UTF-16 code units, but 160,000 bytes of UTF-8.
    const emoji = await postPaste(handler, "🙂".repeat(40_000));
    assertEquals(emoji.status, 413);
    await emoji.body?.cancel();

    const form = await handler(
      new Request("https://tnypst.example/", {
        method: "POST",
        body: new URLSearchParams({
          markdown: "x".repeat(MAX_MARKDOWN_BYTES + 1),
        }),
      }),
    );
    assertEquals(form.status, 413);
    assertStringIncludes(await form.text(), "Markdown is too large.");
  });
});

Deno.test("MAX_MARKDOWN_BYTES is capped at what one KV commit can store", async () => {
  await withKv(async (kv) => {
    const handler = createHandler({
      kv,
      config: storageConfig({ maxMarkdownBytes: 4 * 1024 * 1024 }),
    });
    const largest = markdownOfBytes(
      "# Largest paste\n\n",
      "Grüße 🙂 ",
      MAX_STORABLE_MARKDOWN_BYTES,
    );

    const id = await publish(handler, largest);
    const raw = await fetchPath(handler, `/${id}.md`);
    assertEquals(raw.status, 200);
    assertSameText(raw.text, largest);

    const tooLarge = await postPaste(
      handler,
      "x".repeat(MAX_STORABLE_MARKDOWN_BYTES + 1),
    );
    assertEquals(tooLarge.status, 413);
    assertEquals(
      (await tooLarge.json()).error,
      `Markdown is too large. Limit is ${MAX_STORABLE_MARKDOWN_BYTES} bytes.`,
    );
  });
});

Deno.test("a chunked paste missing a chunk fails instead of serving part of it", async () => {
  await withKv(async (kv) => {
    const handler = createHandler({ kv, config: storageConfig() });
    const id = await publish(handler, "x".repeat(100_000));
    await kv.delete(["paste_chunk", id, 1]);

    const logError = console.error;
    console.error = () => {};

    try {
      const raw = await fetchPath(handler, `/${id}.md`);
      assertEquals(raw.status, 500);
    } finally {
      console.error = logError;
    }
  });
});

// A store whose commits fail, when isLocked(n) is true for the nth commit, the
// way they do while another process holds the database's write lock.
function lockedKv(kv, isLocked) {
  let commits = 0;

  return {
    get: (key) => kv.get(key),
    atomic() {
      const operation = kv.atomic();
      const wrapped = {
        check(...args) {
          operation.check(...args);
          return wrapped;
        },
        set(...args) {
          operation.set(...args);
          return wrapped;
        },
        commit() {
          commits += 1;
          return isLocked(commits)
            ? Promise.reject(new TypeError("database is locked"))
            : operation.commit();
        },
      };

      return wrapped;
    },
  };
}

Deno.test("a post waits while another process has the database locked", async () => {
  await withKv(async (kv) => {
    // The first commits of the rate count and of the paste meet the lock.
    const handler = createHandler({
      kv: lockedKv(kv, (commit) => commit === 1 || commit === 3),
      config: storageConfig(),
    });

    const id = await publish(handler, "# Locked for a moment");
    const raw = await fetchPath(handler, `/${id}.md`);

    assertEquals(raw.status, 200);
    assertEquals(raw.text, "# Locked for a moment");
  });
});

Deno.test("a post fails when the database stays locked", async () => {
  await withKv(async (kv) => {
    const handler = createHandler({
      kv: lockedKv(kv, () => true),
      config: storageConfig(),
    });
    const logError = console.error;
    console.error = () => {};

    try {
      const response = await postPaste(handler, "# Never saved");
      assertEquals(response.status, 500);
      await response.body?.cancel();
    } finally {
      console.error = logError;
    }
  });
});

const RATE_TEST_CONFIG = {
  baseUrl: "https://tnypst.example",
  idLength: 7,
  maxMarkdownBytes: 1024,
  port: 3000,
  rateLimitPosts: 20,
  rateLimitWindowSeconds: 3600,
};

// The connection the server sees behind a reverse proxy or tunnel on the same host.
const PROXY_INFO = {
  remoteAddr: { transport: "tcp", hostname: "127.0.0.1", port: 52000 },
};

// Publishes a paste and returns the client IP it was rate limited under.
async function rateLimitedIp(config, headers, info) {
  const rateKeys = [];
  const kv = {
    get(key) {
      if (key[0] === "rate") {
        rateKeys.push(key);
      }

      return Promise.resolve({ key, value: null, versionstamp: null });
    },
    atomic() {
      const operation = {
        check: () => operation,
        set: () => operation,
        commit: () => Promise.resolve({ ok: true }),
      };

      return operation;
    },
  };
  const handler = createHandler({ kv, config });
  const response = await handler(
    new Request("https://internal.example/api/pastes", {
      method: "POST",
      headers: { "content-type": "text/plain", ...headers },
      body: "# hello",
    }),
    info,
  );

  await response.text();
  assertEquals(response.status, 201);
  assertEquals(rateKeys.length, 1);

  return rateKeys[0][1];
}

Deno.test("rate limit uses the trusted IP header when it is present", async () => {
  const config = { ...RATE_TEST_CONFIG, trustedIpHeader: "cf-connecting-ip" };

  assertEquals(
    await rateLimitedIp(
      config,
      { "cf-connecting-ip": "203.0.113.7" },
      PROXY_INFO,
    ),
    "203.0.113.7",
  );

  // A list of addresses counts under the first one.
  assertEquals(
    await rateLimitedIp(
      { ...RATE_TEST_CONFIG, trustedIpHeader: "x-forwarded-for" },
      { "x-forwarded-for": "2001:db8::7, 198.51.100.4" },
      PROXY_INFO,
    ),
    "2001:db8::7",
  );
});

Deno.test("rate limit uses the socket address when the trusted IP header is absent", async () => {
  const config = { ...RATE_TEST_CONFIG, trustedIpHeader: "cf-connecting-ip" };

  assertEquals(
    await rateLimitedIp(config, { "x-real-ip": "203.0.113.7" }, PROXY_INFO),
    "127.0.0.1",
  );
  assertEquals(
    await rateLimitedIp(config, { "cf-connecting-ip": "" }, PROXY_INFO),
    "127.0.0.1",
  );
});

Deno.test("rate limit ignores IP headers when no trusted IP header is set", async () => {
  const info = {
    remoteAddr: { transport: "tcp", hostname: "198.51.100.20", port: 443 },
  };
  const headers = { "cf-connecting-ip": "203.0.113.7" };

  assertEquals(
    await rateLimitedIp(RATE_TEST_CONFIG, headers, info),
    "198.51.100.20",
  );
  assertEquals(
    await rateLimitedIp(
      { ...RATE_TEST_CONFIG, trustedIpHeader: "" },
      headers,
      info,
    ),
    "198.51.100.20",
  );
});

function withEnv(values, fn) {
  const saved = Object.fromEntries(
    Object.keys(values).map((name) => [name, Deno.env.get(name)]),
  );
  const apply = (entries) => {
    for (const [name, value] of Object.entries(entries)) {
      if (value === undefined) {
        Deno.env.delete(name);
      } else {
        Deno.env.set(name, value);
      }
    }
  };

  apply(values);

  try {
    return fn();
  } finally {
    apply(saved);
  }
}

Deno.test("configFromEnv reads the self-hosting variables", () => {
  const unset = withEnv(
    { HOST: undefined, KV_PATH: undefined, TRUSTED_IP_HEADER: undefined },
    configFromEnv,
  );

  assertEquals(unset.host, "");
  assertEquals(unset.kvPath, "");
  assertEquals(unset.trustedIpHeader, "");

  const set = withEnv(
    {
      HOST: "127.0.0.1",
      KV_PATH: "/var/lib/tinypaste/kv.sqlite3",
      TRUSTED_IP_HEADER: " CF-Connecting-IP ",
    },
    configFromEnv,
  );

  assertEquals(set.host, "127.0.0.1");
  assertEquals(set.kvPath, "/var/lib/tinypaste/kv.sqlite3");
  assertEquals(set.trustedIpHeader, "cf-connecting-ip");
});
