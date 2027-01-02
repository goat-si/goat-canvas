import { useT } from "../app/locale.ts";
import { ARTBOARDS } from "../components/blocks.ts";
import { canCreateComponent, createComponent } from "../components/componentActions.ts";
import { altMod } from "../components/keys.ts";
import { instanceRoot } from "../core/components.ts";
import { MasterSection, InstanceSection } from "./inspector/ComponentSection.tsx";
import { IconButton, Section, SectionLock } from "../components/controls.tsx";
import { Icon } from "../components/icons.tsx";
import { addArtboard } from "../components/insert.ts";
import { ancestorsOf } from "../core/tree.ts";
import { useApp } from "../state/useEditor.ts";
import { BoxModel } from "./inspector/BoxModel.tsx";
import { ExportSection } from "./inspector/ExportSection.tsx";
import { FillSection } from "./inspector/FillSection.tsx";
import { LayoutSection } from "./inspector/LayoutSection.tsx";
import { PrototypeSection } from "./inspector/PrototypeSection.tsx";
import { ShadowSection } from "./inspector/ShadowSection.tsx";
import { StrokeSection } from "./inspector/StrokeSection.tsx";
import { TypeSection } from "./inspector/TypeSection.tsx";
import { TokensSection } from "./inspector/TokensSection.tsx";
import { type Bench, useBench } from "./useBench.ts";

const TYPES: Readonly<Record<string, string>> = { p: "Text", span: "Text", a: "Link", img: "Image", svg: "Drawing", button: "Button", input: "Input", textarea: "Input", ul: "List", ol: "List", li: "List item", label: "Label", hr: "Divider" };
const typeOf = (tag: string) => TYPES[tag] ?? (/^h[1-6]$/.test(tag) ? "Heading" : "Box");

function NewArtboards() {
  const t = useT();
  const { editor, view } = useApp();
  return (
    <Section title="New artboard">
      <button className="button" type="button" aria-haspopup="dialog" onClick={() => editor.set({ modal: "templates" })}>
        <Icon name="block" /> {t("Starter templates")}
      </button>
      <div className="preset-list">
        {ARTBOARDS.map((size) => (
          <button key={`${size.width}x${size.height}`} type="button" onClick={() => addArtboard(editor, view, size)}><span>{t(size.name)}</span><span>{size.width} × {size.height}</span></button>
        ))}
      </div>
    </Section>
  );
}

function Head({ bench: { editor, doc, nodes, first, frame, locked, view } }: { bench: Bench }) {
  const t = useT();
  const own = nodes.filter((node) => node.locked);
  const holder = nodes.flatMap((node) => ancestorsOf(doc, node.id)).find((node) => node.locked);
  return (
    <header className="inspector-head">
      <div><h2 title={first.name}>{nodes.length === 1 ? first.name : t("{count} layers", { count: nodes.length })}</h2>{nodes.length === 1 && <p title={`<${first.tag}>`}>{t(first.component ? "Master component" : first.instanceOf ? "Instance" : frame ? "Artboard" : typeOf(first.tag))}</p>}</div>
      {nodes.length === 1 && canCreateComponent(doc, first.id) && (
        <IconButton icon="component" label="Create component" keys={altMod("K")} onClick={() => createComponent(view, first.id)} />
      )}
      {locked && (
        <p className="locked-note"><span>{own.length > 0 ? t("Locked") : t('Inside a locked layer, "{name}"', { name: holder?.name ?? "" })}</span>
          {own.length > 0 && <button type="button" className="button" onClick={() => editor.edit(own.map((node) => ({ op: "toggle", nodeId: node.id, locked: false }) as const), "Unlock")}>{t("Unlock")}</button>}
        </p>
      )}
    </header>
  );
}

export function Inspector() {
  const t = useT();
  const bench = useBench();
  if (!bench) return <><NewArtboards /><p className="empty">{t("Select a layer to change how it looks.")}</p><TokensSection /></>;
  const { nodes, first, drawing, locked } = bench;
  const instance = nodes.length === 1 && instanceRoot(bench.doc, first.id);
  return (
    <div className="inspector" key={nodes.map((node) => node.id).join()}>
      <Head bench={bench} />
      <TokensSection />
      {nodes.length === 1 && first.component && <MasterSection bench={bench} />}
      {instance && <InstanceSection bench={bench} root={instance} />}
      <SectionLock value={locked}>
        {instance && <FillSection bench={bench} />}
        {nodes.length === 1 && <PrototypeSection bench={bench} />}
        <LayoutSection bench={bench} />
        {!drawing && <BoxModel bench={bench} />}
        {!instance && <FillSection bench={bench} />}
        {!drawing && <StrokeSection bench={bench} />}
        {!drawing && <ShadowSection bench={bench} />}
        {!drawing && <TypeSection bench={bench} showContent={!instance} />}
      </SectionLock>
      {nodes.length === 1 && <ExportSection id={first.id} />}
    </div>
  );
}
