import { useState } from "react";
import { ColorField, Field, IconButton, MIXED, Section, Select } from "../../components/controls.tsx";
import { CORNERS, type Corners, readCorners, writeCorners } from "../paint.ts";
import { type Bench, length, shorten } from "../useBench.ts";

const STYLES = [{ value: "", label: "Not set" }, { value: "solid", label: "Solid" }, { value: "dashed", label: "Dashed" }, { value: "dotted", label: "Dotted" }];
const NAMES = ["top left", "top right", "bottom right", "bottom left"] as const;

function CornerFields({ bench }: { bench: Bench }) {
  const { nodes, now, set, preview } = bench;
  const found = nodes.map((node) => readCorners(node.styles));
  const same = found.every((corners) => JSON.stringify(corners) === JSON.stringify(found[0]));
  const corners: Corners | null = same ? found[0]! : null;
  const equal = corners !== null && corners.every((value) => value === corners[0]);
  const [each, setEach] = useState(corners !== null && !equal);
  const radius = length("border-radius");
  const change = (at: number, value: string): Corners => (corners ?? ["", "", "", ""]).map((corner, i) => (i === at ? value : corner)) as unknown as Corners;
  const uniform = (value: string): Corners => [value, value, value, value];
  const show = (next: Corners | null) => preview(next && writeCorners(next));
  return (
    <>
      <div className="field-with-action">
        <Field label="Corner radius" value={equal ? shorten(corners[0]) : same && !corners ? bench.read("border-radius") : MIXED} placeholder={now("border-top-left-radius")} step={1} parse={radius} onCommit={(value) => set(writeCorners(uniform(value)), "Corner radius")} onScrub={(value) => show(value === null ? null : uniform(value))} />
        <IconButton icon="corners" label="Set each corner" aria-pressed={each} className="is-small" onClick={() => setEach(!each)} />
      </div>
      {each && (
        <div className="corner-grid">
          {([0, 1, 3, 2] as const).map((at) => (
            <Field key={at} label={`Corner ${NAMES[at]}`} short={["TL", "TR", "BR", "BL"][at]!} value={corners ? shorten(corners[at]) : MIXED} placeholder={now(`border-${CORNERS[at]}-radius`)} step={1} parse={radius} onCommit={(value) => set(writeCorners(change(at, value)), "Corner radius")} onScrub={(value) => show(value === null ? null : change(at, value))} />
          ))}
        </div>
      )}
    </>
  );
}

export function StrokeSection({ bench }: { bench: Bench }) {
  const { read, now, set, put, preview } = bench;
  const style = read("border-style");
  const border = (value: string) => ({ "border-width": value || null, "border-style": value && value !== "0px" ? (style && style !== MIXED ? style : "solid") : null });
  return (
    <Section title="Stroke and corners">
      <ColorField label="Border color" value={read("border-color")} onPreview={(value) => preview({ "border-color": value })} onCommit={put("border-color", "Border color")} />
      <div className="grid-2">
        <Field label="Border width" short="Width" value={shorten(read("border-width"))} placeholder={now("border-top-width")} step={1} parse={length("border-width")} onCommit={(value) => set(border(value), "Border width")} onScrub={(value) => preview(value === null ? null : border(value))} />
        <Select label="Style" value={style} options={STYLES} onChange={put("border-style", "Border style")} />
      </div>
      <CornerFields bench={bench} />
    </Section>
  );
}
