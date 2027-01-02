import { isImeKey } from "../interaction/ime.ts";
import { type ButtonHTMLAttributes, createContext, type ReactNode, type Ref, useContext, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { useT } from "../app/locale.ts";
import { closedSections, setSectionOpen } from "../app/preferences.ts";
import { type Color, formatColor, parseColor } from "../core/color.ts";
import { resolveTokenValue } from "../core/tokens.ts";
import { useEditor } from "../state/useEditor.ts";
import { Icon, type IconName } from "./icons.tsx";
import { addToNumber } from "./number.ts";
import { useScrub } from "./useScrub.ts";

export type TipSide = "up" | "down" | "right";

/** `tip` shows the label and its keys as a hint next to the button. It needs a parent that does not clip. */
export function IconButton({ icon, label, keys, tip, className = "", ref, ...rest }: { icon: IconName; label: string; keys?: string; tip?: TipSide; ref?: Ref<HTMLButtonElement> } & ButtonHTMLAttributes<HTMLButtonElement>) {
  const t = useT();
  const translated = t(label);
  return (
    <button ref={ref} type="button" className={`icon-button ${className}`} aria-label={translated} title={tip ? undefined : keys ? `${translated} (${keys})` : translated} {...rest}>
      <Icon name={icon} />
      {tip && <span className={`tip is-${tip}`} aria-hidden="true">{translated}{keys && <kbd>{keys}</kbd>}</span>}
    </button>
  );
}

export const MIXED = "Mixed";

interface FieldProps {
  readonly label: string;
  /** Shown inside the field. The full label stays for screen readers. */
  readonly short?: string;
  /** Shown next to the field instead of a label that is too long for the column. */
  readonly brief?: string;
  readonly value: string;
  readonly placeholder?: string;
  /** Shown when the selected layers differ. */
  readonly mixed?: string;
  readonly disabled?: boolean;
  /** Turns the typed text into a value, or null if it makes no sense. An empty text means "not set". */
  readonly parse?: (text: string) => string | null;
  readonly step?: number;
  readonly onCommit: (value: string) => void;
  /** Shows a value while the label is dragged. null brings the stored one back. */
  readonly onScrub?: (value: string | null) => void;
  /** Without a visible label the number itself is what a person drags. */
  readonly dragNumber?: boolean;
}

/** Keeps what is being typed until Enter or blur. A value that makes no sense stays in the field and is marked. */
export function Field({ label, short, brief, value, placeholder, mixed = MIXED, disabled, parse = (text) => text, step, onCommit, onScrub, dragNumber }: FieldProps) {
  const t = useT();
  const translated = t(label);
  const [draft, setDraft] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const scrubbed = useRef<string | null>(null);
  const shown = draft ?? (value === MIXED ? "" : value);
  const commit = (text: string): boolean => {
    const next = parse(text.trim());
    if (next === null) {
      setInvalid(true);
      return false;
    }
    setInvalid(false);
    setDraft(null);
    if (next !== value) onCommit(next);
    return true;
  };
  const scrub = useScrub(step && onScrub && !disabled && value !== MIXED && placeholder !== MIXED ? {
    step,
    read: () => shown || placeholder || "0",
    onText: (text) => {
      const next = parse(text);
      if (next === null) return;
      scrubbed.current = text;
      setDraft(text);
      onScrub(next);
    },
    onEnd: (keep) => {
      const text = scrubbed.current;
      scrubbed.current = null;
      onScrub(null);
      if (!keep || text === null || !commit(text)) setDraft(null);
    },
    onPress: () => {
      input.current?.focus();
      input.current?.select();
    },
  } : null);
  const canScrub = "onPointerDown" in scrub;
  return (
    <div className={`field${invalid ? " is-invalid" : ""}${canScrub ? " can-scrub" : ""}${dragNumber ? " drag-number" : ""}`}>
      <label htmlFor={id} className={short === undefined ? "field-label" : "field-short"} title={canScrub ? t("{label}. Drag to change", { label: translated }) : translated} {...(dragNumber ? {} : scrub)}>
        <span aria-hidden={short === undefined && brief === undefined ? undefined : true}>{short !== undefined ? t(short) : brief ? t(brief) : translated}</span>
        {(short !== undefined || brief !== undefined) && <span className="sr-only">{translated}</span>}
      </label>
      <input
        ref={input} id={id} type="text" value={shown} disabled={disabled} spellCheck={false} autoComplete="off" aria-invalid={invalid || undefined}
        placeholder={value === MIXED || placeholder === MIXED ? t(mixed) : placeholder && t(placeholder)}
        {...(dragNumber ? scrub : {})}
        onChange={(event) => {
          setDraft(event.target.value);
          setInvalid(false);
        }}
        onBlur={(event) => {
          if (draft !== null && !commit(event.currentTarget.value)) {
            setDraft(null);
            setInvalid(false);
          }
        }}
        onKeyDown={(event) => {
          if (isImeKey(event.nativeEvent)) return;
          if (event.key === "Enter") {
            if (draft !== null) commit(event.currentTarget.value);
            event.currentTarget.select();
          } else if (event.key === "Escape") {
            setDraft(null);
            setInvalid(false);
            event.stopPropagation();
          } else if (step && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
            event.preventDefault();
            commit(addToNumber(shown || placeholder || "0", step * (event.shiftKey ? 10 : 1) * (event.key === "ArrowUp" ? 1 : -1)));
          }
        }}
      />
    </div>
  );
}

export interface Option {
  readonly value: string;
  readonly label: string;
}

export function Select({ label, value, options, other = (text) => text, onChange }: { label: string; value: string; options: readonly Option[]; other?: (value: string) => string; onChange: (value: string) => void }) {
  const t = useT();
  const id = useId();
  const known = options.some((option) => option.value === value);
  return (
    <div className="field">
      <label htmlFor={id} className="field-label">{t(label)}</label>
      <select id={id} value={value} onChange={(event) => onChange(event.target.value)}>
        {!known && <option value={value}>{value === MIXED ? t(MIXED) : value ? other(value) : t("Not set")}</option>}
        {options.map((option) => <option key={option.value} value={option.value}>{label === "Layer" || (label === "Place in" && option.label !== "New artboard") ? option.label : t(option.label)}</option>)}
      </select>
    </div>
  );
}

export function Segments({ label, value, options, onChange }: { label: string; value: string; options: readonly (Option & { icon?: ReactNode })[]; onChange: (value: string) => void }) {
  const t = useT();
  return (
    <div className="segments-row">
      <span className="field-label" aria-hidden="true">{t(label)}</span>
      <div className="segments" role="group" aria-label={t(label)}>
        {options.map((option) => (
          <button key={option.value} type="button" aria-pressed={option.value === value} title={t(option.label)} onClick={() => onChange(option.value)}>
            {option.icon ?? t(option.label)}
            {option.icon ? <span className="sr-only">{t(option.label)}</span> : null}
          </button>
        ))}
      </div>
    </div>
  );
}

const percent = (alpha: number) => String(Math.round(alpha * 100));

/** Previews while the thumb moves and commits once when it is let go. */
export function Slider({ label, value, disabled, onPreview, onCommit }: { label: string; value: number; disabled?: boolean; onPreview: (value: number) => void; onCommit: (value: number) => void }) {
  const t = useT();
  const [draft, setDraft] = useState<number | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const latest = useRef(onCommit);
  latest.current = onCommit;
  useEffect(() => {
    const element = input.current!;
    const commit = () => {
      setDraft(null);
      latest.current(Number(element.value));
    };
    element.addEventListener("change", commit);
    return () => element.removeEventListener("change", commit);
  }, []);
  const shown = draft ?? value;
  return (
    <input ref={input} type="range" className="slider" aria-label={t(label)} min={0} max={100} value={shown} disabled={disabled} style={{ "--at": `${shown}%` } as React.CSSProperties} onChange={(event) => {
      setDraft(Number(event.target.value));
      onPreview(Number(event.target.value));
    }} />
  );
}

type PreviewColor = (value: string | null) => void;

/** Opens the system's color picker. It previews while the picker is open and commits once when it closes. */
export function Swatch({ label, color, onPreview, onCommit }: { label: string; color: Color | null; onPreview: PreviewColor; onCommit: (value: string) => void }) {
  const t = useT();
  const picker = useRef<HTMLInputElement>(null);
  /** The picked color. Without it React would set the input back to the stored color before the picker closes. */
  const [draft, setDraft] = useState<string | null>(null);
  const alpha = color && color.alpha > 0 ? color.alpha : 1;
  const latest = useRef({ alpha, draft, onPreview, onCommit });
  latest.current = { alpha, draft, onPreview, onCommit };
  useEffect(() => {
    const input = picker.current!;
    const commit = () => {
      setDraft(null);
      latest.current.onPreview(null);
      latest.current.onCommit(formatColor({ hex: input.value, alpha: latest.current.alpha }));
    };
    input.addEventListener("change", commit);
    return () => {
      input.removeEventListener("change", commit);
      if (latest.current.draft !== null) latest.current.onPreview(null);
    };
  }, []);
  const shown = draft === null ? color : { hex: draft, alpha };
  return (
    <span className="swatch" style={{ "--swatch": shown ? formatColor(shown) : "transparent" } as React.CSSProperties}>
      <input ref={picker} type="color" aria-label={t("{label} picker", { label: t(label) })} value={shown?.hex ?? "#000000"} onChange={(event) => {
        setDraft(event.target.value);
        onPreview(formatColor({ hex: event.target.value, alpha }));
      }} />
    </span>
  );
}

/** Reads a typed color. Six digits without an opacity keep the one the color had. */
export function readColor(text: string, alpha = 1): string | null {
  const typed = parseColor(/^[0-9a-f]{3,8}$/i.test(text) ? `#${text}` : text);
  if (typed) return formatColor(typed.alpha < 1 ? typed : { hex: typed.hex, alpha });
  return CSS.supports("color", text) ? text : null;
}

/** Show the resolved paint in the picker, keeping the reference in the editable field. */
function useSwatchColor(value: string | undefined) {
  const tokens = useEditor((state) => state.doc.tokens);
  return parseColor(value ? resolveTokenValue(value, tokens) ?? undefined : undefined);
}

/** A color of a list, such as a gradient stop: one field that also shows the opacity, as the last two digits. */
export function ShortColor({ label, value, onPreview, onCommit }: { label: string; value: string; onPreview: PreviewColor; onCommit: (value: string) => void }) {
  const t = useT();
  const color = useSwatchColor(value);
  const digits = color && color.alpha < 1 ? Math.round(color.alpha * 255).toString(16).padStart(2, "0") : "";
  return (
    <>
      <Swatch label={label} color={color} onPreview={onPreview} onCommit={onCommit} />
      <Field label={t("{label} value", { label: t(label) })} short="" value={color && !value.includes("$") ? color.hex + digits : value} parse={(text) => (text ? readColor(text) : null)} onCommit={onCommit} />
    </>
  );
}

/** Swatch, hex and opacity. */
export function ColorField({ label, value, fallback, onPreview, onCommit }: {
  label: string; value: string; fallback?: string; onPreview: PreviewColor; onCommit: (value: string) => void;
}) {
  const t = useT();
  const color = useSwatchColor(value === MIXED ? undefined : value || fallback);
  return (
    <div className="color-field" role="group" aria-label={t(label)}>
      <Swatch label={label} color={color} onPreview={onPreview} onCommit={onCommit} />
      <Field
        label={t("{label} value", { label: t(label) })} short="" value={value && color && !value.includes("$") ? color.hex : value} placeholder={fallback === undefined ? "None" : "Inherited"}
        parse={(text) => (text === "" ? "" : readColor(text, color && color.alpha > 0 ? color.alpha : 1))}
        onCommit={onCommit}
      />
      <Field
        label={t("{label} opacity in percent", { label: t(label) })} short="%" value={value && color ? percent(color.alpha) : ""} disabled={!value || !color} step={1}
        parse={(text) => {
          const amount = Number.parseFloat(text);
          return Number.isFinite(amount) ? percent(Math.min(1, Math.max(0, amount / 100))) : null;
        }}
        onCommit={(text) => color && onCommit(formatColor({ hex: color.hex, alpha: Number(text) / 100 }))}
        onScrub={(text) => color && onPreview(text === null ? null : formatColor({ hex: color.hex, alpha: Number(text) / 100 }))}
      />
    </div>
  );
}

/** Turns off what the sections inside hold, but not their headings, so that a locked layer can still be read. */
export const SectionLock = createContext(false);

/** A group of fields under a heading that opens and closes it. What a person closes stays closed for every layer. */
export function Section({ title, action, children }: { title: string; action?: ReactNode; children?: ReactNode }) {
  const t = useT();
  const locked = useContext(SectionLock);
  const open = !useSyncExternalStore(closedSections.subscribe, closedSections.read).split("\n").includes(title);
  return (
    <section className={`section${open ? "" : " is-closed"}`}>
      <header>
        <h2><button type="button" className="section-toggle" aria-expanded={open} onClick={() => setSectionOpen(title, !open)}><Icon name="chevron" />{t(title)}</button></h2>
        {open && action && <fieldset disabled={locked}>{action}</fieldset>}
      </header>
      {open && <fieldset disabled={locked}>{children}</fieldset>}
    </section>
  );
}

/** A name that turns into a field on double click or F2. */
export function NameField({ value, label, onCommit, onDone }: { value: string; label: string; onCommit: (name: string) => void; onDone: () => void }) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => input.current?.select(), []);
  const finish = (commit: boolean) => {
    if (done.current) return;
    done.current = true;
    const next = input.current?.value.trim() ?? "";
    if (commit && next && next !== value) onCommit(next);
    onDone();
  };
  return (
    <input
      ref={input} className="name-input" defaultValue={value} aria-label={t(label)} spellCheck={false}
      // Another window in front takes the focus only for a while. The page still points at this field then.
      onBlur={() => document.activeElement !== input.current && finish(true)}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (isImeKey(event.nativeEvent)) return;
        if (event.key === "Enter") finish(true);
        if (event.key === "Escape") finish(false);
      }}
    />
  );
}
