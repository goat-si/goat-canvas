import { useMemo } from "react";
import { ColorField, Field, IconButton, MIXED, Section, Segments, ShortColor, Slider } from "../../components/controls.tsx";
import { formatColor, parseColor } from "../../core/color.ts";
import type { CanvasDoc } from "../../core/types.ts";
import { formatGradient, type Gradient, parseGradient, type Stop } from "../paint.ts";
import type { Bench } from "../useBench.ts";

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
      const color = parseColor(node.styles[property]);
      if (!color || color.alpha === 0) continue;
      const text = formatColor(color);
      seen.set(text, (seen.get(text) ?? 0) + 1);
    }
  }
  return [...seen].sort((a, b) => b[1] - a[1]).slice(0, SHOWN_COLORS).map(([color]) => color);
}

function GradientEditor({ bench, gradient }: { bench: Bench; gradient: Gradient }) {
  const store = (next: Gradient) => bench.set({ "background-image": formatGradient(next) }, "Gradient");
  const show = (next: Gradient | null) => bench.preview(next && { "background-image": formatGradient(next) });
  const withStop = (at: number, change: Partial<Stop>): Gradient => ({ ...gradient, stops: gradient.stops.map((stop, i) => (i === at ? { ...stop, ...change } : stop)) });
  const percent = (text: string) => (/^-?[\d.]+%?$/.test(text) ? String(Math.min(100, Math.max(0, Number.parseFloat(text)))) : null);
  const addStop = () => {
    const [last, before] = [gradient.stops.at(-1)!, gradient.stops.at(-2)!];
    const stops = [...gradient.stops.slice(0, -1), { color: before.color, at: Math.round((before.at + last.at) / 2) }, last];
    store({ ...gradient, stops });
  };
  return (
    <>
      <div className="gradient-bar" style={{ "--gradient": formatGradient({ ...gradient, angle: 90 }) } as React.CSSProperties} aria-hidden="true" />
      <Field label="Angle" value={String(gradient.angle)} step={1} parse={(text) => (/^-?[\d.]+(deg|°)?$/.test(text) ? String(((Number.parseFloat(text) % 360) + 360) % 360) : null)}
        onCommit={(text) => store({ ...gradient, angle: Number(text) })} onScrub={(text) => show(text === null ? null : { ...gradient, angle: Number(text) })} />
      <ul className="stops">
        {gradient.stops.map((stop, i) => (
          <li key={i} className="stop">
            <ShortColor label={`Stop ${i + 1}`} value={stop.color} onPreview={(color) => show(color === null ? null : withStop(i, { color }))} onCommit={(color) => store(withStop(i, { color }))} />
            <Field label={`Stop ${i + 1} place in percent`} short="%" value={String(stop.at)} step={1} parse={percent} onCommit={(text) => store(withStop(i, { at: Number(text) }))} onScrub={(text) => show(text === null ? null : withStop(i, { at: Number(text) }))} />
            <IconButton icon="close" label={`Remove stop ${i + 1}`} className="is-small" disabled={gradient.stops.length < 3} onClick={() => store({ ...gradient, stops: gradient.stops.filter((_stop, at) => at !== i) })} />
          </li>
        ))}
      </ul>
      <button type="button" className="button" onClick={addStop}>Add stop</button>
      <Presets bench={bench} />
    </>
  );
}

function Presets({ bench }: { bench: Bench }) {
  return (
    <div className="swatches" role="group" aria-label="Gradient presets">
      {PRESETS.map(([name, gradient]) => <button key={name} type="button" className="swatch-button" style={{ "--swatch-fill": formatGradient(gradient) } as React.CSSProperties} title={name} aria-label={name} onClick={() => bench.set({ "background-image": formatGradient(gradient) }, "Gradient")} />)}
    </div>
  );
}

export function FillSection({ bench }: { bench: Bench }) {
  const { read, set, put, preview, scrub, doc } = bench;
  const image = read("background-image");
  const gradient = image === MIXED ? null : parseGradient(image);
  const mode = image === MIXED ? MIXED : gradient ? "gradient" : image && image !== "none" ? "custom" : "solid";
  const colors = useMemo(() => documentColors(doc), [doc]);
  const choose = (value: string) => {
    if (value === mode) return;
    if (value === "solid") return set({ "background-image": null }, "Fill");
    const color = parseColor(read("background-color"));
    const from = color && color.alpha > 0 ? formatColor(color) : "#e9ebee";
    set({ "background-image": formatGradient({ angle: 180, stops: [{ color: from, at: 0 }, { color: from === "#ffffff" ? "#e9ebee" : "#ffffff", at: 100 }] }) }, "Gradient");
  };
  const opacity = read("opacity");
  const percent = opacity === MIXED ? MIXED : opacity ? String(Math.round(Number(opacity) * 100)) : "";
  const setOpacity = (value: string) => set({ opacity: value === "" || value === "100" ? null : String(Number(value) / 100) }, "Opacity");
  return (
    <Section title="Fill">
      <Segments label="Type" value={mode} options={[{ value: "solid", label: "Solid" }, { value: "gradient", label: "Gradient" }]} onChange={choose} />
      {mode === "custom" && <p className="custom-value"><code>{image}</code>This fill was written by hand. Pick a type to replace it.</p>}
      {gradient ? <GradientEditor bench={bench} gradient={gradient} /> : (
        <>
          <ColorField label="Fill" value={read("background-color")} onPreview={scrub("background-color")} onCommit={put("background-color", "Fill")} />
          {colors.length > 0 && (
            <div className="swatches" role="group" aria-label="Colors in this document">
              {colors.map((color) => <button key={color} type="button" className="swatch-button" style={{ "--swatch-fill": `linear-gradient(${color}, ${color})` } as React.CSSProperties} title={color} aria-label={color} aria-pressed={formatColor(parseColor(read("background-color")) ?? { hex: "", alpha: 1 }) === color} onClick={() => set({ "background-color": color }, "Fill")} />)}
            </div>
          )}
        </>
      )}
      <div className="slider-row">
        <Field label="Opacity" value={percent} placeholder="100" step={1} parse={(text) => (text === "" ? "" : Number.isFinite(Number.parseFloat(text)) ? String(Math.min(100, Math.max(0, Number.parseFloat(text)))) : null)} onCommit={setOpacity}
          onScrub={(text) => preview(text === null ? null : { opacity: String(Number(text || 100) / 100) })} />
        <Slider label="Opacity slider" value={percent === "" || percent === MIXED ? 100 : Number(percent)} onPreview={(value) => preview({ opacity: String(value / 100) })} onCommit={(value) => setOpacity(String(value))} />
      </div>
    </Section>
  );
}
