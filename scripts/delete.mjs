// Deletes pastes from the D1 database, by id, by the sites they mention, or by
// a pattern in their Markdown. It lists what it selected and deletes nothing
// unless given --yes. It runs wrangler, so it uses wrangler's login.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { hostPattern } from "../src/links.js";
import { wordPattern } from "../src/words.js";

const USAGE = `Usage: npm run delete -- [options]

Lists the selected pastes. Nothing is deleted without --yes.

Select (a paste is selected if it matches any of these):
  --id <id or URL>      a paste, by id or URL (repeatable)
  --host <host>         pastes that mention this host or its subdomains; * stands
                        for any part of one label, as in BLOCKED_LINK_HOSTS
                        (repeatable)
  --hosts-file <file>   hosts to match, one per line; # starts a comment
  --word <phrase>       pastes that contain this word or phrase, matched as in
                        BLOCKED_WORDS (repeatable)
  --words-file <file>   words or phrases to match, one per line
  --match <regex>       pastes whose Markdown matches this regular expression,
                        ignoring case; ^ and $ also match at line breaks

Narrow down:
  --since <date>        only pastes created at or after this time (UTC), e.g.
                        2026-11-16 or 2026-11-16T08:00
  --until <date>        only pastes created before this time

Other:
  --local               use the local development database (wrangler dev)
  --database <name>     the D1 database (default: tinypaste)
  --list                print every selected paste, not only the first and
                        last 10
  --yes                 delete the selected pastes
  --help                show this help`;

const SHOWN_AT_EACH_END = 10;
const ROWS_PER_READ = 500;
const IDS_PER_DELETE = 100;
// wrangler's command-line entry, run with this Node rather than a shell.
const wranglerPackage = createRequire(import.meta.url).resolve(
  "wrangler/package.json",
);
const wrangler = join(
  dirname(wranglerPackage),
  JSON.parse(readFileSync(wranglerPackage, "utf8")).bin.wrangler,
);

function fail(message) {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(2);
}

function pasteId(value) {
  const match = value.trim().match(/(?:^|\/)([0-9a-zA-Z]+)(?:\.md)?\/?$/);

  if (!match) {
    fail(`Not a paste id or URL: ${value}`);
  }

  return match[1];
}

// A date or time in UTC, as stored in created_at.
function isoTime(value, option) {
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}(:\d{2}(:\d{2}(\.\d+)?)?)?Z?)?$/.test(value)) {
    fail(`${option} takes a date like 2026-11-16 or 2026-11-16T08:00.`);
  }

  return value.replace(/Z$/, "");
}

function sqlString(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

function d1(sql, { database, local }) {
  const output = execFileSync(
    process.execPath,
    [
      wrangler,
      "d1",
      "execute",
      database,
      local ? "--local" : "--remote",
      "--json",
      "--command",
      sql,
    ],
    {
      encoding: "utf8",
      maxBuffer: 512 * 1024 * 1024,
      stdio: ["ignore", "pipe", "inherit"],
      env: {
        ...process.env,
        WRANGLER_SEND_METRICS: process.env.WRANGLER_SEND_METRICS ?? "false",
      },
    },
  );

  return JSON.parse(output)[0].results;
}

function title(markdown) {
  const line = markdown.split("\n").find((text) => text.trim()) ?? "";
  const text = line.replace(/^[#>\s*-]+/, "").trim();
  return text.length > 70 ? `${text.slice(0, 69)}…` : text;
}

function describe(paste) {
  return `${paste.id}  ${(paste.created_at || "-").slice(0, 19)}  ${
    paste.markdown.length
  } chars  ${title(paste.markdown)}`;
}

const { values } = (() => {
  try {
    return parseArgs({
      options: {
        id: { type: "string", multiple: true, default: [] },
        host: { type: "string", multiple: true, default: [] },
        "hosts-file": { type: "string", multiple: true, default: [] },
        word: { type: "string", multiple: true, default: [] },
        "words-file": { type: "string", multiple: true, default: [] },
        match: { type: "string", multiple: true, default: [] },
        since: { type: "string" },
        until: { type: "string" },
        local: { type: "boolean", default: false },
        database: { type: "string", default: "tinypaste" },
        list: { type: "boolean", default: false },
        yes: { type: "boolean", default: false },
        help: { type: "boolean", default: false },
      },
    });
  } catch (error) {
    fail(error.message);
  }
})();

if (values.help) {
  console.log(USAGE);
  process.exit(0);
}

const ids = new Set(values.id.map(pasteId));
const hosts = [
  ...values.host,
  ...values["hosts-file"].flatMap((file) =>
    readFileSync(file, "utf8")
      .split("\n")
      .map((line) => line.replace(/#.*/, "").trim())
  ),
].filter(Boolean);
const hostTest = hostPattern(hosts.join(" "));
const wordTest = wordPattern(
  [
    ...values.word,
    ...values["words-file"].map((file) => readFileSync(file, "utf8")),
  ].join("\n"),
);
const patterns = values.match.map((source) => {
  try {
    return new RegExp(source, "im");
  } catch (error) {
    fail(`Not a regular expression: ${source} (${error.message})`);
  }
});

if (wordTest) {
  patterns.push(wordTest);
}

if (!ids.size && !hostTest && !patterns.length) {
  fail("Select pastes with --id, --host, --hosts-file, --word or --match.");
}

const target = { database: values.database, local: values.local };
const conditions = [];

if (values.since) {
  conditions.push(`created_at >= ${sqlString(isoTime(values.since, "--since"))}`);
}

if (values.until) {
  conditions.push(`created_at < ${sqlString(isoTime(values.until, "--until"))}`);
}

// Selecting only by id needs only those rows.
if (!hostTest && !patterns.length) {
  conditions.push(`id IN (${[...ids].map(sqlString).join(", ")})`);
}

// Reads the pastes in the date range in pages, keeping the selected ones.
const selected = [];
let lastRowid = 0;
let read = 0;

for (;;) {
  const rows = d1(
    `SELECT rowid, id, created_at, markdown FROM pastes WHERE ${
      [`rowid > ${lastRowid}`, ...conditions].join(" AND ")
    } ORDER BY rowid LIMIT ${ROWS_PER_READ}`,
    target,
  );

  for (const row of rows) {
    if (
      ids.has(row.id) || hostTest?.test(row.markdown) ||
      patterns.some((pattern) => pattern.test(row.markdown))
    ) {
      selected.push(row);
    }
  }

  read += rows.length;

  if (rows.length < ROWS_PER_READ) {
    break;
  }

  lastRowid = rows.at(-1).rowid;
}

selected.sort((a, b) => (a.created_at || "").localeCompare(b.created_at || ""));
console.log(
  `${selected.length} of ${read} pastes selected (${
    values.local ? "local" : "remote"
  } database ${values.database}).`,
);

const shown = values.list || selected.length <= SHOWN_AT_EACH_END * 2
  ? selected
  : [
    ...selected.slice(0, SHOWN_AT_EACH_END),
    null,
    ...selected.slice(-SHOWN_AT_EACH_END),
  ];

for (const paste of shown) {
  console.log(
    paste
      ? `  ${describe(paste)}`
      : `  … ${selected.length - SHOWN_AT_EACH_END * 2} more (--list shows all)`,
  );
}

if (!values.yes) {
  if (selected.length) {
    console.log("\nNothing deleted. Run again with --yes to delete these.");
  }
  process.exit(0);
}

let deleted = 0;

for (let start = 0; start < selected.length; start += IDS_PER_DELETE) {
  const batch = selected.slice(start, start + IDS_PER_DELETE);
  d1(
    `DELETE FROM pastes WHERE id IN (${
      batch.map((paste) => sqlString(paste.id)).join(", ")
    })`,
    target,
  );
  deleted += batch.length;
  console.log(`Deleted ${deleted} of ${selected.length}.`);
}

if (deleted && !values.local) {
  console.log(
    "\nTo undo, restore the database to a time before this with npx wrangler d1 time-travel.",
  );
}
