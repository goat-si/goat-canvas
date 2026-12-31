import { Field, MIXED, Section, Segments } from "../../components/controls.tsx";
import { isVoidTag } from "../../core/sanitizer.ts";
import type { ArtboardFrame, LayerPatchOp } from "../../core/types.ts";
import type { Rect } from "../../renderer/camera.ts";
import { type Bench, px } from "../useBench.ts";
import { ArrangeBar } from "./ArrangeBar.tsx";
import { LengthField } from "./LengthField.tsx";

const FRAME_FIELDS = [["X", "X", "x", "left", "Move artboard"], ["Y", "Y", "y", "top", "Move artboard"], ["Width", "W", "width", "width", "Resize"], ["Height", "H", "height", "height", "Resize"]] as const;

function FrameFields({ bench, frame }: { bench: Bench; frame: ArtboardFrame }) {
  const { stage, overlay } = bench.view;
  const scrub = (key: keyof Rect) => (value: string | null) => {
    if (value === null) stage.restoreFrame(frame.id);
    else stage.previewFrame(frame.id, { ...frame, [key]: Number.parseFloat(value) });
    overlay.invalidate();
  };
  return (
    <div className="grid-2">
      {FRAME_FIELDS.map(([label, short, key, property, action]) => (
        <Field key={key} label={label} short={short} value={String(frame[key])} step={1} parse={px} onCommit={(value) => bench.set({ [property]: value }, action)} onScrub={scrub(key)} />
      ))}
    </div>
  );
}

/** Lifts layers out of the flow at the place where they are now. */
function placeFreely({ editor, view, doc, nodes }: Bench): void {
  const ops: LayerPatchOp[] = [];
  for (const node of nodes) {
    const box = view.stage.styledElementOf(node.id);
    const parent = node.parentId ? view.stage.styledElementOf(node.parentId) : null;
    if (!(box instanceof HTMLElement) || !parent) continue;
    if (!doc.frames[node.parentId!] && getComputedStyle(parent).position === "static") ops.push({ op: "update_style", nodeId: node.parentId!, styles: { position: "relative" } });
    const zoom = view.camera.camera.z;
    const a = box.getBoundingClientRect();
    const b = parent.getBoundingClientRect();
    ops.push({ op: "update_style", nodeId: node.id, styles: { position: "absolute", left: Math.round((a.left - b.left) / zoom - parent.clientLeft), top: Math.round((a.top - b.top) / zoom - parent.clientTop), width: Math.round(a.width / zoom) } });
  }
  editor.edit(ops, "Place freely");
}

export function LayoutSection({ bench }: { bench: Bench }) {
  const { doc, nodes, frame, read, set, put } = bench;
  const free = read("position") === "absolute";
  const flex = read("display").includes("flex");
  const direction = read("display") === MIXED || (flex && read("flex-direction") === MIXED) ? MIXED : flex ? (read("flex-direction").startsWith("column") ? "column" : "row") : "off";
  const container = nodes.every((node) => !isVoidTag(node.tag) && node.tag !== "svg" && node.text === undefined);
  const setDirection = (value: string) => {
    if (value === "off") set({ display: null, "flex-direction": null, "align-items": null, "justify-content": null, gap: null }, "Remove flex");
    else set({ display: "flex", "flex-direction": value }, "Flex direction");
  };
  return (
    <>
      <Section title="Layout">
        <ArrangeBar bench={bench} />
        {frame ? <FrameFields bench={bench} frame={frame} /> : nodes.some((node) => !doc.frames[node.id]) && (
          <>
            <Segments label="Place" value={read("position") === MIXED ? MIXED : free ? "free" : "flow"} options={[{ value: "flow", label: "In line" }, { value: "free", label: "Free" }]} onChange={(value) => (value === "flow" ? set({ position: null, left: null, top: null, right: null, bottom: null }, "Place in flow") : placeFreely(bench))} />
            <div className="grid-2">
              {free && <LengthField bench={bench} property="left" label="X" short="X" />}
              {free && <LengthField bench={bench} property="top" label="Y" short="Y" />}
              <LengthField bench={bench} property="width" label="Width" short="W" />
              <LengthField bench={bench} property="height" label="Height" short="H" />
            </div>
          </>
        )}
      </Section>
      {container && (
        <Section title="Auto layout">
          <Segments label="Direction" value={direction} options={[{ value: "off", label: "Off" }, { value: "row", label: "Row" }, { value: "column", label: "Column" }]} onChange={setDirection} />
          {flex && (
            <>
              <Segments label="Align" value={read("align-items") || "stretch"} options={[{ value: "flex-start", label: "Start" }, { value: "center", label: "Center" }, { value: "flex-end", label: "End" }, { value: "stretch", label: "Fill" }]} onChange={put("align-items", "Align")} />
              <Segments label="Distribute" value={read("justify-content") || "flex-start"} options={[{ value: "flex-start", label: "Start" }, { value: "center", label: "Center" }, { value: "flex-end", label: "End" }, { value: "space-between", label: "Space" }]} onChange={put("justify-content", "Justify")} />
              <div className="grid-2"><LengthField bench={bench} property="gap" label="Gap" short="Gap" /></div>
            </>
          )}
        </Section>
      )}
    </>
  );
}
