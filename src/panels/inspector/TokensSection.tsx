import { useT } from "../../app/locale.ts";
import { useLayoutEffect, useMemo, useState } from "react";
import { IconButton, Section } from "../../components/controls.tsx";
import { contrastForNode } from "../../core/contrast.ts";
import { createToken, deleteToken, listStudioTokens, renameToken, tokenUsage, updateToken, TOKEN_KINDS, type StudioToken, type TokenKind } from "../../core/tokenStudio.ts";
import { resolveTokenValue, type TokenMap } from "../../core/tokens.ts";
import { isLocked } from "../../core/tree.ts";
import type { StyleInput } from "../../core/types.ts";
import { SHEET } from "../../state/editor.ts";
import { isImeKey } from "../../interaction/ime.ts";
import { useApp, useEditor } from "../../state/useEditor.ts";
import "../../styles/tokens.css";

const BINDINGS: Readonly<Record<TokenKind, readonly [label: string, property: string][]>> = {
  Color: [["Fill", "background-color"], ["Text", "color"], ["Border", "border-color"]],
  Spacing: [["Gap", "gap"], ["Padding", "padding"]],
  Radius: [["Radius", "border-radius"]],
  Font: [["Font", "font-family"]],
};

function checkedValue(kind: TokenKind, draft: string, tokens?: TokenMap): string {
  const text = draft.trim();
  const value = (kind === "Spacing" || kind === "Radius") && /^(?:\d*\.)?\d+$/.test(text) ? text + "px" : text;
  const property = { Color: "color", Spacing: "padding-top", Radius: "border-top-left-radius", Font: "font-family" }[kind];
  const resolved = resolveTokenValue(value, tokens);
  if (!resolved || !CSS.supports(property, resolved)) throw new Error("Enter a valid value for this token type");
  return value;
}

function binding(property: string, ref: string): StyleInput {
  if (property === "background-color") return { "background-image": null, [property]: ref };
  if (property === "gap") return { "row-gap": null, "column-gap": null, gap: ref };
  if (property === "border-radius") return {
    "border-top-left-radius": null, "border-top-right-radius": null, "border-bottom-right-radius": null, "border-bottom-left-radius": null, [property]: ref,
  };
  return { [property]: ref };
}

interface Draft {
  token: StudioToken;
  field: "name" | "value";
  text: string;
}

function Contrast({ id }: { id: string }) {
  const t = useT();
  const { view } = useApp();
  const doc = useEditor((state) => state.doc);
  const style = (key: string) => {
    const element = view.stage.styledElementOf(key);
    return element ? getComputedStyle(element) : undefined;
  };
  const result = contrastForNode(doc, id, style);
  const current = style(id);
  const large = parseFloat(current?.fontSize ?? "") >= (Number(current?.fontWeight) >= 700 ? 56 / 3 : 24);
  const aa = large ? result.largeAA : result.normalAA;
  const aaa = large ? result.largeAAA : result.normalAAA;
  return (
    <div className="token-contrast" role="status">
      <strong>{t("Contrast")}</strong>
      {result.ratio === null ? <span>{t(result.reason!)}</span> : <>
        <span>{result.ratio.toFixed(2)}:1</span>
        <span>AA {t(aa ? "pass" : "fail")}</span>
        <span>AAA {t(aaa ? "pass" : "fail")}</span>
      </>}
    </div>
  );
}

export function TokensSection() {
  const t = useT();
  const { editor, view } = useApp();
  const doc = useEditor((state) => state.doc);
  const selection = useEditor((state) => state.selection);
  const selected = selection.length === 1 ? doc.nodes[selection[0]!] : null;
  const locked = selection.some((id) => isLocked(doc, id));
  const [draft, setDraft] = useState<Draft | null>(null);
  const [adding, setAdding] = useState(() => innerWidth > SHEET && !selection.length && !Object.keys(doc.tokens ?? {}).length);
  const [kind, setKind] = useState<TokenKind>("Color");
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const tokens = useMemo(() => listStudioTokens(doc.tokens, tokenUsage(doc.nodes, doc.tokens)), [doc.nodes, doc.tokens]);
  const fail = (error: unknown) => {
    const message = error instanceof Error ? error.message : "Token change failed";
    const key = message.endsWith("already exists") ? "Token name already exists"
      : message.includes("refers to missing") ? "This token refers to a missing value"
      : message.includes("malformed or cyclic") ? "Token values cannot refer to themselves" : message;
    editor.toast(key, { tone: "error" });
  };

  // A draft is a renderer-only token map. Discard it on blur, Escape, selection or a remote write.
  useLayoutEffect(() => {
    if (draft?.field !== "value") return;
    const { token, text } = draft;
    if (doc.tokens?.[token.storageName] !== token.value) return;
    let preview: TokenMap;
    try {
      preview = updateToken(doc.tokens, token.storageName, { value: checkedValue(token.kind, text, doc.tokens) });
    } catch {
      // Incomplete input is allowed while typing. Commit reports the validation error.
      return;
    }
    const frame = requestAnimationFrame(() => {
      if (editor.state.doc !== doc) return;
      for (const renderer of view.stage.renderers()) renderer.render({ ...doc, tokens: preview });
      view.overlay.invalidate();
    });
    return () => {
      cancelAnimationFrame(frame);
      for (const renderer of view.stage.renderers()) renderer.render(editor.state.doc);
      view.overlay.invalidate();
    };
  }, [doc, draft, editor, view]);

  const commit = () => {
    setDraft(null);
    if (!draft || draft.text.trim() === draft.token[draft.field]) return;
    const { token, field, text } = draft;
    const live = editor.state.doc;
    try {
      if (live.tokens?.[token.storageName] !== token.value) throw new Error("Tokens changed elsewhere");
      if (field === "name") {
        const mutation = renameToken(live.tokens, live.nodes, token.storageName, { name: text, kind: token.kind });
        editor.editTokens(mutation.tokens, "Rename token", mutation.nodes, live.tokens);
      } else {
        const next = updateToken(live.tokens, token.storageName, { value: checkedValue(token.kind, text, live.tokens) });
        editor.editTokens(next, "Update token", undefined, live.tokens);
      }
    } catch (error) { fail(error); }
  };

  const input = (token: StudioToken, field: Draft["field"]) => {
    const active = draft?.token.storageName === token.storageName && draft.field === field;
    return <input className={`token-${field}`} spellCheck={false} aria-label={t(field === "name" ? "{name} name" : "{name} value", { name: token.name })}
      title={field === "name" ? "$" + token.storageName : token.value}
      value={active ? draft.text : token[field]}
      onChange={(event) => setDraft({ token: active ? draft.token : token, field, text: event.target.value })}
      onBlur={commit}
      onKeyDown={(event) => {
        if (isImeKey(event.nativeEvent)) return;
        if (event.key === "Escape") {
          event.stopPropagation();
          setDraft(null);
        } else if (event.key === "Enter") event.currentTarget.blur();
      }} />;
  };

  const add = () => {
    try {
      const next = createToken(doc.tokens, { name, kind, value: checkedValue(kind, value, doc.tokens) });
      if (editor.editTokens(next, "Add token", undefined, doc.tokens)) {
        setName("");
        setValue("");
        setAdding(false);
      }
    } catch (error) { fail(error); }
  };

  const remove = (key: string) => {
    try { editor.editTokens(deleteToken(doc.tokens ?? {}, doc.nodes, key), "Delete token", undefined, doc.tokens); }
    catch (error) { fail(error); }
  };

  return (
    <Section title="Tokens" action={<div className="token-actions"><span>{tokens.length}</span>
      <IconButton icon={adding ? "close" : "plus"} label={adding ? "Cancel new token" : "New token"} className="is-small"
        aria-expanded={adding} onClick={() => setAdding(!adding)} /></div>}>
      {selected?.text !== undefined && <Contrast id={selected.id} />}
      {adding && <form className="token-add" onSubmit={(event) => { event.preventDefault(); add(); }}>
        <select aria-label={t("New token kind")} value={kind} onChange={(event) => setKind(event.target.value as TokenKind)}>
          {TOKEN_KINDS.map((item) => <option key={item} value={item}>{t(item)}</option>)}
        </select>
        <input aria-label={t("New token name")} placeholder={t("Name")} value={name} onChange={(event) => setName(event.target.value)} />
        <input aria-label={t("New token value")} placeholder={t("Value")} value={value} onChange={(event) => setValue(event.target.value)} />
        <button type="submit" className="button is-solid" disabled={!name.trim() || !value.trim()}>{t("Add")}</button>
      </form>}
      {!tokens.length && adding && <p className="token-empty">{t("Name a value to reuse it across artboards.")}</p>}
      {!!tokens.length && <div className="token-list">
        {tokens.map((token) => {
          const key = token.storageName;
          const ref = "$" + key;
          const resolved = resolveTokenValue(token.value, doc.tokens);
          return (
            <article className="token-row" key={key} aria-label={ref}>
              <div className="token-row-head">
                <span className="token-kind">
                  {token.kind === "Color" && resolved && <span className="token-sample" style={{ backgroundColor: resolved }} />}
                  {t(token.kind)}
                </span>
                {input(token, "name")}
                <IconButton icon="trash" className="token-delete is-small" label={t("Delete {name}", { name: token.name })} disabled={token.used}
                  title={t(token.used ? "Token is in use" : "Delete token")} onClick={() => remove(key)} />
              </div>
              <div className="token-binding-row">
                {input(token, "value")}
                {!!selection.length && <div className="token-bindings">
                  {BINDINGS[token.kind].map(([label, property]) => <button key={property} type="button" className="button"
                    disabled={locked} title={t("Bind {name} to {label}", { name: ref, label: t(label) })}
                    aria-pressed={selection.every((id) => doc.nodes[id]?.styles[property === "padding" ? "padding-top" : property] === ref)}
                    onClick={() => editor.edit(selection.map((nodeId) => ({ op: "update_style", nodeId, styles: binding(property, ref) })), "Bind token")}>{t(label)}</button>)}
                </div>}
              </div>
            </article>
          );
        })}
      </div>}
    </Section>
  );
}
