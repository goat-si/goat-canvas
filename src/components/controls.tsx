import { type ButtonHTMLAttributes, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { type Color, formatColor, parseColor } from "../core/color.ts";
import { Icon, type IconName } from "./icons.tsx";

export function IconButton({ icon, label, keys, className = "", ...rest }: { icon: IconName; label: string; keys?: string } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" className={`icon-button ${className}`} aria-label={label} title={keys ? `${label} (${keys})` : label} {...rest}>
      <Icon name={icon} />
    </button>
  );
}

export const MIXED = "Mixed";

interface FieldProps {
  readonly label: string;
  /** Shown inside the field. The full label stays for screen readers. */
  readonly short?: string;
  readonly value: string;
  readonly placeholder?: string;
  /** Shown when the selected layers differ. */
  readonly mixed?: string;
  readonly disabled?: boolean;
  /** Turns the typed text into a value, or null if it makes no sense. An empty text means "not set". */
  readonly parse?: (text: string) => string | null;
  readonly step?: number;
  readonly onCommit: (value: string) => void;
}

/** Keeps what is being typed until Enter or blur. A value that makes no sense stays in the field and is marked. */
export function Field({ label, short, value, placeholder, mixed = MIXED, disabled, parse = (text) => text, step, onCommit }: FieldProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const id = useId();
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
  return (
    <div className={`field${invalid ? " is-invalid" : ""}`}>
      <label htmlFor={id} className={short === undefined ? "field-label" : "field-short"} title={label}>
        <span aria-hidden={short === undefined ? undefined : true}>{short ?? label}</span>
        {short !== undefined && <span className="sr-only">{label}</span>}
      </label>
      <input
        id={id} type="text" value={shown} disabled={disabled} spellCheck={false} autoComplete="off" aria-invalid={invalid || undefined}
        placeholder={value === MIXED || placeholder === MIXED ? mixed : placeholder}
        onChange={(event) => {
          setDraft(event.target.value);
          setInvalid(false);
        }}
        onBlur={() => {
          if (draft !== null && !commit(draft)) {
            setDraft(null);
            setInvalid(false);
          }
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter") {
            if (draft !== null) commit(draft);
            event.currentTarget.select();
          } else if (event.key === "Escape") {
            setDraft(null);
            setInvalid(false);
            event.stopPropagation();
          } else if (step && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
            const match = /^(-?[\d.]+)(.*)$/.exec(shown || placeholder || "0");
            if (!match) return;
            event.preventDefault();
            const amount = step * (event.shiftKey ? 10 : 1) * (event.key === "ArrowUp" ? 1 : -1);
            commit(`${Math.round((Number(match[1]) + amount) * 1000) / 1000}${match[2]}`);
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

export function Select({ label, value, options, onChange }: { label: string; value: string; options: readonly Option[]; onChange: (value: string) => void }) {
  const id = useId();
  const known = options.some((option) => option.value === value);
  return (
    <div className="field">
      <label htmlFor={id} className="field-label">{label}</label>
      <select id={id} value={value} onChange={(event) => onChange(event.target.value)}>
        {!known && <option value={value}>{value || "Not set"}</option>}
        {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </div>
  );
}

export function Segments({ label, value, options, onChange }: { label: string; value: string; options: readonly (Option & { icon?: ReactNode })[]; onChange: (value: string) => void }) {
  return (
    <div className="segments-row">
      <span className="field-label" aria-hidden="true">{label}</span>
      <div className="segments" role="group" aria-label={label}>
        {options.map((option) => (
          <button key={option.value} type="button" aria-pressed={option.value === value} title={option.label} onClick={() => onChange(option.value)}>
            {option.icon ?? option.label}
            {option.icon ? <span className="sr-only">{option.label}</span> : null}
          </button>
        ))}
      </div>
    </div>
  );
}

const percent = (alpha: number) => String(Math.round(alpha * 100));

/** Swatch, hex and opacity. The swatch previews while the picker is open and commits once when it closes. */
export function ColorField({ label, value, fallback, onPreview, onCommit }: {
  label: string; value: string; fallback?: string; onPreview: (value: string) => void; onCommit: (value: string) => void;
}) {
  const color: Color | null = parseColor(value === MIXED ? undefined : value || fallback);
  const picker = useRef<HTMLInputElement>(null);
  const latest = useRef({ alpha: 1, onCommit });
  latest.current = { alpha: color && color.alpha > 0 ? color.alpha : 1, onCommit };
  useEffect(() => {
    const input = picker.current!;
    const commit = () => latest.current.onCommit(formatColor({ hex: input.value, alpha: latest.current.alpha }));
    input.addEventListener("change", commit);
    return () => input.removeEventListener("change", commit);
  }, []);
  return (
    <div className="color-field" role="group" aria-label={label}>
      <span className="swatch" style={{ "--swatch": color ? formatColor(color) : "transparent" } as React.CSSProperties}>
        <input ref={picker} type="color" aria-label={`${label} picker`} value={color?.hex ?? "#000000"} onChange={(event) => onPreview(formatColor({ hex: event.target.value, alpha: latest.current.alpha }))} />
      </span>
      <Field
        label={`${label} value`} short="" value={value === MIXED ? MIXED : value ? (color ? color.hex : value) : ""} placeholder={fallback === undefined ? "None" : "Inherited"}
        parse={(text) => {
          if (text === "") return "";
          const typed = parseColor(/^[0-9a-f]{3,8}$/i.test(text) ? `#${text}` : text);
          if (typed) return formatColor(typed.alpha < 1 ? typed : { hex: typed.hex, alpha: latest.current.alpha });
          return CSS.supports("color", text) ? text : null;
        }}
        onCommit={onCommit}
      />
      <Field
        label={`${label} opacity in percent`} short="%" value={value && color ? percent(color.alpha) : ""} disabled={!value || !color} step={1}
        parse={(text) => {
          const amount = Number.parseFloat(text);
          return Number.isFinite(amount) ? percent(Math.min(1, Math.max(0, amount / 100))) : null;
        }}
        onCommit={(text) => color && onCommit(formatColor({ hex: color.hex, alpha: Number(text) / 100 }))}
      />
    </div>
  );
}

export function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="section">
      <header>
        <h2>{title}</h2>
        {action}
      </header>
      {children}
    </section>
  );
}

/** A name that turns into a field on double click or F2. */
export function NameField({ value, label, onCommit, onDone }: { value: string; label: string; onCommit: (name: string) => void; onDone: () => void }) {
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
      ref={input} className="name-input" defaultValue={value} aria-label={label} spellCheck={false} onBlur={() => finish(true)}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter") finish(true);
        if (event.key === "Escape") finish(false);
      }}
    />
  );
}
