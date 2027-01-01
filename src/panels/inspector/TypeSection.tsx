import { useT } from "../../app/locale.ts";
import { useLayoutEffect, useRef, useState } from "react";
import { ColorField, Field, Section, Segments, Select } from "../../components/controls.tsx";
import { Icon } from "../../components/icons.tsx";
import { MONO, SANS } from "../../core/baseline.ts";
import { isImeKey } from "../../interaction/ime.ts";
import { type Bench, shorten } from "../useBench.ts";
import { LengthField } from "./LengthField.tsx";

const FONTS = [
  { value: "", label: "Inherited" }, { value: SANS, label: "Sans" }, { value: 'ui-serif, Georgia, "Apple SD Gothic Neo", serif', label: "Serif" }, { value: MONO, label: "Mono" },
  { value: 'ui-rounded, "SF Pro Rounded", "Hiragino Maru Gothic ProN", Nunito, sans-serif', label: "Rounded" },
  { value: '"Avenir Next", Avenir, Montserrat, "Century Gothic", sans-serif', label: "Geometric" },
  { value: '"Helvetica Neue", Helvetica, Arial, sans-serif', label: "Grotesque" },
  { value: '"Iowan Old Style", "Palatino Linotype", Palatino, serif', label: "Old style" },
];
const WEIGHTS = [
  { value: "", label: "Inherited" }, { value: "300", label: "Light 300" }, { value: "400", label: "Regular 400" }, { value: "500", label: "Medium 500" },
  { value: "600", label: "Semibold 600" }, { value: "700", label: "Bold 700" }, { value: "800", label: "Heavy 800" },
];
const ALIGN = [
  { value: "left", label: "Left", icon: <Icon name="textLeft" /> }, { value: "center", label: "Center", icon: <Icon name="textCenter" /> },
  { value: "right", label: "Right", icon: <Icon name="textRight" /> }, { value: "justify", label: "Justify", icon: <Icon name="textJustify" /> },
];

export function TextContent({ bench: { editor, first } }: { bench: Bench }) {
  const t = useT();
  const [draft, setDraft] = useState<string | null>(null);
  const editing = useRef<{ start: Bench["doc"]; text: string } | null>(null);
  const id = first.id;
  const finish = () => {
    const pending = editing.current;
    editing.current = null;
    if (pending) editor.stopTyping();
    return pending;
  };
  useLayoutEffect(() => () => {
    const pending = finish();
    if (pending) editor.commitText(pending.start, id, pending.text);
  }, [editor, id]);
  return (
    <label className="text-content"><span className="sr-only">{t("Text content")}</span>
      <textarea value={draft ?? first.text} rows={2} spellCheck={false}
        onFocus={() => {
          editing.current = { start: editor.state.doc, text: first.text! };
          editor.startTyping({ id, before: first.text!, now: () => editing.current?.text ?? first.text! });
          setDraft(first.text!);
        }}
        onChange={(event) => {
          const text = event.currentTarget.value;
          editing.current = { start: editing.current?.start ?? editor.state.doc, text };
          setDraft(text);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || isImeKey(event.nativeEvent)) return;
          event.stopPropagation();
          finish();
          event.currentTarget.blur();
        }}
        onBlur={() => {
          const pending = finish();
          setDraft(null);
          if (pending) editor.commitText(pending.start, id, pending.text);
        }} />
    </label>
  );
}

export function TypeSection({ bench, showContent = true }: { bench: Bench; showContent?: boolean }) {
  const { nodes, first, read, now, put, scrub } = bench;
  const isText = nodes.length === 1 && first.text !== undefined && first.children.length === 0;
  const lineHeight = now("line-height", (style) => (style.lineHeight === "normal" ? "Auto" : String(Math.round((Number.parseFloat(style.lineHeight) / Number.parseFloat(style.fontSize)) * 100) / 100)));
  return (
    <Section title="Text">
      {showContent && isText && <TextContent bench={bench} />}
      <ColorField label="Text color" value={read("color")} fallback={now("color")} onPreview={scrub("color")} onCommit={put("color", "Text color")} />
      <Select label="Font" value={read("font-family")} options={FONTS} other={(value) => value.split(",")[0]!.replace(/["']/g, "")} onChange={put("font-family", "Font")} />
      <Select label="Weight" value={read("font-weight")} options={WEIGHTS} onChange={put("font-weight", "Weight")} />
      <div className="grid-2">
        <LengthField bench={bench} property="font-size" label="Font size" short="Size" />
        <Field label="Line height" short="Line" value={shorten(read("line-height"))} placeholder={lineHeight} step={0.05} parse={(text) => (text === "" || CSS.supports("line-height", text) ? text : null)} onCommit={put("line-height", "Line height")} onScrub={scrub("line-height")} />
      </div>
      <LengthField bench={bench} property="letter-spacing" label="Letter spacing" brief="Spacing" step={/em$/.test(read("letter-spacing")) ? 0.005 : 0.1} />
      <Segments label="Align" value={read("text-align") || now("text-align").replace("start", "left")} options={ALIGN} onChange={put("text-align", "Text align")} />
    </Section>
  );
}
