import { describe, expect, it } from "vitest";
import { SHORTCUT_ROWS } from "../../src/components/Shortcuts.tsx";

describe("prototype shortcuts", () => {
  it("keeps the presentation and component chords in the English/Korean overlay", () => {
    expect(SHORTCUT_ROWS).toEqual(expect.arrayContaining([
      expect.arrayContaining(["?", "Show shortcuts", "단축키 보기"]),
      expect.arrayContaining([expect.stringMatching(/K$/), "Create component", "컴포넌트 만들기"]),
    ]));
    expect(SHORTCUT_ROWS.find((row) => row[1] === "Present")?.[0]).toMatch(/↵/);
    expect(SHORTCUT_ROWS.find((row) => row[1] === "Send selection to GOAT Chat")?.[0]).toMatch(/↵/);
  });
});
