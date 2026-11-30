// The Markdown setup shared by the Worker, which only parses the start of a
// paste for its link preview, and the browser, which renders the paste
// (client/render.js). KaTeX and highlight.js are not imported here: the
// browser adds them, so the Worker stays small.
import MarkdownIt from "markdown-it";
import markdownItAbbr from "markdown-it-abbr";
import markdownItDeflist from "markdown-it-deflist";
import markdownItFootnote from "markdown-it-footnote";
import markdownItIns from "markdown-it-ins";
import markdownItMark from "markdown-it-mark";
import markdownItSub from "markdown-it-sub";
import markdownItSup from "markdown-it-sup";
import markdownItTaskLists from "markdown-it-task-lists";

const SOCIAL_DESCRIPTION_LENGTH = 200;
const SOCIAL_TITLE_LENGTH = 80;
// A preview needs only the start of a paste, so only this much of it is
// parsed, however long the paste is.
const PREVIEW_SOURCE_LENGTH = 8 * 1024;

export function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// The plugins are applied in the same order with or without KaTeX, so a paste
// parses here as it renders in the browser.
export function createMarkdown({ highlight, katex } = {}) {
  const md = new MarkdownIt({
    html: false,
    linkify: true,
    typographer: true,
    highlight,
  })
    .use(markdownItAbbr)
    .use(markdownItDeflist)
    .use(markdownItFootnote)
    .use(markdownItIns);

  if (katex) {
    md.use(katex);
  }

  md.use(markdownItMark)
    .use(markdownItSub)
    .use(markdownItSup)
    .use(markdownItTaskLists, { enabled: true });

  // Mermaid fences become figures that Pele draws in the browser.
  const defaultFence = md.renderer.rules.fence;

  md.renderer.rules.fence = (tokens, index, options, env, self) => {
    const token = tokens[index];
    const language = token.info.trim().split(/\s+/)[0].toLowerCase();

    if (language === "mermaid" || language === "mmd") {
      return `<figure class="diagram" data-diagram><pre class="diagram-source">${
        escapeHtml(token.content)
      }</pre></figure>`;
    }

    return defaultFence(tokens, index, options, env, self);
  };

  // Links in a paste are the author's, not tinypaste's: they pass nothing on
  // to the sites they point to in search engines.
  const defaultLinkOpen = md.renderer.rules.link_open ??
    ((tokens, index, options, env, self) =>
      self.renderToken(tokens, index, options));

  md.renderer.rules.link_open = (tokens, index, options, env, self) => {
    tokens[index].attrSet("rel", "nofollow ugc");
    return defaultLinkOpen(tokens, index, options, env, self);
  };

  return md;
}

function truncateText(value, maxLength) {
  const characters = [...value];

  if (characters.length <= maxLength) {
    return value;
  }

  const candidate = characters.slice(0, maxLength - 1).join("").trimEnd();
  const lastSpace = candidate.lastIndexOf(" ");
  const cutoff = lastSpace >= Math.floor(maxLength * 0.6)
    ? candidate.slice(0, lastSpace)
    : candidate;

  return `${cutoff}…`;
}

function inlineText(token) {
  return (token.children || [])
    .map((child) => {
      if (["text", "code_inline", "image"].includes(child.type)) {
        return child.content;
      }

      if (["softbreak", "hardbreak"].includes(child.type)) {
        return " ";
      }

      return "";
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

function startOf(markdown) {
  if (markdown.length <= PREVIEW_SOURCE_LENGTH) {
    return markdown;
  }

  // At a line break if there is one late enough, so a block is not cut short.
  const lineEnd = markdown.lastIndexOf("\n", PREVIEW_SOURCE_LENGTH);
  return markdown.slice(
    0,
    lineEnd > PREVIEW_SOURCE_LENGTH / 2 ? lineEnd : PREVIEW_SOURCE_LENGTH,
  );
}

let previewParser;

// The title and description that link previews show: the first block of the
// paste, and its text from the start.
export function socialPreviewFromMarkdown(markdown) {
  previewParser ??= createMarkdown();

  const blocks = previewParser.parse(startOf(markdown), {})
    .map((token) => {
      if (token.type === "inline") {
        return inlineText(token);
      }

      if (["fence", "code_block"].includes(token.type)) {
        return token.content.replace(/\s+/g, " ").trim();
      }

      return "";
    })
    .filter(Boolean);

  const plainText = blocks.join(" ");
  const fallbackDescription = "A Markdown paste shared with tinypaste.";

  return {
    title: blocks.length
      ? truncateText(blocks[0], SOCIAL_TITLE_LENGTH)
      : "tinypaste",
    description: truncateText(
      plainText || fallbackDescription,
      SOCIAL_DESCRIPTION_LENGTH,
    ),
  };
}
