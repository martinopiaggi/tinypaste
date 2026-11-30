// The sites a paste links to. The Worker checks posts with these inside the
// free plan's CPU limit, so they scan the text with a few regular expressions
// instead of parsing the Markdown, which takes too long for a large paste.

// An http(s) URL, up to the end of its host (and port).
const URL_HOST = /\bhttps?:\/\/([^\s/?#<>()[\]{}"'`|\\^]+)/gi;
// A line that opens or closes a fenced code block.
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/gm;
const INLINE_CODE = /`[^`\n]*`/g;

// The [start, end) offsets of code, where URLs render as text, not links:
// fenced blocks (to the end of the paste if one is left open) and inline code.
function codeRanges(markdown) {
  const ranges = [];
  let open = null;

  if (markdown.includes("```") || markdown.includes("~~~")) {
    for (const match of markdown.matchAll(FENCE_LINE)) {
      const [line, marker, rest] = match;

      if (!open) {
        open = { marker, start: match.index };
      } else if (
        marker[0] === open.marker[0] && marker.length >= open.marker.length &&
        !rest.trim()
      ) {
        ranges.push([open.start, match.index + line.length]);
        open = null;
      }
    }

    if (open) {
      ranges.push([open.start, markdown.length]);
    }
  }

  if (markdown.includes("`")) {
    for (const match of markdown.matchAll(INLINE_CODE)) {
      ranges.push([match.index, match.index + match[0].length]);
    }
  }

  // Sorted and merged, so each URL needs one comparison.
  const merged = [];

  for (const range of ranges.sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);

    if (last && range[0] <= last[1]) {
      last[1] = Math.max(last[1], range[1]);
    } else {
      merged.push(range);
    }
  }

  return merged;
}

// A host as links count it: lower case, without credentials, port, trailing
// dot or a leading "www.".
export function normalizeHost(host) {
  return host
    .slice(host.lastIndexOf("@") + 1)
    .replace(/:\d*$/, "")
    .replace(/\.$/, "")
    .toLowerCase()
    .replace(/^www\./, "");
}

// How many http(s) links a paste has to each host, outside code.
export function linkCounts(markdown) {
  const counts = new Map();
  const code = codeRanges(markdown);
  let next = 0;

  for (const match of markdown.matchAll(URL_HOST)) {
    while (next < code.length && code[next][1] <= match.index) {
      next += 1;
    }

    const inCode = next < code.length && code[next][0] <= match.index;
    const host = normalizeHost(match[1]);

    if (host && !inCode) {
      counts.set(host, (counts.get(host) || 0) + 1);
    }
  }

  return counts;
}

// The largest number of links the paste has to one host.
export function mostLinksToOneHost(markdown) {
  let most = 0;

  for (const count of linkCounts(markdown).values()) {
    most = Math.max(most, count);
  }

  return most;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// A test for a list of hosts, separated by commas or spaces, such as
// "example.com, example-*.net": each matches the host and its subdomains, and
// "*" stands for any part of one label. It looks for the hosts anywhere in the
// text, because bare domains render as links too. Null for an empty list.
export function hostPattern(list) {
  const hosts = String(list ?? "")
    .split(/[\s,]+/)
    .map((host) => normalizeHost(host.replace(/^\*\./, "")))
    .filter(Boolean);

  if (!hosts.length) {
    return null;
  }

  const alternatives = hosts.map((host) =>
    escapeRegExp(host).replaceAll("\\*", "[a-z0-9-]*")
  );

  return new RegExp(
    `(?:^|[^a-z0-9-])(?:${alternatives.join("|")})(?![a-z0-9-])`,
    "i",
  );
}
