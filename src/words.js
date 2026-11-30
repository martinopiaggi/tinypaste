// Words and phrases that pastes cannot contain (BLOCKED_WORDS). One regular
// expression tests them all, which stays well inside the free plan's CPU
// limit on the largest paste.

// Up to this many characters on one line for each "*".
const WILDCARD = "[^\\n]{0,100}?";
const WORD_CHAR = /[\p{L}\p{N}]/u;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// A word's characters, with straight and curly quotes matching each other.
function literal(text) {
  return escapeRegExp(text)
    .replace(/['‘’]/g, "['‘’]")
    .replace(/["“”]/g, '["“”]');
}

// A test for a list of words or phrases, separated by "|" or line breaks, such
// as "cheap pills | buy * today". Each matches as whole words, ignoring case,
// with any spaces or line breaks between its words; "*" stands for a few
// words on the same line. Null for an empty list.
export function wordPattern(list) {
  const entries = String(list ?? "")
    .split(/[|\n]/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.replaceAll("*", "").trim());

  if (!entries.length) {
    return null;
  }

  const alternatives = entries.map((entry) => {
    const words = entry.split(/\s+/);
    const body = words
      .map((word, index) => {
        const last = index === words.length - 1;

        // A "*" on its own stands for a few words, or none.
        if (word === "*") {
          return last ? WILDCARD : `(?:${WILDCARD}\\s+)?`;
        }

        const text = word.split("*").map(literal).join(WILDCARD);
        return last ? text : `${text}\\s+`;
      })
      .join("");
    const start = WORD_CHAR.test(entry[0]) ? "(?<![\\p{L}\\p{N}])" : "";
    const end = WORD_CHAR.test(entry.at(-1)) ? "(?![\\p{L}\\p{N}])" : "";

    return `${start}${body}${end}`;
  });

  return new RegExp(alternatives.join("|"), "iu");
}
