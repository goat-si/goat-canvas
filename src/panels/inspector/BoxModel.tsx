import { useState } from "react";
import { useT } from "../../app/locale.ts";
import { Field, IconButton, Section } from "../../components/controls.tsx";
import { type Bench, length, shorten } from "../useBench.ts";

const SIDES = ["top", "right", "bottom", "left"] as const;

/** Margin around padding around the size, as the browser lays them out. Each number can be typed or dragged. */
export function BoxModel({ bench }: { bench: Bench }) {
  const { doc, nodes, read, now, set, preview, view } = bench;
  const t = useT();
  const [linked, setLinked] = useState(false);
  // An artboard lies on the canvas, where nothing is next to it that a margin could push away.
  const margins = nodes.every((node) => !doc.frames[node.id]);
  const all = (box: string, side: string, value: string | null) => Object.fromEntries((linked ? SIDES : [side]).map((name) => [`${box}-${name}`, value]));
  const ring = (box: "margin" | "padding") => SIDES.map((side) => {
    const property = `${box}-${side}`;
    const label = box === "margin" ? "Margin" : "Padding";
    return (
      <span key={side} className={`box-side is-${side}`}>
        <Field label={`${label} ${side}`} short="" mixed="–" value={shorten(read(property))} placeholder={now(property)} step={1} dragNumber
          parse={length(property)} onCommit={(value) => set(all(box, side, value || null), label)} onScrub={(value) => preview(value === null ? null : all(box, side, value || null))} />
      </span>
    );
  });
  const rect = nodes.length === 1 ? view.overlay.rectOf(nodes[0]!.id) : null;
  const zoom = view.camera.camera.z;
  const core = <div className="box-core">{rect ? `${Math.round(rect.width / zoom)} × ${Math.round(rect.height / zoom)}` : `${nodes.length} ${t("layers")}`}</div>;
  const padding = <div className="box-ring is-padding"><span className="box-name">{t("Padding")}</span>{ring("padding")}{core}</div>;
  return (
    <Section title="Spacing" action={<IconButton icon="link" label={t("Change all four sides together")} aria-pressed={linked} className="is-small" onClick={() => setLinked(!linked)} />}>
      {margins ? <div className="box-ring is-margin"><span className="box-name">{t("Margin")}</span>{ring("margin")}{padding}</div> : padding}
    </Section>
  );
}
