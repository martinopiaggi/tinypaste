// Deletes pastes from a tinypaste database file: by id, by the hosts they link
// to, or by a pattern in their Markdown. It lists what it selected and deletes
// nothing unless given --yes.
import { commitWhenUnlocked, getPaste, pasteKeys, pasteUrls } from "./main.js";

export const USAGE = `Usage: deno task delete [options]

Lists the selected pastes. Nothing is deleted without --yes.

Select (a paste is selected if it matches any of these):
  --id <id or URL>      a paste, by id or URL (repeatable)
  --host <host>         pastes that link to this host or its subdomains (repeatable)
  --hosts-file <file>   hosts to match, one per line; # starts a comment
  --match <regex>       pastes whose Markdown matches this regular expression,
                        ignoring case; ^ and $ also match at line breaks

Narrow down:
  --since <date>        only pastes created at or after this time, e.g. 2026-11-16
  --until <date>        only pastes created before this time

Other:
  --db <file>           the database file (default: $KV_PATH)
  --list                print every selected paste, not only the first and last 10
  --yes                 delete the selected pastes
  --help                show this help`;

const VALUE_OPTIONS = new Set([
  "--db",
  "--host",
  "--hosts-file",
  "--id",
  "--match",
  "--since",
  "--until",
]);
const SHOWN_AT_EACH_END = 10;
const PROGRESS_EVERY = 5000;
// The running service writes to the same file and has to wait for the write
// lock while this script holds it. Small commits with pauses between them
// keep that wait short. An atomic commit takes at most 1000 mutations.
const PASTES_PER_COMMIT = 100;
const KEYS_PER_COMMIT = 1000;
const PAUSE_BETWEEN_COMMITS_MS = 100;
// About four seconds of waiting for the service's lock.
const COMMIT_ATTEMPTS = 20;

export class UsageError extends Error {}

function pasteId(value) {
  const match = value.trim().match(
    /(?:^|\/)([0-9a-zA-Z]+)(?:\.md|\.html)?\/?$/,
  );

  if (!match) {
    throw new UsageError(`Not a paste id or URL: ${value}`);
  }

  return match[1];
}

// Lowercase, punycode, and without "www.", so that "WWW.Example.com" also
// matches links to example.com and its other subdomains.
function normalizeHost(value) {
  let host = "";

  try {
    host = new URL(value.includes("://") ? value : `http://${value}`).hostname;
  } catch {
    // reported below
  }

  host = host.replace(/^www\./, "").replace(/\.$/, "");

  if (!host) {
    throw new UsageError(`Not a host name: ${value}`);
  }

  return host;
}

function compilePattern(value) {
  try {
    return new RegExp(value, "im");
  } catch (error) {
    throw new UsageError(`Not a regular expression: ${error.message}`);
  }
}

function isoDate(value, name) {
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    throw new UsageError(`${name} needs a date like 2026-11-16, got ${value}`);
  }

  return date.toISOString();
}

export function parseArgs(args, env = {}) {
  const options = {
    db: env.KV_PATH || "",
    ids: [],
    hosts: [],
    hostsFiles: [],
    patterns: [],
    since: "",
    until: "",
    list: false,
    yes: false,
    help: false,
  };

  for (let index = 0; index < args.length; index += 1) {
    let name = args[index];
    let value;
    const equals = name.indexOf("=");

    if (name.startsWith("--") && equals > 0) {
      value = name.slice(equals + 1);
      name = name.slice(0, equals);
    }

    if (["--help", "--list", "--yes"].includes(name) && value === undefined) {
      options[name.slice(2)] = true;
      continue;
    }

    if (!VALUE_OPTIONS.has(name)) {
      throw new UsageError(`Unknown option: ${args[index]}`);
    }

    if (value === undefined) {
      index += 1;
      value = args[index];

      if (value === undefined) {
        throw new UsageError(`${name} needs a value.`);
      }
    }

    switch (name) {
      case "--db":
        options.db = value;
        break;
      case "--host":
        options.hosts.push(normalizeHost(value));
        break;
      case "--hosts-file":
        options.hostsFiles.push(value);
        break;
      case "--id":
        options.ids.push(pasteId(value));
        break;
      case "--match":
        options.patterns.push(compilePattern(value));
        break;
      case "--since":
        options.since = isoDate(value, name);
        break;
      case "--until":
        options.until = isoDate(value, name);
        break;
    }
  }

  return options;
}

export function parseHostsFile(text) {
  return text.split("\n")
    .map((line) => line.replace(/#.*/, "").trim())
    .filter(Boolean)
    .map(normalizeHost);
}

export function checkOptions(options) {
  if (!options.db) {
    throw new UsageError("Name the database file with --db, or set KV_PATH.");
  }

  if (
    !options.ids.length && !options.hosts.length && !options.patterns.length
  ) {
    throw new UsageError(
      "Select pastes with --id, --host, --hosts-file or --match.",
    );
  }
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/\.$/, "");
  } catch {
    return "";
  }
}

// The selected hosts that a paste links to, as rendered.
function linkedHosts(markdown, hosts) {
  const linked = new Set(pasteUrls(markdown).map(hostOf).filter(Boolean));

  return hosts.filter((host) =>
    [...linked].some((name) => name === host || name.endsWith(`.${host}`))
  );
}

function inDateRange(createdAt, { since, until }) {
  if (!since && !until) {
    return true;
  }

  // A paste without a creation time is never inside a date range.
  if (!createdAt) {
    return false;
  }

  return (!since || createdAt >= since) && (!until || createdAt < until);
}

// The first non-empty line, without control characters that could drive the
// terminal.
function title(markdown) {
  const line = markdown.split("\n").find((text) => text.trim()) || "";
  // deno-lint-ignore no-control-regex
  const clean = line.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
  return clean.length > 72 ? `${clean.slice(0, 71)}…` : clean;
}

export async function selectPastes(kv, options) {
  const selected = [];
  const ids = new Set(options.ids);

  const consider = (id, paste) => {
    if (!inDateRange(paste.createdAt, options)) {
      return;
    }

    const reasons = options.hosts.length
      ? linkedHosts(paste.markdown, options.hosts)
      : [];

    if (ids.has(id)) {
      reasons.push("id");
    }

    if (options.patterns.some((pattern) => pattern.test(paste.markdown))) {
      reasons.push("match");
    }

    if (reasons.length) {
      selected.push({
        id,
        createdAt: paste.createdAt,
        bytes: new TextEncoder().encode(paste.markdown).byteLength,
        title: title(paste.markdown),
        reasons,
      });
    }
  };

  if (!options.hosts.length && !options.patterns.length) {
    for (const id of ids) {
      const paste = await getPaste(kv, id);

      if (paste) {
        consider(id, paste);
      }
    }
  } else {
    for await (const { key } of kv.list({ prefix: ["paste"] })) {
      const paste = await getPaste(kv, key[1]);

      if (paste) {
        consider(key[1], paste);
      }
    }
  }

  return selected.sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
  );
}

function describe(paste) {
  const time = paste.createdAt
    ? paste.createdAt.slice(0, 19).replace("T", " ")
    : "(no date)          ";
  return `  ${time}  ${paste.id}  ${paste.bytes} B  ${paste.title}`;
}

// Lists the selected pastes and, with --yes, deletes them. Returns how many
// were deleted.
export async function run(kv, options, print = console.log) {
  checkOptions(options);

  const selected = await selectPastes(kv, options);
  print(
    `${selected.length} ${
      selected.length === 1 ? "paste" : "pastes"
    } selected.`,
  );

  if (options.hosts.length && selected.length) {
    const perHost = new Map(options.hosts.map((host) => [host, 0]));

    for (const paste of selected) {
      for (const reason of paste.reasons) {
        if (perHost.has(reason)) {
          perHost.set(reason, perHost.get(reason) + 1);
        }
      }
    }

    for (const [host, count] of [...perHost].sort((a, b) => b[1] - a[1])) {
      print(`  ${count}\tlink to ${host}`);
    }
  }

  const hidden = selected.length - 2 * SHOWN_AT_EACH_END;

  if (options.list || hidden <= 0) {
    selected.forEach((paste) => print(describe(paste)));
  } else {
    selected.slice(0, SHOWN_AT_EACH_END).forEach((paste) =>
      print(describe(paste))
    );
    print(`  … ${hidden} more (--list shows all of them)`);
    selected.slice(-SHOWN_AT_EACH_END).forEach((paste) =>
      print(describe(paste))
    );
  }

  if (!selected.length) {
    return 0;
  }

  if (!options.yes) {
    print("Nothing deleted. Run again with --yes to delete them.");
    return 0;
  }

  const deleted = await deletePastes(
    kv,
    selected.map((paste) => paste.id),
    print,
  );
  print(`Deleted ${deleted} ${deleted === 1 ? "paste" : "pastes"}.`);
  return deleted;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Deletes these keys in one atomic commit, waiting while the running service
// holds the write lock.
async function deleteKeys(kv, keys) {
  await commitWhenUnlocked(() => {
    const operation = kv.atomic();
    keys.forEach((key) => operation.delete(key));
    return operation;
  }, COMMIT_ATTEMPTS);
}

// Deletes the pastes and all of their chunks, a batch per commit. Returns how
// many of them still existed.
async function deletePastes(kv, ids, print) {
  let deleted = 0;
  let commits = 0;
  let batch = { pastes: 0, keys: [] };

  const commit = async () => {
    if (commits > 0) {
      await sleep(PAUSE_BETWEEN_COMMITS_MS);
    }

    await deleteKeys(kv, batch.keys);
    commits += 1;
    deleted += batch.pastes;
    batch = { pastes: 0, keys: [] };
  };

  for (const [index, id] of ids.entries()) {
    const keys = await pasteKeys(kv, id);

    if (keys.length) {
      if (
        batch.pastes === PASTES_PER_COMMIT ||
        batch.keys.length + keys.length > KEYS_PER_COMMIT
      ) {
        await commit();
      }

      batch.pastes += 1;
      batch.keys.push(...keys);
    }

    if ((index + 1) % PROGRESS_EVERY === 0 && index + 1 < ids.length) {
      print(`Deleted ${deleted} of ${ids.length}…`);
    }
  }

  if (batch.pastes) {
    await commit();
  }

  return deleted;
}

if (import.meta.main) {
  try {
    const options = parseArgs(Deno.args, { KV_PATH: Deno.env.get("KV_PATH") });

    if (options.help) {
      console.log(USAGE);
      Deno.exit(0);
    }

    for (const file of options.hostsFiles) {
      options.hosts.push(...parseHostsFile(await Deno.readTextFile(file)));
    }

    checkOptions(options);

    // Opening a file that does not exist would create an empty database.
    if (!(await Deno.stat(options.db)).isFile) {
      throw new UsageError(`Not a database file: ${options.db}`);
    }

    const kv = await Deno.openKv(options.db);

    try {
      await run(kv, options);
    } finally {
      kv.close();
    }
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`${error.message}\n\n${USAGE}`);
      Deno.exit(2);
    }

    if (error instanceof Deno.errors.NotFound) {
      console.error(error.message);
      Deno.exit(2);
    }

    throw error;
  }
}
