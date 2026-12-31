import { useLocale } from "../../app/locale.ts";
import { useState } from "react";
import { ColorField, Field, IconButton, MIXED, Section, Select } from "../../components/controls.tsx";
import { changeCorner, CORNERS, readCorners, writeCorners } from "../paint.ts";
import { type Bench, length, shorten } from "../useBench.ts";

const STYLES = [{ value: "", label: "Not set" }, { value: "solid", label: "Solid" }, { value: "dashed", label: "Dashed" }, { value: "dotted", label: "Dotted" }];
const NAMES = ["top left", "top right", "bottom right", "bottom left"] as const;

function CornerFields({ bench }: { bench: Bench }) {
  const { nodes, now, set, setEach, preview } = bench;
  const found = nodes.map((node) => readCorners(node.styles));
  const custom = found.some((corners) => corners === null);
  const corner = (at: number) => (found.every((corners) => corners?.[at] === found[0]?.[at]) ? found[0]?.[at] ?? "" : MIXED);
  const equal = !custom && CORNERS.every((_name, at) => corner(at) !== MIXED && corner(at) === corner(0));
  const [each, setOpen] = useState(!custom && !equal && nodes.length === 1);
  const radius = (text: string) => {
    const value = length("border-radius")(text);
    if (!value) return value;
    const corners = readCorners({ "border-radius": value });
    return corners?.every((corner) => corner === value) ? value : null;
  };
  const uniform = (value: string) => writeCorners([value, value, value, value]);
  return (
    <>
      <div className="field-with-action">
        <Field label="Corner radius" value={equal ? shorten(corner(0)) : custom ? bench.read("border-radius") : MIXED} placeholder={now("border-top-left-radius")} step={custom ? undefined : 1} parse={length("border-radius")} onCommit={(value) => set(uniform(value), "Corner radius")} onScrub={(value) => preview(value === null ? null : uniform(value))} />
        <IconButton icon="corners" label="Set each corner" disabled={custom} aria-pressed={!custom && each} className="is-small" onClick={() => setOpen(!each)} />
      </div>
      {!custom && each && (
        <div className="corner-grid">
          {([0, 1, 3, 2] as const).map((at) => (
            <Field key={at} label={`Corner ${NAMES[at]}`} short={["TL", "TR", "BR", "BL"][at]!} value={shorten(corner(at))} placeholder={now(`border-${CORNERS[at]}-radius`)} step={1} parse={radius} onCommit={(value) => setEach((node) => changeCorner(node.styles, at, value), "Corner radius")} onScrub={(value) => preview(value === null ? null : (node) => changeCorner(node.styles, at, value))} />
          ))}
        </div>
      )}
    </>
  );
}

export function StrokeSection({ bench }: { bench: Bench }) {
  const ko = useLocale() === "ko";
  const { read, now, set, put, preview, scrub } = bench;
  const style = read("border-style");
  const border = (value: string) => ({ "border-width": value || null, "border-style": value && value !== "0px" ? (style && style !== MIXED ? style : "solid") : null });
  return (
    <Section title="Stroke and corners">
      <ColorField label="Border color" value={read("border-color")} onPreview={scrub("border-color")} onCommit={put("border-color", "Border color")} />
      <div className="grid-2">
        <Field label="Border width" short="Width" value={shorten(read("border-width"))} placeholder={now("border-top-width")} step={1} parse={length("border-width")} onCommit={(value) => set(border(value), "Border width")} onScrub={(value) => preview(value === null ? null : border(value))} />
        <Select label="Style" value={style} options={STYLES.map((option) => option.value === "solid" && ko ? { ...option, label: "실선" } : option)} onChange={put("border-style", "Border style")} />
      </div>
      <CornerFields bench={bench} />
    </Section>
  );
}
