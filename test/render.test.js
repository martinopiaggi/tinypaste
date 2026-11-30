import { describe, expect, it } from "vitest";
import {
  loadHighlighter,
  loadKatex,
  renderMarkdown,
  rendererWith,
} from "../client/render.js";

const SAMPLES = {
  plain: "# Title\n\nSome *text* with a [link](https://example.com).",
  math: "Euler: $e^{i\\pi} + 1 = 0$\n\n$$\n\\int_0^1 x\\,dx\n$$",
  code: "```js\nconst a = 1;\n```\n\n```\nno language\n```",
  pwsh: "```pwsh\n$content = Get-Clipboard -Raw\n```",
  both: "Cost: $5 and $x^2$\n\n- item\n\n  ```python\n  print(1)\n  ```",
  mermaid: "```mermaid\nflowchart LR\n  A --> B\n```",
  extras:
    "- [ ] task\n- [x] done\n\nTerm\n: Definition\n\n==mark== ++ins++ H~2~O x^2^\n\nNote[^1]\n\n[^1]: Footnote.\n\n*[HTML]: Hyper Text Markup Language\n\nHTML",
};

describe("rendering in the browser", () => {
  it("draws Mermaid fences as diagram figures, without highlighting", async () => {
    const html = await renderMarkdown(SAMPLES.mermaid);

    expect(html).toContain('<figure class="diagram" data-diagram>');
    expect(html).toContain('<pre class="diagram-source">');
    expect(html).toContain("flowchart LR");
    expect(html).not.toContain("hljs");
  });

  it("marks every link nofollow ugc, including bare URLs", async () => {
    const html = await renderMarkdown(
      "[a link](https://example.com/a) and https://example.org/b",
    );

    expect(html).toContain(
      '<a href="https://example.com/a" rel="nofollow ugc">a link</a>',
    );
    expect(html).toContain(
      '<a href="https://example.org/b" rel="nofollow ugc">https://example.org/b</a>',
    );
  });

  it("renders math with KaTeX", async () => {
    expect(await renderMarkdown(SAMPLES.math)).toContain('class="katex');
  });

  it("highlights fenced code, in any language highlight.js knows", async () => {
    expect(await renderMarkdown(SAMPLES.code)).toContain('class="hljs-');
    expect(await renderMarkdown(SAMPLES.pwsh)).toContain('class="hljs-');
  });

  it("renders the same when it loads only what a paste needs", async () => {
    const everything = rendererWith({
      katex: await loadKatex(),
      hljs: await loadHighlighter(),
    });

    for (const [name, markdown] of Object.entries(SAMPLES)) {
      expect(await renderMarkdown(markdown), name).toBe(
        everything.render(markdown),
      );
    }
  });
});
