import { useT } from "../../app/locale.ts";
import { Field, IconButton, MIXED, Section, Select, ShortColor } from "../../components/controls.tsx";
import { parsePx } from "../../core/css.ts";
import type { LayerNode } from "../../core/types.ts";
import { formatShadows, parseBlur, parseShadows, type Shadow } from "../paint.ts";
import type { Bench } from "../useBench.ts";

const PRESETS = [
  { value: "", label: "None" }, { value: "0 1px 2px rgba(0, 0, 0, 0.08)", label: "Small" },
  { value: "0 4px 12px rgba(0, 0, 0, 0.1)", label: "Medium" }, { value: "0 16px 40px rgba(0, 0, 0, 0.16)", label: "Large" },
];
const FRESH: Shadow = { x: 0, y: 4, blur: 12, spread: 0, color: "rgba(0, 0, 0, 0.12)", inset: false };
const PARTS = [["x", "X", "X"], ["y", "Y", "Y"], ["blur", "Blur", "B"], ["spread", "Spread", "S"]] as const;
function number(text: string, nonnegative: boolean): string | null {
  const value = parsePx(text);
  return value === null || !Number.isFinite(value) || (nonnegative && value < 0) ? null : String(value);
}

function BlurField({ bench, property, label }: { bench: Bench; property: string; label: string }) {
  const t = useT();
  const filters = new Map(bench.nodes.map((node) => [node.id, parseBlur(node.styles[property] ?? "")]));
  const first = filters.get(bench.first.id);
  if ([...filters.values()].some((filter) => !filter)) {
    return <label className="field"><span className="field-label">{t(label)}</span><input disabled value={bench.read(property)} readOnly /></label>;
  }
  const value = [...filters.values()].every((filter) => filter!.value === first!.value) ? first!.value : MIXED;
  const change = (text: string) => (node: LayerNode) => ({ [property]: filters.get(node.id)!.write(text) });
  return (
    <Field label={label} value={value} placeholder="0" step={1}
      parse={(text) => text === "" ? "" : number(text, true)}
      onCommit={(text) => bench.setEach(change(text), label)}
      onScrub={(text) => bench.preview(text === null ? null : change(text))} />
  );
}

/** Shadows lie on top of each other, the first one highest. */
function Shadows({ bench }: { bench: Bench }) {
  const t = useT();
  const { read, set, preview } = bench;
  const value = read("box-shadow");
  const shadows = value === MIXED ? null : parseShadows(value);
  const store = (next: readonly Shadow[]) => set({ "box-shadow": formatShadows(next) || null }, "Shadow");
  const show = (next: readonly Shadow[] | null) => preview(next && { "box-shadow": formatShadows(next) });
  const changed = (at: number, change: Partial<Shadow>) => (shadows ?? []).map((shadow, i) => (i === at ? { ...shadow, ...change } : shadow));
  return (
    <Section title="Shadow">
      <Select label="Shadow" value={value === "none" ? "" : value} options={PRESETS} other={() => (shadows && shadows.length > 1 ? t("{count} layers", { count: shadows.length }) : t("Custom"))} onChange={(next) => set({ "box-shadow": next || null }, "Shadow")} />
      {shadows === null && value !== MIXED && <p className="custom-value"><code>{value}</code>{t("This one was written by hand. Pick another to replace it.")}</p>}
      <ul className="stops">
        {(shadows ?? []).map((shadow, i) => (
          <li key={i} className="effect">
            <div className="effect-head">
              <ShortColor label={t("Layer {n} color", { n: i + 1 })} value={shadow.color} onPreview={(color) => show(color === null ? null : changed(i, { color }))} onCommit={(color) => store(changed(i, { color }))} />
              <button type="button" className="button is-toggle" aria-pressed={shadow.inset} onClick={() => store(changed(i, { inset: !shadow.inset }))}>{t("Inside")}</button>
              <IconButton icon="close" label={t("Remove layer {n}", { n: i + 1 })} className="is-small" onClick={() => store((shadows ?? []).filter((_shadow, at) => at !== i))} />
            </div>
            <div className="grid-4">
              {PARTS.map(([key, label, short]) => (
                <Field key={key} label={t("Layer {n} {part}", { n: i + 1, part: t(label) })} short={short} value={String(shadow[key])} step={1} parse={(text) => number(text, key === "blur")}
                  onCommit={(text) => store(changed(i, { [key]: Number(text) }))} onScrub={(text) => show(text === null ? null : changed(i, { [key]: Number(text) }))} />
              ))}
            </div>
          </li>
        ))}
      </ul>
      {shadows && <button type="button" className="button" onClick={() => store([...shadows, FRESH])}>{t(shadows.length === 0 ? "Add a layer" : "Add another layer")}</button>}
    </Section>
  );
}

export function ShadowSection({ bench }: { bench: Bench }) {
  return (
    <>
      <Shadows bench={bench} />
      <Section title="Blur">
        <div className="blur-fields">
          <BlurField bench={bench} property="filter" label="Layer blur" />
          <BlurField bench={bench} property="backdrop-filter" label="Backdrop blur" />
        </div>
      </Section>
    </>
  );
}
