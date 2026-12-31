import { Section, Select } from "../../components/controls.tsx";
import { Icon } from "../../components/icons.tsx";
import { rootIdOf } from "../../core/tree.ts";
import type { Transition } from "../../core/types.ts";
import type { Bench } from "../useBench.ts";

const TRANSITIONS: readonly { readonly value: Transition; readonly label: string }[] = [
  { value: "instant", label: "Instant" },
  { value: "fade", label: "Fade" },
  { value: "slide", label: "Slide" },
];

export function PrototypeSection({ bench }: { bench: Bench }) {
  const node = bench.first;
  const own = rootIdOf(bench.doc, node.id);
  const missing = node.linkToArtboardId && !bench.doc.frames[node.linkToArtboardId];
  const destinations = [
    { value: "", label: "No destination" },
    ...(missing ? [{ value: node.linkToArtboardId!, label: "Missing destination" }] : []),
    ...bench.doc.pages.flatMap((page) => page.frameIds
      .filter((id) => id !== own || id === node.linkToArtboardId)
      .map((id) => ({ value: id, label: `${page.name} / ${bench.doc.nodes[id]!.name}` }))),
  ];
  const transition = node.transition ?? "instant";
  const setLink = (target: string) => {
    bench.editor.edit([{ op: "set_link", nodeId: node.id, linkToArtboardId: target || null, ...(target ? { transition } : {}) }], target ? "Set prototype link" : "Remove prototype link");
  };
  return (
    <Section title="Prototype" action={<Icon name="link" />}>
      <Select label="Link to" value={node.linkToArtboardId ?? ""} options={destinations} onChange={setLink} />
      {node.linkToArtboardId && !missing && <Select label="Transition" value={transition} options={TRANSITIONS} onChange={(value) => {
        if (node.linkToArtboardId) bench.editor.edit([{ op: "set_link", nodeId: node.id, linkToArtboardId: node.linkToArtboardId, transition: value as Transition }], "Set prototype transition");
      }} />}
    </Section>
  );
}
