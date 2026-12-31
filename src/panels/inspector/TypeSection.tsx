import { ColorField, Field, Section, Segments, Select } from "../../components/controls.tsx";
import { Icon } from "../../components/icons.tsx";
import { MONO, SANS } from "../../core/baseline.ts";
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

export function TypeSection({ bench }: { bench: Bench }) {
  const { editor, nodes, first, read, now, put, preview, scrub } = bench;
  const isText = nodes.length === 1 && first.text !== undefined && first.children.length === 0;
  const lineHeight = now("line-height", (style) => (style.lineHeight === "normal" ? "Auto" : String(Math.round((Number.parseFloat(style.lineHeight) / Number.parseFloat(style.fontSize)) * 100) / 100)));
  return (
    <Section title="Text">
      {isText && <label className="text-content"><span className="sr-only">Text content</span><textarea key={first.text} defaultValue={first.text} rows={2} spellCheck={false} onBlur={(event) => event.currentTarget.value !== first.text && editor.edit([{ op: "update_text", nodeId: first.id, text: event.currentTarget.value }], "Edit text")} /></label>}
      <ColorField label="Text color" value={read("color")} fallback={now("color")} onPreview={(value) => preview({ color: value })} onCommit={put("color", "Text color")} />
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
