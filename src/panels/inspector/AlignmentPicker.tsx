import { Select } from "../../components/controls.tsx";
import { useT } from "../../app/locale.ts";
import type { LayerNode } from "../../core/types.ts";
import { isImeKey } from "../../interaction/ime.ts";
import type { Bench } from "../useBench.ts";
import { LengthField } from "./LengthField.tsx";
import "../../styles/alignment.css";

const positions = ["Top left", "Top center", "Top right", "Middle left", "Center", "Middle right", "Bottom left", "Bottom center", "Bottom right"];
const edges = [{ value: "flex-start", label: "Start" }, { value: "center", label: "Center" }, { value: "flex-end", label: "End" }];

function axes(node: LayerNode, bench: Bench) {
  const el = bench.view.stage.styledElementOf(node.id);
  const style = el && getComputedStyle(el);
  const flow = style?.flexDirection ?? node.styles["flex-direction"] ?? "row";
  const column = flow.startsWith("column");
  const reverse = flow.endsWith("reverse");
  const wrapReverse = (style?.flexWrap ?? node.styles["flex-wrap"]) === "wrap-reverse";
  const rtl = (style?.direction ?? node.styles.direction) === "rtl";
  return { column, flipX: (column ? wrapReverse : reverse) !== rtl, flipY: column ? reverse : wrapReverse };
}

function alignment(index: number, { column, flipX, flipY }: ReturnType<typeof axes>) {
  const x = index % 3;
  const y = Math.floor(index / 3);
  const horizontal = edges[flipX ? 2 - x : x]!.value;
  const vertical = edges[flipY ? 2 - y : y]!.value;
  return { "justify-content": column ? vertical : horizontal, "align-items": column ? horizontal : vertical };
}

export function AlignmentPicker({ bench }: { bench: Bench }) {
  const { nodes, read, put } = bench;
  const t = useT();
  const directions = new Map(nodes.map((node) => [node, axes(node, bench)]));
  const values = (index: number, node: LayerNode) => alignment(index, directions.get(node)!);
  const checked = positions.findIndex((_, index) => nodes.every((node) => {
    const target = values(index, node);
    return (node.styles["justify-content"] ?? "flex-start") === target["justify-content"]
      && node.styles["align-items"] === target["align-items"];
  }));
  const select = (index: number) => bench.setEach((node) => values(index, node), "Align contents");
  return (
    <div className="auto-layout">
      <div className="alignment-picker" role="radiogroup" aria-label={t("Alignment")}>
        {positions.map((name, i) => (
          <button key={name} type="button" role="radio" aria-label={t(name)} title={t(name)} aria-checked={checked === i}
            tabIndex={i === Math.max(0, checked) ? 0 : -1} onClick={() => select(i)}
            onKeyDown={(event) => {
              if (isImeKey(event.nativeEvent) || event.altKey || event.metaKey || event.ctrlKey) return;
              const next: Record<string, number> = {
                ArrowLeft: i % 3 === 0 ? i + 2 : i - 1, ArrowRight: i % 3 === 2 ? i - 2 : i + 1,
                ArrowUp: (i + 6) % 9, ArrowDown: (i + 3) % 9, Home: 0, End: 8,
              };
              const target = next[event.key];
              if (target === undefined) return;
              event.preventDefault();
              const radio = event.currentTarget.parentElement!.children[target] as HTMLButtonElement;
              radio.focus();
              select(target);
            }} />
        ))}
      </div>
      <div className="alignment-fields">
        <Select label="Align" value={read("align-items") || "stretch"} options={[...edges, { value: "stretch", label: "Fill" }]} onChange={put("align-items", "Align")} />
        <Select label="Justify" value={read("justify-content") || "flex-start"} options={[...edges, { value: "space-between", label: "Space" }]} onChange={put("justify-content", "Justify")} />
        <LengthField bench={bench} property="gap" label="Gap" />
      </div>
    </div>
  );
}
