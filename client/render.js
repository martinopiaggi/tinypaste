// Renders a paste's Markdown in the browser, with the setup the Worker parses
// it with (src/markdown.js) plus KaTeX and highlight.js, each loaded only for
// pastes that need it.
import { createMarkdown, escapeHtml } from "../src/markdown.js";

let baseParser;

// Whether the paste has a fenced code block with a language: the only blocks
// highlight.js is asked to color.
function hasHighlightedFence(markdown) {
  baseParser ??= createMarkdown();

  return baseParser.parse(markdown, {}).some((token) => {
    if (token.type !== "fence") {
      return false;
    }

    const language = token.info.trim().split(/\s+/)[0].toLowerCase();
    return language !== "" && language !== "mermaid" && language !== "mmd";
  });
}

function highlightCode(hljs, code, language) {
  const lang = language?.trim().toLowerCase();

  if (hljs && lang && hljs.getLanguage(lang)) {
    try {
      const result = hljs.highlight(code, {
        language: lang,
        ignoreIllegals: true,
      });
      return `<pre class="hljs"><code class="language-${
        escapeHtml(lang)
      }">${result.value}</code></pre>`;
    } catch {
      // fall back to escaped plain text
    }
  }

  return `<pre class="hljs"><code>${escapeHtml(code)}</code></pre>`;
}

// The KaTeX plugin is CommonJS with an __esModule default export.
export async function loadKatex() {
  const module = await import("@vscode/markdown-it-katex");
  const plugin = module.default ?? module;
  return typeof plugin === "function" ? plugin : plugin.default;
}

export async function loadHighlighter() {
  return (await import("highlight.js")).default;
}

export function rendererWith({ katex, hljs } = {}) {
  return createMarkdown({
    katex,
    highlight: (code, language) => highlightCode(hljs, code, language),
  });
}

// The KaTeX plugin acts only on "$", so a paste without one renders the same
// without it.
export async function renderMarkdown(markdown) {
  const [katex, hljs] = await Promise.all([
    markdown.includes("$") ? loadKatex() : undefined,
    hasHighlightedFence(markdown) ? loadHighlighter() : undefined,
  ]);

  return rendererWith({ katex, hljs }).render(markdown);
}
