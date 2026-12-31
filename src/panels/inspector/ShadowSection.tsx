import { Field, IconButton, MIXED, Section, Select, ShortColor } from "../../components/controls.tsx";
import { formatShadows, parseShadows, type Shadow } from "../paint.ts";
import type { Bench } from "../useBench.ts";

const PRESETS = [
  { value: "", label: "None" }, { value: "0 1px 2px rgba(0, 0, 0, 0.08)", label: "Small" },
  { value: "0 4px 12px rgba(0, 0, 0, 0.1)", label: "Medium" }, { value: "0 16px 40px rgba(0, 0, 0, 0.16)", label: "Large" },
];
const FRESH: Shadow = { x: 0, y: 4, blur: 12, spread: 0, color: "rgba(0, 0, 0, 0.12)", inset: false };
const PARTS = [["x", "X", "X"], ["y", "Y", "Y"], ["blur", "Blur", "B"], ["spread", "Spread", "S"]] as const;
const number = (text: string) => (/^-?[\d.]+(px)?$/.test(text) ? String(Number.parseFloat(text)) : null);

/** Shadows lie on top of each other, the first one highest. */
export function ShadowSection({ bench }: { bench: Bench }) {
  const { read, set, preview } = bench;
  const value = read("box-shadow");
  const shadows = value === MIXED ? null : parseShadows(value);
  const store = (next: readonly Shadow[]) => set({ "box-shadow": formatShadows(next) || null }, "Shadow");
  const show = (next: readonly Shadow[] | null) => preview(next && { "box-shadow": formatShadows(next) });
  const changed = (at: number, change: Partial<Shadow>) => (shadows ?? []).map((shadow, i) => (i === at ? { ...shadow, ...change } : shadow));
  return (
    <Section title="Shadow">
      <Select label="Shadow" value={value === "none" ? "" : value} options={PRESETS} other={() => (shadows && shadows.length > 1 ? `${shadows.length} layers` : "Custom")} onChange={(next) => set({ "box-shadow": next || null }, "Shadow")} />
      {shadows === null && value !== MIXED && <p className="custom-value"><code>{value}</code>This one was written by hand. Pick another to replace it.</p>}
      <ul className="stops">
        {(shadows ?? []).map((shadow, i) => (
          <li key={i} className="effect">
            <div className="effect-head">
              <ShortColor label={`Layer ${i + 1} color`} value={shadow.color} onPreview={(color) => show(color === null ? null : changed(i, { color }))} onCommit={(color) => store(changed(i, { color }))} />
              <button type="button" className="button is-toggle" aria-pressed={shadow.inset} onClick={() => store(changed(i, { inset: !shadow.inset }))}>Inside</button>
              <IconButton icon="close" label={`Remove layer ${i + 1}`} className="is-small" onClick={() => store((shadows ?? []).filter((_shadow, at) => at !== i))} />
            </div>
            <div className="grid-4">
              {PARTS.map(([key, label, short]) => (
                <Field key={key} label={`Layer ${i + 1} ${label}`} short={short} value={String(shadow[key])} step={1} parse={(text) => { const next = number(text); return next !== null && key === "blur" && Number(next) < 0 ? null : next; }}
                  onCommit={(text) => store(changed(i, { [key]: Number(text) }))} onScrub={(text) => show(text === null ? null : changed(i, { [key]: Number(text) }))} />
              ))}
            </div>
          </li>
        ))}
      </ul>
      {shadows && <button type="button" className="button" onClick={() => store([...shadows, FRESH])}>{shadows.length === 0 ? "Add a layer" : "Add another layer"}</button>}
    </Section>
  );
}
