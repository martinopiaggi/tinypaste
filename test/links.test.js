import { describe, expect, it } from "vitest";
import {
  hostPattern,
  linkCounts,
  mostLinksToOneHost,
  normalizeHost,
} from "../src/links.js";

const counts = (markdown) => Object.fromEntries(linkCounts(markdown));

describe("link counts", () => {
  it("count http(s) links per host, however they are written", () => {
    expect(
      counts(
        [
          "[one](https://Example.com/a)",
          "<https://www.example.com/b>",
          "http://user:pass@example.com:8080/c",
          "[ref]: https://example.com./d",
          "https://other.example/e",
        ].join("\n"),
      ),
    ).toEqual({ "example.com": 4, "other.example": 1 });
  });

  it("skip fenced and inline code, and a fence left open", () => {
    const markdown = [
      "https://a.example/1 `https://a.example/inline`",
      "```js",
      "https://a.example/2",
      "~~~ not a closing fence",
      "```",
      "https://a.example/3",
      "~~~~",
      "https://a.example/4",
      "~~~",
      "https://a.example/5",
    ].join("\n");

    expect(counts(markdown)).toEqual({ "a.example": 2 });
    expect(mostLinksToOneHost(markdown)).toBe(2);
  });

  it("are zero without links", () => {
    expect(mostLinksToOneHost("# Plain text, example.com is not counted")).toBe(
      0,
    );
  });
});

describe("host lists", () => {
  it("match a host, its subdomains and * within a label, anywhere in text", () => {
    const pattern = hostPattern("example.com, *.example.net shop-*.example.org");

    for (
      const text of [
        "see example.com",
        "https://WWW.Example.com/x",
        "https://deep.sub.example.com",
        "https://example.net/",
        "https://shop-anything.example.org/page",
      ]
    ) {
      expect(pattern.test(text), text).toBe(true);
    }

    for (
      const text of [
        "notexample.com",
        "example.community",
        "example.org",
        "shop.example.org",
      ]
    ) {
      expect(pattern.test(text), text).toBe(false);
    }
  });

  it("are null when empty", () => {
    expect(hostPattern("")).toBe(null);
    expect(hostPattern(" , ")).toBe(null);
    expect(hostPattern(undefined)).toBe(null);
  });

  it("normalize hosts like links do", () => {
    expect(normalizeHost("WWW.Example.COM.")).toBe("example.com");
    expect(normalizeHost("user@host.example:443")).toBe("host.example");
  });
});
