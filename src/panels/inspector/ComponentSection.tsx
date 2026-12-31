import { useState } from "react";
import { useT } from "../../app/locale.ts";
import { createInstance, detachInstance, instanceDestinations, showComponent } from "../../components/componentActions.ts";
import { Section, Select } from "../../components/controls.tsx";
import { Icon } from "../../components/icons.tsx";
import { drawingRoot, isLocked, subtreeIds } from "../../core/tree.ts";
import type { LayerNode } from "../../core/types.ts";
import type { Bench } from "../useBench.ts";
import { TextContent } from "./TypeSection.tsx";

export function MasterSection({ bench: { doc, view, first } }: { bench: Bench }) {
  const t = useT();
  const [choice, choose] = useState<string>();
  const options = instanceDestinations(doc, first);
  const destination = options.find(({ value }) => value === choice) ?? options[0];
  const count = Object.values(doc.nodes).filter((node) => node.instanceOf === first.id).length;
  return (
    <Section title="Component" action={<span className="count">{count} {count === 1 ? t("instance") : t("instances")}</span>}>
      {destination ? (
        <>
          <Select label="Place in" options={options} value={destination.value} onChange={choose} />
          <button className="button" type="button" onClick={() => createInstance(view, first.id, destination.value)}>
            <Icon name="instance" />{t("Create instance")}
          </button>
        </>
      ) : <p>{t("Add an unlocked artboard to place an instance.")}</p>}
    </Section>
  );
}

export function InstanceSection({ bench, root }: { bench: Bench; root: LayerNode }) {
  const t = useT();
  const { doc, editor, first, view, locked } = bench;
  const master = doc.nodes[root.instanceOf!];
  const ids = subtreeIds(doc.nodes, root.id);
  const changed = ids.filter((id) => doc.nodes[id]!.overrides?.length).length;
  const choices = ids.filter((id) => drawingRoot(doc, id) === id).map((id) => ({ value: id, label: doc.nodes[id]!.name }));
  return (
    <Section title="Instance" action={<span className="count">{changed ? `${changed} ${changed === 1 ? t("layer") : t("layers")} ${t("changed")}` : t("Linked")}</span>}>
      <div className="component-origin">
        <Icon name="component" /><strong title={master?.name}>{master?.component ? master.name : t("Master unavailable")}</strong>
      </div>
      {master?.component && <button className="button" type="button" onClick={() => showComponent(view, master.id)}>{t("Go to master component")}</button>}
      <button className="button is-quiet" type="button" disabled={isLocked(doc, root.id)} onClick={() => detachInstance(view, root.id)}>{t("Detach instance")}</button>
      <h2>{t("Overrides")}</h2>
      {choices.length > 1 && <Select label="Layer" value={first.id} options={choices} onChange={(id) => showComponent(view, id)} />}
      <fieldset disabled={locked}>
        {first.text !== undefined && first.children.length === 0 && <TextContent bench={bench} />}
        <div className="override-status">
          <label><input type="checkbox" checked={!first.hidden} onChange={() => editor.edit([{ op: "toggle", nodeId: first.id, hidden: !first.hidden }], "Instance visibility")} />{t("Visible")}</label>
          {first.overrides?.length ? <span>{t("Overridden")}</span> : null}
        </div>
      </fieldset>
    </Section>
  );
}
