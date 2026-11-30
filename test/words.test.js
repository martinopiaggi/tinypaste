import { describe, expect, it } from "vitest";
import { wordPattern } from "../src/words.js";

describe("word lists", () => {
  it("match phrases ignoring case, spacing and line breaks", () => {
    const pattern = wordPattern("cheap widgets | best widget store\nwidgetopolis");

    for (
      const text of [
        "Buy CHEAP widgets now",
        "the best   widget\nstore in town",
        "visit widgetopolis.",
      ]
    ) {
      expect(pattern.test(text), text).toBe(true);
    }

    expect(pattern.test("cheap gadgets")).toBe(false);
  });

  it("match whole words only, in any script", () => {
    const pattern = wordPattern("spam | café");

    expect(pattern.test("no spam here")).toBe(true);
    expect(pattern.test("spamming and antispam")).toBe(false);
    expect(pattern.test("un café noir")).toBe(true);
    expect(pattern.test("cafés")).toBe(false);
  });

  it("treat straight and curly quotes alike", () => {
    const pattern = wordPattern("the world's best widget");

    expect(pattern.test("The world’s best widget")).toBe(true);
    expect(pattern.test("the world's best widget")).toBe(true);
  });

  it("let * stand for a few words on one line", () => {
    const pattern = wordPattern("buy * today");

    expect(pattern.test("buy our shiny widgets today")).toBe(true);
    expect(pattern.test("buy\ntoday")).toBe(true);
    expect(pattern.test(`buy ${"x".repeat(200)} today`)).toBe(false);
    expect(pattern.test("buy widgets\nand more today")).toBe(false);
  });

  it("read special characters literally", () => {
    const pattern = wordPattern("50% off (today) | a+b");

    expect(pattern.test("get 50% off (today) only")).toBe(true);
    expect(pattern.test("get 50 off today only")).toBe(false);
    expect(pattern.test("a+b")).toBe(true);
    expect(pattern.test("aab")).toBe(false);
  });

  it("are null when empty", () => {
    expect(wordPattern("")).toBe(null);
    expect(wordPattern(" | \n | * ")).toBe(null);
    expect(wordPattern(undefined)).toBe(null);
  });
});
