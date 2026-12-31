import { ARTBOARDS } from "../components/blocks.ts";
import { Section } from "../components/controls.tsx";
import { Icon } from "../components/icons.tsx";
import { addArtboard } from "../components/insert.ts";
import { ancestorsOf } from "../core/tree.ts";
import { useApp } from "../state/useEditor.ts";
import { BoxModel } from "./inspector/BoxModel.tsx";
import { ExportSection } from "./inspector/ExportSection.tsx";
import { FillSection } from "./inspector/FillSection.tsx";
import { LayoutSection } from "./inspector/LayoutSection.tsx";
import { ShadowSection } from "./inspector/ShadowSection.tsx";
import { StrokeSection } from "./inspector/StrokeSection.tsx";
import { TypeSection } from "./inspector/TypeSection.tsx";
import { type Bench, useBench } from "./useBench.ts";

const TYPES: Readonly<Record<string, string>> = { p: "Text", span: "Text", a: "Link", img: "Image", svg: "Drawing", button: "Button", input: "Input", textarea: "Input", ul: "List", ol: "List", li: "List item", label: "Label", hr: "Divider" };
const typeOf = (tag: string) => TYPES[tag] ?? (/^h[1-6]$/.test(tag) ? "Heading" : "Box");

function NewArtboards() {
  const { editor, view } = useApp();
  return (
    <Section title="New artboard">
      <button className="button" type="button" aria-haspopup="dialog" onClick={() => editor.set({ modal: "templates" })}>
        <Icon name="block" /> Starter templates
      </button>
      <div className="preset-list">
        {ARTBOARDS.map((size) => (
          <button key={`${size.width}x${size.height}`} type="button" onClick={() => addArtboard(editor, view, size)}><span>{size.name}</span><span>{size.width} × {size.height}</span></button>
        ))}
      </div>
    </Section>
  );
}

function Head({ bench: { editor, doc, nodes, first, frame, locked } }: { bench: Bench }) {
  const own = nodes.filter((node) => node.locked);
  const holder = nodes.flatMap((node) => ancestorsOf(doc, node.id)).find((node) => node.locked);
  return (
    <header className="inspector-head">
      <div><h2 title={first.name}>{nodes.length === 1 ? first.name : `${nodes.length} layers`}</h2>{nodes.length === 1 && <p title={`<${first.tag}>`}>{frame ? "Artboard" : typeOf(first.tag)}</p>}</div>
      {locked && (
        <p className="locked-note"><span>{own.length > 0 ? "Locked" : `Inside a locked layer, "${holder?.name ?? ""}"`}</span>
          {own.length > 0 && <button type="button" className="button" onClick={() => editor.edit(own.map((node) => ({ op: "toggle", nodeId: node.id, locked: false }) as const), "Unlock")}>Unlock</button>}
        </p>
      )}
    </header>
  );
}

export function Inspector() {
  const bench = useBench();
  if (!bench) return <><p className="empty">Select a layer to change how it looks.</p><NewArtboards /></>;
  const { nodes, first, drawing, locked } = bench;
  return (
    <div className="inspector" key={nodes.map((node) => node.id).join()}>
      <Head bench={bench} />
      <fieldset disabled={locked}>
        <LayoutSection bench={bench} />
        {!drawing && <BoxModel bench={bench} />}
        <FillSection bench={bench} />
        {!drawing && <StrokeSection bench={bench} />}
        {!drawing && <ShadowSection bench={bench} />}
        {!drawing && <TypeSection bench={bench} />}
      </fieldset>
      {nodes.length === 1 && <ExportSection id={first.id} />}
    </div>
  );
}
