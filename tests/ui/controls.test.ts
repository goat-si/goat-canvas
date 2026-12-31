// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Field, Swatch } from "../../src/components/controls.tsx";
import { parseColor } from "../../src/core/color.ts";

let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const captured = new WeakMap<Element, number>();
  Object.assign(HTMLElement.prototype, {
    setPointerCapture(this: Element, id: number) { captured.set(this, id); },
    releasePointerCapture(this: Element) { captured.delete(this); },
    hasPointerCapture(this: Element, id: number) { return captured.get(this) === id; },
  });
  document.body.innerHTML = "<div></div>";
  root = createRoot(document.body.firstElementChild!);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
const input = () => document.querySelector("input")!;

it("stores the color that was picked, and takes a preview back that was never stored", () => {
  const onPreview = vi.fn();
  const onCommit = vi.fn();
  act(() => root.render(createElement(Swatch, { label: "Fill", color: parseColor("#112233"), onPreview, onCommit })));
  act(() => {
    setValue.call(input(), "#ff0000");
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(onPreview).toHaveBeenLastCalledWith("#ff0000");
  act(() => void input().dispatchEvent(new Event("change", { bubbles: true })));
  expect(onCommit.mock.calls).toEqual([["#ff0000"]]);
  act(() => {
    setValue.call(input(), "#00ff00");
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => root.render(null));
  expect(onPreview).toHaveBeenLastCalledWith(null);
  expect(onCommit).toHaveBeenCalledTimes(1);
});

const pointer = (type: string, clientX: number, pointerId = 1) => act(() => void document.querySelector("label")!.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, clientX, pointerId })));
const field = (more: { disabled?: boolean } = {}) => {
  const onScrub = vi.fn();
  const onCommit = vi.fn();
  const render = (change: { disabled?: boolean }) => act(() => root.render(createElement(Field, { label: "Width", value: "40", step: 1, onScrub, onCommit, ...change })));
  render(more);
  return { onScrub, onCommit, render };
};

it("previews while a label is dragged and commits once", () => {
  const { onScrub, onCommit } = field();
  pointer("pointerdown", 100);
  pointer("pointermove", 101);
  expect(onScrub).not.toHaveBeenCalled();
  pointer("pointermove", 110);
  pointer("pointermove", 125);
  expect(onScrub.mock.calls).toEqual([["50"], ["65"]]);
  expect(onCommit).not.toHaveBeenCalled();
  pointer("pointerup", 125);
  expect(onScrub).toHaveBeenLastCalledWith(null);
  expect(onCommit.mock.calls).toEqual([["65"]]);
});

it("takes a drag back on Escape, and hears Escape only while it runs", () => {
  const { onScrub, onCommit } = field();
  const outside = vi.fn();
  addEventListener("keydown", outside);
  const escape = () => act(() => void document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  pointer("pointerdown", 0);
  pointer("pointermove", 20);
  pointer("pointerdown", 5, 2);
  pointer("pointermove", 90, 2);
  expect(onScrub).toHaveBeenLastCalledWith("60");
  escape();
  expect(outside).not.toHaveBeenCalled();
  expect(onScrub).toHaveBeenLastCalledWith(null);
  expect(onCommit).not.toHaveBeenCalled();
  expect(input().value).toBe("40");
  escape();
  expect(outside).toHaveBeenCalledTimes(1);
  removeEventListener("keydown", outside);
});

it("restores the layer when it gets locked during a drag", () => {
  const { onScrub, onCommit, render } = field();
  pointer("pointerdown", 0);
  pointer("pointermove", 20);
  render({ disabled: true });
  expect(onScrub).toHaveBeenLastCalledWith(null);
  expect(onCommit).not.toHaveBeenCalled();
  expect(input().value).toBe("40");
});
