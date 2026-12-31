import { Field } from "../../components/controls.tsx";
import { type Bench, length, shorten } from "../useBench.ts";

/** One length of the selected layers. Its label can be dragged. */
export function LengthField({ bench, property, label, short, brief, step = 1, action = label, dragNumber, mixed }: {
  bench: Bench; property: string; label: string; short?: string; brief?: string; step?: number; action?: string; dragNumber?: boolean; mixed?: string;
}) {
  return (
    <Field label={label} {...(short === undefined ? {} : { short })} {...(brief === undefined ? {} : { brief })} value={shorten(bench.read(property))} placeholder={bench.now(property)} step={step} {...(mixed ? { mixed } : {})} {...(dragNumber ? { dragNumber } : {})}
      parse={length(property)} onCommit={bench.put(property, action)} onScrub={bench.scrub(property)} />
  );
}
