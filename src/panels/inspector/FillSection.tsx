import { useT } from "../../app/locale.ts";
import { useMemo, useState } from "react";
import { ColorField, Field, IconButton, MIXED, Section, Segments, ShortColor, Slider } from "../../components/controls.tsx";
import { formatColor, parseColor } from "../../core/color.ts";
import { resolveTokenValue } from "../../core/tokens.ts";
import type { CanvasDoc } from "../../core/types.ts";
import { formatGradient, type Gradient, parseFillGradient, reverseGradient, type Stop } from "../paint.ts";
import type { Bench } from "../useBench.ts";
import { GradientTrack } from "./GradientTrack.tsx";
import "../../styles/effects.css";

const PRESETS: readonly (readonly [string, Gradient])[] = [
  ["Paper", { angle: 180, stops: [{ color: "#ffffff", at: 0 }, { color: "#e9ebee", at: 100 }] }],
  ["Graphite", { angle: 180, stops: [{ color: "#3a3d44", at: 0 }, { color: "#17181b", at: 100 }] }],
  ["Mist", { angle: 180, stops: [{ color: "#e4eef5", at: 0 }, { color: "#f8fafb", at: 100 }] }],
  ["Sand", { angle: 160, stops: [{ color: "#f6efe2", at: 0 }, { color: "#e3d3b8", at: 100 }] }],
  ["Moss", { angle: 160, stops: [{ color: "#2f6b4f", at: 0 }, { color: "#143528", at: 100 }] }],
  ["Fade out", { angle: 180, stops: [{ color: "rgba(23, 24, 27, 0)", at: 0 }, { color: "rgba(23, 24, 27, 0.8)", at: 100 }] }],
];
const SHOWN_COLORS = 8;

/** The colors this document uses most. */
export function documentColors(doc: CanvasDoc): string[] {
  const seen = new Map<string, number>();
  for (const node of Object.values(doc.nodes)) {
    for (const property of ["background-color", "color", "border-color"]) {
      const color = parseColor(resolveTokenValue(node.styles[property] ?? "", doc.tokens) ?? undefined);
      if (!color || color.alpha === 0) continue;
      const text = formatColor(color);
      seen.set(text, (seen.get(text) ?? 0) + 1);
    }
  }
  return [...seen].sort((a, b) => b[1] - a[1]).slice(0, SHOWN_COLORS).map(([color]) => color);
}

function GradientEditor({ bench, gradient }: { bench: Bench; gradient: Gradient }) {
  const t = useT();
  const [draft, setDraft] = useState<Gradient | null>(null);
  const radial = gradient.radial !== undefined;
  const store = (next: Gradient) => bench.set({ "background-image": formatGradient(next) }, "Gradient");
  const show = (next: Gradient | null, handle = false) => {
    setDraft(handle ? next : null);
    bench.preview(next && { "background-image": formatGradient(next) });
  };
  const withStop = (at: number, change: Partial<Stop>): Gradient => ({ ...gradient, stops: gradient.stops.map((stop, i) => (i === at ? { ...stop, ...change } : stop)) });
  const percent = (text: string) => (/^-?(?:\d*\.)?\d+%?$/.test(text) ? String(Math.min(100, Math.max(0, Number.parseFloat(text)))) : null);
  const addStop = () => {
    const stops = [...gradient.stops];
    let gap = 1;
    for (let i = 2; i < stops.length; i++) {
      if (stops[i]!.at - stops[i - 1]!.at > stops[gap]!.at - stops[gap - 1]!.at) gap = i;
    }
    const left = stops[gap - 1]!;
    stops.splice(gap, 0, { color: left.color, at: Math.round((left.at + stops[gap]!.at) * 50) / 100 });
    store({ ...gradient, stops });
  };
  return (
    <>
      <Segments label="Shape" value={radial ? "radial" : "linear"} options={[{ value: "linear", label: "Linear" }, { value: "radial", label: "Radial" }]}
        onChange={(kind) => {
          if ((kind === "radial") !== radial) store({ ...gradient, radial: radial ? undefined : "circle" });
        }} />
      <GradientTrack stops={(draft ?? gradient).stops} tokens={bench.doc.tokens}
        onPreview={(i, at) => show(at === null ? null : withStop(i, { at }), true)}
        onCommit={(i, at) => { if (at !== gradient.stops[i]!.at) store(withStop(i, { at })); }} />
      <div className="gradient-direction">
        {radial ? <span>{t("Center to edge")}</span> :
          <Field label="Angle" value={String(gradient.angle)} step={1} parse={(text) => {
            const value = Number.parseFloat(text);
            return /^-?(?:\d*\.)?\d+(deg|°)?$/.test(text) && Number.isFinite(value) ? String(((value % 360) + 360) % 360) : null;
          }} onCommit={(text) => store({ ...gradient, angle: Number(text) })} onScrub={(text) => show(text === null ? null : { ...gradient, angle: Number(text) })} />}
        <button className="button" type="button" onClick={() => store(reverseGradient(gradient))}>{t("Reverse")}</button>
      </div>
      <ul className="stops">
        {gradient.stops.map((stop, i) => (
          <li key={i} className="stop">
            <ShortColor label={t("Stop {n}", { n: i + 1 })} value={stop.color} onPreview={(color) => show(color === null ? null : withStop(i, { color }))} onCommit={(color) => store(withStop(i, { color }))} />
            <Field label={t("Stop {n} place in percent", { n: i + 1 })} short="%" value={String(draft?.stops[i]?.at ?? stop.at)} step={1} parse={percent} onCommit={(text) => store(withStop(i, { at: Number(text) }))} onScrub={(text) => show(text === null ? null : withStop(i, { at: Number(text) }))} />
            <IconButton icon="close" label={t("Remove stop {n}", { n: i + 1 })} className="is-small" disabled={gradient.stops.length < 3} onClick={() => store({ ...gradient, stops: gradient.stops.filter((_stop, at) => at !== i) })} />
          </li>
        ))}
      </ul>
      <button type="button" className="button" onClick={addStop}>{t("Add stop")}</button>
      <Presets bench={bench} radial={gradient.radial} />
    </>
  );
}

function Presets({ bench, radial }: { bench: Bench; radial: Gradient["radial"] }) {
  const t = useT();
  return (
    <div className="swatches" role="group" aria-label={t("Gradient presets")}>
      {PRESETS.map(([name, gradient]) => <button key={name} type="button" className="swatch-button" style={{ "--swatch-fill": formatGradient({ ...gradient, radial }) } as React.CSSProperties} title={t(name)} aria-label={t(name)} onClick={() => bench.set({ "background-image": formatGradient({ ...gradient, radial }) }, "Gradient")} />)}
    </div>
  );
}

export function FillSection({ bench }: { bench: Bench }) {
  const t = useT();
  const { read, set, put, preview, scrub, doc } = bench;
  const image = read("background-image");
  const gradient = image === MIXED ? null : parseFillGradient(image);
  const mode = image === MIXED ? MIXED : gradient ? "gradient" : image && image !== "none" ? "custom" : "solid";
  const colors = useMemo(() => documentColors(doc), [doc]);
  const fill = read("background-color");
  const solid = parseColor(resolveTokenValue(fill, doc.tokens) ?? undefined);
  const selectedColor = solid && formatColor(solid);
  const choose = (value: string) => {
    if (value === mode) return;
    if (value === "solid") return set({ "background-image": null }, "Fill");
    const from = fill.startsWith("$") ? fill : solid && solid.alpha > 0 ? formatColor(solid) : "#e9ebee";
    set({ "background-image": formatGradient({ angle: 180, stops: [{ color: from, at: 0 }, { color: from === "#ffffff" ? "#e9ebee" : "#ffffff", at: 100 }] }) }, "Gradient");
  };
  const opacity = read("opacity");
  const customOpacity = opacity !== MIXED && !Number.isFinite(Number(opacity));
  const percent = opacity === MIXED || customOpacity ? opacity : opacity ? String(Math.round(Number(opacity) * 100)) : "";
  const setOpacity = (value: string) => set({ opacity: value === "" || value === "100" ? null : String(Number(value) / 100) }, "Opacity");
  return (
    <Section title="Fill">
      <Segments label="Type" value={mode} options={[{ value: "solid", label: "Solid" }, { value: "gradient", label: "Gradient" }]} onChange={choose} />
      {mode === "custom" && <p className="custom-value"><code>{image}</code>{t("This fill was written by hand. Pick a type to replace it.")}</p>}
      {gradient ? <GradientEditor bench={bench} gradient={gradient} /> : (
        <>
          <ColorField label="Fill" value={fill} onPreview={scrub("background-color")} onCommit={put("background-color", "Fill")} />
          {colors.length > 0 && (
            <div className="swatches" role="group" aria-label={t("Colors in this document")}>
              {colors.map((color) => <button key={color} type="button" className="swatch-button" style={{ "--swatch-fill": `linear-gradient(${color}, ${color})` } as React.CSSProperties} title={color} aria-label={color} aria-pressed={selectedColor === color} onClick={() => set({ "background-color": color }, "Fill")} />)}
            </div>
          )}
        </>
      )}
      <div className="slider-row">
        <Field label="Opacity" disabled={customOpacity} value={percent} placeholder="100" step={1} parse={(text) => (text === "" ? "" : Number.isFinite(Number.parseFloat(text)) ? String(Math.min(100, Math.max(0, Number.parseFloat(text)))) : null)} onCommit={setOpacity}
          onScrub={(text) => preview(text === null ? null : { opacity: String(Number(text || 100) / 100) })} />
        <Slider label="Opacity slider" disabled={customOpacity} value={customOpacity || percent === "" || percent === MIXED ? 100 : Number(percent)} onPreview={(value) => preview({ opacity: String(value / 100) })} onCommit={(value) => setOpacity(String(value))} />
      </div>
    </Section>
  );
}
