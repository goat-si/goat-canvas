import { describe, expect, it } from "vitest";
import { diffDocs, EMPTY_HISTORY, record, step } from "../../src/core/history.ts";
import { sampleDoc } from "../helpers.ts";

describe("token history", () => {
  it("undoes one token transaction and keeps a remote key change", () => {
    const start = { ...sampleDoc(), tokens: { "color-brand": "#0b6b45", "spacing-gap": "8px" } };
    const after = { ...start, tokens: { ...start.tokens, "color-brand": "#ffffff", "radius-card": "12px" } };
    const history = record(EMPTY_HISTORY, diffDocs(start, after, "Update token"));
    const remote = { ...after, tokens: { ...after.tokens, "color-brand": "#000000" } };
    const undone = step(remote, history, "back")!;
    expect(undone.result.doc?.tokens).toEqual({ "color-brand": "#000000", "spacing-gap": "8px" });
    expect(undone.history.future).toHaveLength(1);
  });
});
