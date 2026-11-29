import {
  configFromEnv,
  createHandler,
  renderMarkdown,
  socialPreviewFromMarkdown,
  VIEW_SCRIPT,
} from "./main.js";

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

const RATE_TEST_CONFIG = {
  baseUrl: "https://tnypst.example",
  idLength: 7,
  maxMarkdownBytes: 1024,
  port: 3000,
  rateLimitPosts: 20,
  rateLimitWindowSeconds: 3600,
};

// What Deno.serve reports behind a reverse proxy or tunnel on the same host.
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
