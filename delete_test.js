import {
  checkOptions,
  parseArgs,
  parseHostsFile,
  run,
  UsageError,
} from "./delete.js";
import { getPaste, pasteKeys, savePaste } from "./main.js";

function assertEquals(actual, expected) {
  if (actual !== expected) {
    throw new Error(
      `Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function assertStringIncludes(actual, expected) {
  if (!actual.includes(expected)) {
    throw new Error(
      `Expected ${JSON.stringify(actual)} to include ${
        JSON.stringify(expected)
      }`,
    );
  }
}

function assertUsageError(fn, expected) {
  try {
    fn();
  } catch (error) {
    if (!(error instanceof UsageError)) {
      throw error;
    }

    assertStringIncludes(error.message, expected);
    return;
  }

  throw new Error(`Expected a UsageError including ${expected}`);
}

async function withKv(test) {
  const kv = await Deno.openKv(":memory:");

  try {
    await test(kv);
  } finally {
    kv.close();
  }
}

async function seed(kv, pastes) {
  for (const [id, createdAt, markdown] of pastes) {
    if (!(await savePaste(kv, id, { createdAt, markdown }))) {
      throw new Error(`Could not save ${id}`);
    }
  }
}

// Runs the script's selection and deletion with these arguments and returns
// what it printed and how many pastes it deleted.
async function runWith(kv, args) {
  const lines = [];
  const deleted = await run(
    kv,
    parseArgs(["--db", "test.sqlite3", ...args]),
    (line) => lines.push(line),
  );
  return { deleted, output: lines.join("\n") };
}

async function exists(kv, id) {
  return (await getPaste(kv, id)) !== null;
}

// The store as another process sees it: counts commits, and the first
// lockedCommits of them fail the way they do when the service holds the lock.
function sharedKv(kv, lockedCommits = 0) {
  const stats = { commits: 0, locked: 0 };
  const store = {
    get: (key) => kv.get(key),
    list: (selector) => kv.list(selector),
    atomic() {
      const operation = kv.atomic();
      const wrapped = {
        delete(key) {
          operation.delete(key);
          return wrapped;
        },
        commit() {
          if (stats.locked < lockedCommits) {
            stats.locked += 1;
            return Promise.reject(new TypeError("database is locked"));
          }

          stats.commits += 1;
          return operation.commit();
        },
      };
      return wrapped;
    },
  };
  return { store, stats };
}

Deno.test("parseArgs reads every option", () => {
  const options = parseArgs([
    "--id",
    "https://tnypst.xyz/AbC1234",
    "--id=xyz9876.md",
    "--host",
    "WWW.Spam.Example",
    "--host",
    "https://other.example/some/path",
    "--hosts-file",
    "hosts.txt",
    "--match",
    "^# fire warden .* in ireland$",
    "--since",
    "2026-11-16",
    "--until=2026-11-30T12:00:00Z",
    "--list",
    "--yes",
  ], { KV_PATH: "/data/kv.sqlite3" });

  assertEquals(options.db, "/data/kv.sqlite3");
  assertEquals(options.ids.join(), "AbC1234,xyz9876");
  assertEquals(options.hosts.join(), "spam.example,other.example");
  assertEquals(options.hostsFiles.join(), "hosts.txt");
  assertEquals(
    options.patterns[0].test("intro\n# Fire warden training in Ireland\n"),
    true,
  );
  assertEquals(options.since, "2026-11-16T00:00:00.000Z");
  assertEquals(options.until, "2026-11-30T12:00:00.000Z");
  assertEquals(options.list, true);
  assertEquals(options.yes, true);
  assertEquals(parseArgs(["--db", "other.sqlite3"], {}).db, "other.sqlite3");
  assertEquals(parseArgs([], {}).yes, false);
});

Deno.test("parseArgs rejects options it cannot use", () => {
  assertUsageError(() => parseArgs(["--bogus"]), "Unknown option: --bogus");
  assertUsageError(() => parseArgs(["AbC1234"]), "Unknown option: AbC1234");
  assertUsageError(() => parseArgs(["--id"]), "--id needs a value.");
  assertUsageError(
    () => parseArgs(["--id", "https://tnypst.xyz/"]),
    "Not a paste id or URL",
  );
  assertUsageError(() => parseArgs(["--host", "http://"]), "Not a host name");
  assertUsageError(
    () => parseArgs(["--match", "(unclosed"]),
    "Not a regular expression",
  );
  assertUsageError(
    () => parseArgs(["--since", "last week"]),
    "--since needs a date",
  );
});

Deno.test("parseHostsFile skips comments and blank lines", () => {
  assertEquals(
    parseHostsFile(
      "# campaign one\nspam.example\n\n  WWW.Other.Example  # also spam\r\n",
    ).join(),
    "spam.example,other.example",
  );
});

Deno.test("checkOptions needs a database and something to select", () => {
  assertUsageError(
    () => checkOptions(parseArgs(["--id", "AbC1234"], {})),
    "--db",
  );
  assertUsageError(
    () => checkOptions(parseArgs(["--db", "kv.sqlite3", "--yes"], {})),
    "Select pastes",
  );
  checkOptions(parseArgs(["--db", "kv.sqlite3", "--match", "x"], {}));
});

Deno.test("a run without --yes lists the selection and deletes nothing", async () => {
  await withKv(async (kv) => {
    await seed(kv, [
      [
        "spam001",
        "2026-11-20T10:00:00.000Z",
        "# One\n\n[x](https://spam.example/)",
      ],
      [
        "spam002",
        "2026-11-20T11:00:00.000Z",
        "# Two\n\nhttps://spam.example/a",
      ],
      ["keep001", "2026-11-20T12:00:00.000Z", "# Keep\n\nNo links here."],
    ]);

    const { deleted, output } = await runWith(kv, ["--host", "spam.example"]);

    assertEquals(deleted, 0);
    assertStringIncludes(output, "2 pastes selected.");
    assertStringIncludes(output, "2\tlink to spam.example");
    assertStringIncludes(output, "2026-11-20 10:00:00  spam001");
    assertStringIncludes(output, "Nothing deleted.");
    assertEquals(output.includes("keep001"), false);
    assertEquals(await exists(kv, "spam001"), true);
    assertEquals(await exists(kv, "spam002"), true);
  });
});

Deno.test("--host matches the links a paste renders, on the host and its subdomains", async () => {
  await withKv(async (kv) => {
    // A bare domain is only linked when its top-level domain is real.
    await seed(kv, [
      ["link001", "", "See [the course](https://www.spam-course.ie/course)."],
      ["bare001", "", "Read https://shop.spam-course.ie/offer now."],
      ["fuzzy01", "", "Visit spam-course.ie today."],
      ["image01", "", "![logo](https://cdn.spam-course.ie/logo.png)"],
      ["refer01", "", "See [the site][s].\n\n[s]: http://spam-course.ie/"],
      [
        "alike01",
        "",
        "[x](https://notspam-course.ie/) https://spam-course.ie.example.org/",
      ],
      ["code001", "", "Code only: `https://spam-course.ie/`"],
      ["other01", "", "[x](https://other.example/)"],
    ]);

    const { deleted } = await runWith(kv, [
      "--host",
      "spam-course.ie",
      "--yes",
    ]);

    assertEquals(deleted, 5);

    for (const id of ["link001", "bare001", "fuzzy01", "image01", "refer01"]) {
      assertEquals(await exists(kv, id), false);
    }

    for (const id of ["alike01", "code001", "other01"]) {
      assertEquals(await exists(kv, id), true);
    }
  });
});

Deno.test("--match and a date range narrow the selection", async () => {
  await withKv(async (kv) => {
    await seed(kv, [
      [
        "old0001",
        "2026-11-10T00:00:00.000Z",
        "# Fire warden training for Harp shops in Ireland",
      ],
      [
        "new0001",
        "2026-11-20T00:00:00.000Z",
        "# Fire warden training for Lute shops in Ireland",
      ],
      ["new0002", "2026-11-20T00:00:00.000Z", "# Something else"],
      [
        "late001",
        "2026-12-01T00:00:00.000Z",
        "# Fire warden training for Oud shops in Ireland",
      ],
      ["undated", "", "# Fire warden training for Viol shops in Ireland"],
    ]);
    const pattern = "^# fire warden training for .* in ireland$";

    const everything = await runWith(kv, ["--match", pattern]);
    assertStringIncludes(everything.output, "4 pastes selected.");

    const { deleted } = await runWith(kv, [
      "--match",
      pattern,
      "--since",
      "2026-11-16",
      "--until",
      "2026-11-30",
      "--yes",
    ]);

    assertEquals(deleted, 1);
    assertEquals(await exists(kv, "new0001"), false);

    for (const id of ["old0001", "new0002", "late001", "undated"]) {
      assertEquals(await exists(kv, id), true);
    }
  });
});

Deno.test("--id deletes a chunked paste with all of its chunks", async () => {
  await withKv(async (kv) => {
    await seed(kv, [
      [
        "big0001",
        "2026-11-20T00:00:00.000Z",
        `# Big\n\n${"x".repeat(100_000)}`,
      ],
      ["small01", "2026-11-20T00:00:00.000Z", "# Small"],
    ]);
    assertEquals(
      (await kv.get(["paste_chunk", "big0001", 1])).value !== null,
      true,
    );

    const { deleted, output } = await runWith(kv, [
      "--id",
      "https://tnypst.xyz/big0001",
      "--id",
      "missing",
      "--yes",
    ]);

    assertEquals(deleted, 1);
    assertStringIncludes(output, "1 paste selected.");
    assertStringIncludes(output, "Deleted 1 paste.");
    assertEquals(await exists(kv, "big0001"), false);
    assertEquals(await exists(kv, "small01"), true);

    const leftover = [];
    for await (const entry of kv.list({ prefix: ["paste_chunk"] })) {
      leftover.push(entry.key);
    }
    assertEquals(leftover.length, 0);
  });
});

Deno.test("pasteKeys lists a paste's key and its chunks", async () => {
  await withKv(async (kv) => {
    await seed(kv, [
      ["small01", "", "# Small"],
      ["big0001", "", "x".repeat(130_000)],
    ]);

    assertEquals(JSON.stringify(await pasteKeys(kv, "nothere")), "[]");
    assertEquals(
      JSON.stringify(await pasteKeys(kv, "small01")),
      '[["paste","small01"]]',
    );
    assertEquals(
      JSON.stringify(await pasteKeys(kv, "big0001")),
      '[["paste","big0001"],["paste_chunk","big0001",0],' +
        '["paste_chunk","big0001",1],["paste_chunk","big0001",2]]',
    );
  });
});

Deno.test("big deletions commit in batches and wait out a locked database", async () => {
  await withKv(async (kv) => {
    const pastes = Array.from({ length: 205 }, (_, index) => [
      `spam${String(index).padStart(3, "0")}`,
      "2026-11-20T00:00:00.000Z",
      `# Spam ${index}\n\nhttps://spam.example/${index}`,
    ]);
    await seed(kv, [...pastes, ["keep001", "", "# Keep"]]);
    const { store, stats } = sharedKv(kv, 2);

    const { deleted, output } = await runWith(store, [
      "--host",
      "spam.example",
      "--yes",
    ]);

    assertEquals(deleted, 205);
    assertStringIncludes(output, "Deleted 205 pastes.");
    assertEquals(stats.locked, 2);
    assertEquals(stats.commits, 3);
    assertEquals(await exists(kv, "spam000"), false);
    assertEquals(await exists(kv, "spam204"), false);
    assertEquals(await exists(kv, "keep001"), true);
  });
});

Deno.test("a batch of chunked pastes stays under 1000 keys", async () => {
  await withKv(async (kv) => {
    // 80 pastes of 13 keys each: 76 fit in the first commit, 4 in the second.
    const markdown = `# Huge\n\n${"x".repeat(12 * 61_000)}`;
    const pastes = Array.from({ length: 80 }, (_, index) => [
      `huge${String(index).padStart(3, "0")}`,
      "",
      markdown,
    ]);
    await seed(kv, pastes);
    assertEquals((await pasteKeys(kv, "huge000")).length, 13);
    const { store, stats } = sharedKv(kv);

    const { deleted } = await runWith(store, ["--match", "^# huge$", "--yes"]);

    assertEquals(deleted, 80);
    assertEquals(stats.commits, 2);
  });
});

Deno.test("long selections show only both ends, and titles lose control characters", async () => {
  await withKv(async (kv) => {
    const pastes = Array.from({ length: 25 }, (_, index) => [
      `spam${String(index).padStart(3, "0")}`,
      `2026-11-20T00:00:${String(index).padStart(2, "0")}.000Z`,
      `# \u001b[31mSpam ${index}\u001b[0m\n\nhttps://spam.example/${index}`,
    ]);
    await seed(kv, pastes);

    const { output } = await runWith(kv, ["--host", "spam.example"]);

    assertStringIncludes(output, "25 pastes selected.");
    assertStringIncludes(output, "spam000");
    assertStringIncludes(output, "… 5 more (--list shows all of them)");
    assertStringIncludes(output, "spam024");
    assertEquals(output.includes("spam012"), false);
    assertEquals(output.includes("\u001b"), false);
    assertStringIncludes(output, "# [31mSpam 0[0m");

    const listed = await runWith(kv, ["--host", "spam.example", "--list"]);
    assertStringIncludes(listed.output, "spam012");
  });
});
