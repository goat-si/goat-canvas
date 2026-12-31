import { useMemo, useState } from "react";
import { ColorField, Field, IconButton, MIXED, Section, Segments, Select } from "../components/controls.tsx";
import { MONO, SANS } from "../core/baseline.ts";
import { exportInlineHtml, exportReactTailwind } from "../core/codegen.ts";
import { isVoidTag } from "../core/sanitizer.ts";
import type { CanvasDoc, LayerPatchOp, StyleInput } from "../core/types.ts";
import { copyCode, exportPng } from "../interaction/clipboard.ts";
import { sendToChat } from "../interaction/chat.ts";
import { useApp, useEditor } from "../state/useEditor.ts";

export const PRESETS = [
  { name: "Desktop", width: 1440, height: 900 }, { name: "Tablet", width: 834, height: 1194 }, { name: "Mobile", width: 390, height: 844 },
] as const;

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
const shorten = (value: string) => value.replace(/^(-?[\d.]+)px$/, "$1");

function NewArtboards() {
  const { editor, view } = useApp();
  return (
    <Section title="New artboard">
      <div className="preset-list">
        {PRESETS.map(({ name, width, height }) => (
          <button key={name} type="button" onClick={() => {
            const result = editor.edit([{ op: "insert", parentId: editor.state.pageId, node: { tag: "section", name, styles: { width, height, background: "#ffffff" } } }], `Add ${name}`, ({ created }) => created);
            if (result) requestAnimationFrame(() => view.fitSelection());
          }}><span>{name}</span><span>{width} × {height}</span></button>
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
      <div className="button-grid">
        <button type="button" className="button" onClick={() => void copyCode(editor, id, "react")}>Copy React + Tailwind</button>
        <button type="button" className="button" onClick={() => void copyCode(editor, id, "html")}>Copy HTML</button>
      </div>
      <Segments label="PNG size" value={String(scale)} options={[{ value: "1", label: "1x" }, { value: "2", label: "2x" }]} onChange={(value) => setScale(value === "1" ? 1 : 2)} />
      <div className="button-grid">
        <button type="button" className="button" onClick={() => void exportPng(editor, id, scale, "copy")}>Copy PNG</button>
        <button type="button" className="button" onClick={() => void exportPng(editor, id, scale, "download")}>Save PNG</button>
      </div>
      <Segments label="Show code" value={shown} options={[{ value: "", label: "Off" }, { value: "react", label: "React" }, { value: "html", label: "HTML" }]} onChange={(value) => setShown(value as typeof shown)} />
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
  const element = view.stage.styledElementOf(id);
  const computed = element ? getComputedStyle(element) : null;
  const read = (property: string): string => {
    const value = first.styles[property] ?? "";
    return nodes.every((node) => (node.styles[property] ?? "") === value) ? value : MIXED;
  };
  const now = (property: string) => shorten(computed?.getPropertyValue(property) ?? "");
  const set = (styles: StyleInput, label: string) => editor.edit(nodes.map((node): LayerPatchOp => ({ op: "update_style", nodeId: node.id, styles })), label);
  const put = (property: string, label: string) => (value: string) => set({ [property]: value || null }, label);
  const preview = (property: string) => (value: string) => {
    for (const node of nodes) view.stage.rendererFor(node.id)?.preview(node.id, { [property]: value });
  };
  const lengthField = (property: string, label: string, short: string) => (
    <Field label={label} short={short} value={shorten(read(property))} placeholder={now(property)} step={1} parse={length(property)} onCommit={put(property, label)} />
  );
  const color = (property: string, label: string, name: string) => (
    <ColorField label={label} value={read(property)} fallback={computed?.getPropertyValue(property)} onPreview={preview(property)} onCommit={put(property, name)} />
  );
  const flex = read("display").includes("flex");
  const column = read("flex-direction").startsWith("column");
  const free = read("position") === "absolute";
  const isText = nodes.every((node) => node.text !== undefined && node.children.length === 0);
  const drawing = nodes.some((node) => node.tag === "svg");
  const container = nodes.every((node) => !isVoidTag(node.tag) && node.tag !== "svg" && node.text === undefined);

  const place = (value: string) => {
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
  const direction = (value: string) => {
    if (value === "off") set({ display: null, "flex-direction": null, "align-items": null, "justify-content": null, gap: null }, "Remove flex");
    else set({ display: "flex", "flex-direction": value }, "Flex direction");
  };

  return (
    <div className="inspector" key={selection.join()}>
      <header className="inspector-head">
        <div><h2 title={first.name}>{nodes.length === 1 ? first.name : `${nodes.length} layers`}</h2>{nodes.length === 1 && <p>{frame ? "Artboard" : `<${first.tag}>`}</p>}</div>
        <IconButton icon="send" label="Send to GOAT Chat" onClick={() => void sendToChat(editor)} />
      </header>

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
            <Segments label="Place" value={free ? "free" : "flow"} options={[{ value: "flow", label: "In flow" }, { value: "free", label: "Free" }]} onChange={place} />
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
        <Section title="Flex">
          <Segments label="Direction" value={flex ? (column ? "column" : "row") : "off"} options={[{ value: "off", label: "Off" }, { value: "row", label: "Row" }, { value: "column", label: "Column" }]} onChange={direction} />
          {flex && (
            <>
              <Segments label="Align" value={read("align-items") || "stretch"} options={[{ value: "flex-start", label: "Start" }, { value: "center", label: "Center" }, { value: "flex-end", label: "End" }, { value: "stretch", label: "Fill" }]} onChange={put("align-items", "Align")} />
              <Segments label="Justify" value={read("justify-content") || "flex-start"} options={[{ value: "flex-start", label: "Start" }, { value: "center", label: "Center" }, { value: "flex-end", label: "End" }, { value: "space-between", label: "Space" }]} onChange={put("justify-content", "Justify")} />
              <div className="grid-2">{lengthField("gap", "Gap", "Gap")}</div>
            </>
          )}
        </Section>
      )}

      {!drawing && (
        <Section title="Padding">
          <div className="grid-4">{SIDES.map((side) => <Field key={side} label={`Padding ${side}`} short={side[0]!.toUpperCase()} value={shorten(read(`padding-${side}`))} placeholder={now(`padding-${side}`)} step={1} parse={length(`padding-${side}`)} onCommit={put(`padding-${side}`, "Padding")} />)}</div>
        </Section>
      )}

      <Section title="Fill">
        {color("background-color", "Fill", "Fill")}
        <Field label="Layer opacity" value={read("opacity") === MIXED ? MIXED : read("opacity") ? String(Math.round(Number(read("opacity")) * 100)) : ""} placeholder="100" step={1} parse={(text) => (text === "" ? "" : Number.isFinite(Number.parseFloat(text)) ? String(Math.min(100, Math.max(0, Number.parseFloat(text)))) : null)} onCommit={(value) => set({ opacity: value === "" || value === "100" ? null : String(Number(value) / 100) }, "Opacity")} />
      </Section>

      {!drawing && (
        <Section title="Text">
          {isText && nodes.length === 1 && <label className="text-content"><span className="sr-only">Text content</span><textarea key={first.text} defaultValue={first.text} rows={2} spellCheck={false} onBlur={(event) => event.currentTarget.value !== first.text && editor.edit([{ op: "update_text", nodeId: id, text: event.currentTarget.value }], "Edit text")} /></label>}
          {color("color", "Text color", "Text color")}
          <Select label="Font" value={read("font-family")} options={FONTS} onChange={put("font-family", "Font")} />
          <Select label="Weight" value={read("font-weight")} options={WEIGHTS} onChange={put("font-weight", "Weight")} />
          <div className="grid-2">
            {lengthField("font-size", "Font size", "Size")}
            <Field label="Line height" short="Line" value={shorten(read("line-height"))} placeholder={now("line-height")} step={0.05} parse={(text) => (text === "" || CSS.supports("line-height", text) ? text : null)} onCommit={put("line-height", "Line height")} />
            {lengthField("letter-spacing", "Letter spacing", "Track")}
          </div>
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

      {nodes.length === 1 && <ExportSection doc={doc} id={id} />}
    </div>
  );
}
