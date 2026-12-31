import { useMemo, useState } from "react";
import { ColorField, Field, MIXED, Section, Segments, Select } from "../components/controls.tsx";
import { MONO, SANS } from "../core/baseline.ts";
import { isLocked } from "../core/tree.ts";
import { exportInlineHtml, exportReactTailwind } from "../core/codegen.ts";
import { isVoidTag } from "../core/sanitizer.ts";
import type { CanvasDoc, LayerPatchOp, StyleInput } from "../core/types.ts";
import { copyCode, exportPng } from "../interaction/clipboard.ts";
import { addPreset, PRESETS } from "../interaction/presets.ts";
import { useApp, useEditor } from "../state/useEditor.ts";

const SHADOWS = [
  { value: "", label: "None" }, { value: "0 1px 2px rgba(0, 0, 0, 0.08)", label: "Small" },
  { value: "0 4px 12px rgba(0, 0, 0, 0.1)", label: "Medium" }, { value: "0 16px 40px rgba(0, 0, 0, 0.16)", label: "Large" },
];
const SERIF = 'ui-serif, Georgia, "Apple SD Gothic Neo", serif';
const FONTS = [{ value: "", label: "Inherited" }, { value: SANS, label: "Sans" }, { value: SERIF, label: "Serif" }, { value: MONO, label: "Mono" }];
const WEIGHTS = [{ value: "", label: "Inherited" }, ...[300, 400, 500, 600, 700, 800].map((weight) => ({ value: String(weight), label: String(weight) }))];
const SIDES = ["top", "right", "bottom", "left"] as const;

/** A bare number means px. Anything else must be a length the browser understands. */
const length = (property: string) => (text: string) => {
  if (text === "") return "";
  const value = /^-?[\d.]+$/.test(text) ? `${text}px` : text;
  return CSS.supports(property, value) ? value : null;
};
const px = (text: string) => (/^-?\d+(\.\d+)?(px)?$/.test(text) ? `${Number.parseFloat(text)}px` : null);
const TYPES: Readonly<Record<string, string>> = { p: "Text", span: "Text", a: "Link", img: "Image", svg: "Drawing", button: "Button", input: "Input", textarea: "Input", ul: "List", ol: "List", li: "List item", label: "Label", hr: "Divider" };
const typeOf = (tag: string) => TYPES[tag] ?? (/^h[1-6]$/.test(tag) ? "Heading" : "Box");

const shorten = (value: string) => value.replace(/^(-?[\d.]+)px$/, "$1");

function NewArtboards() {
  const { editor, view } = useApp();
  return (
    <Section title="New artboard">
      <div className="preset-list">
        {PRESETS.map((preset) => (
          <button key={preset.name} type="button" onClick={() => addPreset(editor, view, preset)}><span>{preset.name}</span><span>{preset.width} × {preset.height}</span></button>
        ))}
      </div>
    </Section>
  );
}

function ExportSection({ doc, id }: { doc: CanvasDoc; id: string }) {
  const { editor } = useApp();
  const [scale, setScale] = useState<1 | 2>(2);
  const [shown, setShown] = useState<"" | "react" | "html">("");
  const code = useMemo(() => (shown === "" ? "" : shown === "react" ? exportReactTailwind(doc, id) : exportInlineHtml(doc, id)), [doc, id, shown]);
  return (
    <Section title="Export">
      <div className="button-grid is-stacked">
        <button type="button" className="button" onClick={() => void copyCode(editor, id, "react")}>Copy React + Tailwind</button>
        <button type="button" className="button" onClick={() => void copyCode(editor, id, "html")}>Copy HTML</button>
      </div>
      <Segments label="PNG size" value={String(scale)} options={[{ value: "1", label: "1x" }, { value: "2", label: "2x" }]} onChange={(value) => setScale(value === "1" ? 1 : 2)} />
      <div className="button-grid">
        <button type="button" className="button" onClick={() => void exportPng(editor, id, scale, "copy")}>Copy PNG</button>
        <button type="button" className="button" onClick={() => void exportPng(editor, id, scale, "download")}>Save PNG</button>
      </div>
      <Segments label="Code" value={shown} options={[{ value: "", label: "Off" }, { value: "react", label: "React" }, { value: "html", label: "HTML" }]} onChange={(value) => setShown(value as typeof shown)} />
      {code && <pre className="code" tabIndex={0} data-testid="code">{code}</pre>}
    </Section>
  );
}

export function Inspector() {
  const { editor, view } = useApp();
  const doc = useEditor((state) => state.doc);
  const selection = useEditor((state) => state.selection);
  const nodes = selection.map((id) => doc.nodes[id]).filter((node) => node !== undefined);
  const first = nodes[0];
  if (!first) return <><p className="empty">Select a layer to change how it looks.</p><NewArtboards /></>;

  const id = first.id;
  const frame = nodes.length === 1 ? doc.frames[id] : undefined;
  const allFrames = nodes.every((node) => doc.frames[node.id]);
  const computed = nodes.map((node) => view.stage.styledElementOf(node.id)).filter((element) => element !== null).map((element) => getComputedStyle(element));
  const locked = nodes.some((node) => isLocked(doc, node.id));
  const read = (property: string): string => {
    const value = first.styles[property] ?? "";
    return nodes.every((node) => (node.styles[property] ?? "") === value) ? value : MIXED;
  };
  /** What the browser shows for a property that is not set. Only if it is the same for every selected layer. */
  const now = (property: string, format = (style: CSSStyleDeclaration) => style.getPropertyValue(property).replace(/^(-?\d+\.\d{2})\d+px$/, "$1px")): string => {
    const values = new Set(computed.map(format));
    return values.size === 1 ? shorten([...values][0]!) : values.size > 1 ? MIXED : "";
  };
  const lineHeight = () => now("line-height", (style) => (style.lineHeight === "normal" ? "Auto" : String(Math.round((Number.parseFloat(style.lineHeight) / Number.parseFloat(style.fontSize)) * 100) / 100)));
  const set = (styles: StyleInput, label: string) => editor.edit(nodes.map((node): LayerPatchOp => ({ op: "update_style", nodeId: node.id, styles })), label);
  const put = (property: string, label: string) => (value: string) => set({ [property]: value || null }, label);
  const preview = (property: string) => (value: string) => {
    for (const node of nodes) view.stage.rendererFor(node.id)?.preview(node.id, { [property]: value });
  };
  const lengthField = (property: string, label: string, short: string) => (
    <Field label={label} short={short} value={shorten(read(property))} placeholder={now(property)} step={1} parse={length(property)} onCommit={put(property, label)} />
  );
  const color = (property: string, label: string, name: string, inherits = false) => (
    <ColorField label={label} value={read(property)} fallback={inherits ? now(property) : undefined} onPreview={preview(property)} onCommit={put(property, name)} />
  );
  const flex = read("display").includes("flex");
  const column = read("flex-direction").startsWith("column");
  const direction = read("display") === MIXED || (flex && read("flex-direction") === MIXED) ? MIXED : flex ? (column ? "column" : "row") : "off";
  const free = read("position") === "absolute";
  const place = read("position") === MIXED ? MIXED : free ? "free" : "flow";
  const isText = nodes.every((node) => node.text !== undefined && node.children.length === 0);
  const drawing = nodes.some((node) => node.tag === "svg");
  const container = nodes.every((node) => !isVoidTag(node.tag) && node.tag !== "svg" && node.text === undefined);

  const setPlace = (value: string) => {
    if (value === "flow") {
      set({ position: null, left: null, top: null, right: null, bottom: null }, "Place in flow");
      return;
    }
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
  };
  const setDirection = (value: string) => {
    if (value === "off") set({ display: null, "flex-direction": null, "align-items": null, "justify-content": null, gap: null }, "Remove flex");
    else set({ display: "flex", "flex-direction": value }, "Flex direction");
  };

  return (
    <div className="inspector" key={selection.join()}>
      <header className="inspector-head">
        <div><h2 title={first.name}>{nodes.length === 1 ? first.name : `${nodes.length} layers`}</h2>{nodes.length === 1 && <p title={`<${first.tag}>`}>{frame ? "Artboard" : typeOf(first.tag)}</p>}</div>
        {locked && (
          <p className="locked-note">{nodes.some((node) => node.locked) ? "Locked" : "Inside a locked layer"}
            {nodes.some((node) => node.locked) && <button type="button" className="button" onClick={() => editor.edit(nodes.filter((node) => node.locked).map((node) => ({ op: "toggle", nodeId: node.id, locked: false }) as const), "Unlock")}>Unlock</button>}
          </p>
        )}
      </header>

      <fieldset disabled={locked}>
      <Section title="Layout">
        {frame ? (
          <div className="grid-2">
            <Field label="X" short="X" value={String(frame.x)} step={1} parse={px} onCommit={(value) => set({ left: value }, "Move artboard")} />
            <Field label="Y" short="Y" value={String(frame.y)} step={1} parse={px} onCommit={(value) => set({ top: value }, "Move artboard")} />
            <Field label="Width" short="W" value={String(frame.width)} step={1} parse={px} onCommit={(value) => set({ width: value }, "Resize")} />
            <Field label="Height" short="H" value={String(frame.height)} step={1} parse={px} onCommit={(value) => set({ height: value }, "Resize")} />
          </div>
        ) : !allFrames && (
          <>
            <Segments label="Place" value={place} options={[{ value: "flow", label: "In line" }, { value: "free", label: "Free" }]} onChange={setPlace} />
            <div className="grid-2">
              {free && lengthField("left", "X", "X")}
              {free && lengthField("top", "Y", "Y")}
              {lengthField("width", "Width", "W")}
              {lengthField("height", "Height", "H")}
            </div>
          </>
        )}
      </Section>

      {container && (
        <Section title="Arrange">
          <Segments label="Direction" value={direction} options={[{ value: "off", label: "Off" }, { value: "row", label: "Row" }, { value: "column", label: "Column" }]} onChange={setDirection} />
          {flex && (
            <>
              <Segments label="Align" value={read("align-items") || "stretch"} options={[{ value: "flex-start", label: "Start" }, { value: "center", label: "Center" }, { value: "flex-end", label: "End" }, { value: "stretch", label: "Fill" }]} onChange={put("align-items", "Align")} />
              <Segments label="Distribute" value={read("justify-content") || "flex-start"} options={[{ value: "flex-start", label: "Start" }, { value: "center", label: "Center" }, { value: "flex-end", label: "End" }, { value: "space-between", label: "Space" }]} onChange={put("justify-content", "Justify")} />
              <div className="grid-2">{lengthField("gap", "Gap", "Gap")}</div>
            </>
          )}
        </Section>
      )}

      {!drawing && (
        <Section title="Padding">
          <div className="grid-4">{SIDES.map((side) => <Field key={side} label={`Padding ${side}`} short={side[0]!.toUpperCase()} mixed="–" value={shorten(read(`padding-${side}`))} placeholder={now(`padding-${side}`)} step={1} parse={length(`padding-${side}`)} onCommit={put(`padding-${side}`, "Padding")} />)}</div>
        </Section>
      )}

      <Section title="Fill">
        {color("background-color", "Fill", "Fill")}
        <Field label="Opacity" value={read("opacity") === MIXED ? MIXED : read("opacity") ? String(Math.round(Number(read("opacity")) * 100)) : ""} placeholder="100" step={1} parse={(text) => (text === "" ? "" : Number.isFinite(Number.parseFloat(text)) ? String(Math.min(100, Math.max(0, Number.parseFloat(text)))) : null)} onCommit={(value) => set({ opacity: value === "" || value === "100" ? null : String(Number(value) / 100) }, "Opacity")} />
      </Section>

      {!drawing && (
        <Section title="Text">
          {isText && nodes.length === 1 && <label className="text-content"><span className="sr-only">Text content</span><textarea key={first.text} defaultValue={first.text} rows={2} spellCheck={false} onBlur={(event) => event.currentTarget.value !== first.text && editor.edit([{ op: "update_text", nodeId: id, text: event.currentTarget.value }], "Edit text")} /></label>}
          {color("color", "Text color", "Text color", true)}
          <Select label="Font" value={read("font-family")} options={FONTS} onChange={put("font-family", "Font")} />
          <Select label="Weight" value={read("font-weight")} options={WEIGHTS} onChange={put("font-weight", "Weight")} />
          <Field label="Font size" value={shorten(read("font-size"))} placeholder={now("font-size")} step={1} parse={length("font-size")} onCommit={put("font-size", "Font size")} />
            <Field label="Line height" value={shorten(read("line-height"))} placeholder={lineHeight()} step={0.05} parse={(text) => (text === "" || CSS.supports("line-height", text) ? text : null)} onCommit={put("line-height", "Line height")} />
            <Field label="Letter spacing" value={shorten(read("letter-spacing"))} placeholder={now("letter-spacing")} step={0.1} parse={length("letter-spacing")} onCommit={put("letter-spacing", "Letter spacing")} />
          <Segments label="Align" value={read("text-align") || now("text-align").replace("start", "left")} options={[{ value: "left", label: "Left" }, { value: "center", label: "Center" }, { value: "right", label: "Right" }]} onChange={put("text-align", "Text align")} />
        </Section>
      )}

      {!drawing && (
        <Section title="Border and shadow">
          {color("border-color", "Border color", "Border color")}
          <div className="grid-2">
            <Field label="Border width" short="Width" value={shorten(read("border-width"))} placeholder={now("border-top-width")} step={1} parse={length("border-width")} onCommit={(value) => set({ "border-width": value || null, "border-style": value && value !== "0px" ? (read("border-style") && read("border-style") !== MIXED ? read("border-style") : "solid") : null }, "Border width")} />
            {lengthField("border-radius", "Corner radius", "Radius")}
          </div>
          <Select label="Style" value={read("border-style")} options={[{ value: "", label: "Not set" }, { value: "solid", label: "Solid" }, { value: "dashed", label: "Dashed" }, { value: "dotted", label: "Dotted" }]} onChange={put("border-style", "Border style")} />
          <Select label="Shadow" value={read("box-shadow")} options={SHADOWS} onChange={put("box-shadow", "Shadow")} />
        </Section>
      )}

      </fieldset>

      {nodes.length === 1 && <ExportSection doc={doc} id={id} />}
    </div>
  );
}
