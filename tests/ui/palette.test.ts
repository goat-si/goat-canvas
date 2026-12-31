import { describe, expect, it } from "vitest";
import { type Command, searchCommands } from "../../src/components/commands.ts";
import { rank } from "../../src/components/fuzzy.ts";
import { addToNumber, dragAmount } from "../../src/components/number.ts";
import { colorCode, fileOf } from "../../src/panels/codeFile.ts";
import { exportReactTailwind } from "../../src/core/codegen.ts";
import { sampleDoc } from "../helpers.ts";

const command = (label: string, group: Command["group"], words = ""): Command => ({ id: label, label, group, words, icon: "box", run: () => {} });

describe("search", () => {
  it("prefers the start of a label, then of a word, then keywords, then scattered letters", () => {
    const scores = [rank("nav", "Navbar"), rank("bar", "Side bar"), rank("menu", "Navbar", "menu links"), rank("nvb", "Navbar")];
    expect(scores.every((score) => score !== null)).toBe(true);
    expect([...scores].sort((a, b) => b! - a!)).toEqual(scores);
  });
  it("needs every word to fit", () => {
    expect(rank("pricing card", "Pricing Card")).not.toBeNull();
    expect(rank("pricing zebra", "Pricing Card")).toBeNull();
    expect(rank("xyz", "Button", "action")).toBeNull();
  });
  it("sorts groups by their best match and keeps the order without a query", () => {
    const all = [command("Hero", "Blocks"), command("Button", "Blocks"), command("Mobile 390", "Artboards", "phone"), command("Zoom to fit", "Actions")];
    expect(searchCommands(all, "").map((group) => group.name)).toEqual(["Blocks", "Artboards", "Actions"]);
    expect(searchCommands(all, "mob")[0]).toMatchObject({ name: "Artboards", commands: [{ label: "Mobile 390" }] });
    expect(searchCommands(all, "qqq")).toEqual([]);
  });
});

describe("numbers", () => {
  it("adds to a number and keeps its unit", () => {
    expect(addToNumber("16", 1)).toBe("17");
    expect(addToNumber("2rem", -0.5)).toBe("1.5rem");
    expect(addToNumber("-0.035em", 0.005)).toBe("-0.03em");
    expect(addToNumber("1.5", 0.05)).toBe("1.55");
    expect(addToNumber("normal", 0.1)).toBe("0.1");
  });
  it("turns a drag into steps", () => {
    const none = { shiftKey: false, altKey: false };
    expect(dragAmount(12, 1, none)).toBe(12);
    expect(dragAmount(-3, 1, { shiftKey: true, altKey: false })).toBe(-30);
    expect(dragAmount(9, 0.05, none)).toBeCloseTo(0.1);
  });
});

describe("code files", () => {
  const doc = sampleDoc();
  it("colors code without changing it", () => {
    const code = exportReactTailwind(doc, "hero");
    const pieces = colorCode(code);
    expect(pieces.map(([, text]) => text).join("")).toBe(code);
    expect(pieces).toContainEqual(["word", "export"]);
    expect(pieces).toContainEqual(["tag", "<section"]);
  });
  it("names a component file after its component, and makes a page that opens by itself", () => {
    expect(fileOf(doc, "hero", "react")).toMatchObject({ name: "Hero.tsx", text: expect.stringContaining("export function Hero()") });
    const page = fileOf(doc, "hero", "html");
    expect(page.name).toBe("hero.html");
    expect(page.text).toMatch(/^<!doctype html>[\s\S]*<title>Hero<\/title>[\s\S]*<section[\s\S]*<\/html>\n$/);
  });
});
