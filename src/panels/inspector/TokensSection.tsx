import { useEffect, useMemo, useRef, useState } from "react";
import { Section } from "../../components/controls.tsx";
import { Icon } from "../../components/icons.tsx";
import { contrastForNode } from "../../core/contrast.ts";
import { createToken, deleteToken, displayName, listStudioTokens, renameToken, tokenUsage, updateToken, TOKEN_KINDS, type TokenKind } from "../../core/tokenStudio.ts";
import { resolveStyleTokens, type TokenMap } from "../../core/tokens.ts";
import { isLocked } from "../../core/tree.ts";
import { useApp, useEditor } from "../../state/useEditor.ts";
import "../../styles/tokens.css";

const BINDINGS: Readonly<Record<TokenKind, readonly [label: string, property: string][]>> = {
  Color: [["Fill", "background-color"], ["Text", "color"], ["Border", "border-color"]],
  Spacing: [["Gap", "gap"], ["Padding", "padding"]],
  Radius: [["Radius", "border-radius"]],
  Font: [["Font", "font-family"]],
};

function TokenValue({ storageName, value, onChange, onCommit, onCancel }: { storageName: string; value: string; onChange: (value: string) => void; onCommit: (value: string) => void; onCancel: () => void }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  return <input className="token-value" aria-label={`${displayName(storageName)} value`} value={draft} onChange={(event) => { setDraft(event.target.value); onChange(event.target.value); }} onBlur={() => onCommit(draft)} onKeyDown={(event) => { if (event.key === "Escape") { setDraft(value); onCancel(); } if (event.key === "Enter") event.currentTarget.blur(); }} spellCheck={false} />;
}

export function TokensSection() {
  const { editor, view } = useApp();
  const doc = useEditor((state) => state.doc);
  const selection = useEditor((state) => state.selection);
  const [editing, setEditing] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
  const editingBase = useRef<TokenMap | undefined>(undefined);
  const [newKind, setNewKind] = useState<TokenKind>("Color");
  const [newName, setNewName] = useState("");
  const [newValue, setNewValue] = useState("");
  const used = useMemo(() => tokenUsage(doc.nodes, doc.tokens), [doc.nodes, doc.tokens]);
  const tokens = useMemo(() => listStudioTokens(doc.tokens, used), [doc.tokens, used]);
  const contrast = selection.length === 1 ? contrastForNode(doc, selection[0]!) : null;

  useEffect(() => {
    if (!editing) return;
    const value = drafts[editing];
    if (value === undefined) return;
    const previewTokens: TokenMap = { ...(doc.tokens ?? {}), [editing]: value };
    for (const id of selection) {
      const node = doc.nodes[id];
      if (!node || isLocked(doc, id)) continue;
      view.stage.rendererFor(id)?.preview(id, resolveStyleTokens(node.styles, previewTokens));
    }
    view.overlay.invalidate();
    return () => {
      for (const id of selection) view.stage.rendererFor(id)?.restore(id);
      view.overlay.invalidate();
    };
  }, [doc, drafts, editing, selection, view]);

  const fail = (error: unknown) => editor.toast(error instanceof Error ? error.message : "Token change failed", { tone: "error" });
  const commitValue = (storageName: string, value: string) => {
    setEditing(null);
    setDrafts((current) => { const next = { ...current }; delete next[storageName]; return next; });
    const expected = editingBase.current;
    editingBase.current = undefined;
    try { editor.editTokens(updateToken(doc.tokens ?? {}, storageName, { value }), "Update token", undefined, expected ?? doc.tokens); } catch (error) { fail(error); }
  };
  const bind = (storageName: string, property: string) => {
    const ids = selection.filter((id) => !isLocked(doc, id));
    if (ids.length === 0) {
      editor.toast("Select an unlocked layer to bind a token", { tone: "error" });
      return;
    }
    editor.edit(ids.map((nodeId) => ({ op: "update_style", nodeId, styles: { [property]: `$${storageName}` } })), `Bind ${displayName(storageName)} to ${property}`);
  };
  const add = () => {
    try {
      const next = createToken(doc.tokens, { name: newName, kind: newKind, value: newValue });
      editor.editTokens(next, "Add token", undefined, doc.tokens);
      setNewName("");
      setNewValue("");
    } catch (error) { fail(error); }
  };
  const remove = (storageName: string) => {
    try { editor.editTokens(deleteToken(doc.tokens ?? {}, doc.nodes, storageName), "Delete token", undefined, doc.tokens); } catch (error) { fail(error); }
  };
  const rename = (storageName: string, name: string, kind: TokenKind) => {
    try {
      const mutation = renameToken(doc.tokens ?? {}, doc.nodes, storageName, { name, kind });
      editor.editTokens(mutation.tokens, "Rename token", mutation.nodes, doc.tokens);
    } catch (error) { fail(error); }
  };
  return (
    <Section title="Tokens" action={<span className="token-count">{tokens.length}</span>}>
      <p className="token-note">Reusable values stay linked across every board and component.</p>
      {contrast && (
        <div className="token-contrast" role="status">
          <strong>Contrast</strong>
          {contrast.ratio === null ? <span>{contrast.reason}</span> : <span>{contrast.ratio.toFixed(2)}:1 · AA {contrast.normalAA ? "pass" : "check"} · AAA {contrast.normalAAA ? "pass" : "check"}</span>}
        </div>
      )}
      <div className="token-list">
        {tokens.map((token) => {
          const kind = token.kind;
          const value = drafts[token.storageName] ?? token.value;
          return (
            <article className="token-row" key={token.storageName}>
              <div className="token-row-head">
                <span className={`token-kind is-${kind.toLowerCase()}`}>{kind}</span>
                <input className="token-name" aria-label={`${token.name} name`} defaultValue={token.name} onBlur={(event) => {
                  const next = event.currentTarget.value.trim();
                  if (next && next !== token.name) rename(token.storageName, next, kind);
                }} />
                <button type="button" className="icon-button token-delete" aria-label={`Delete ${token.name}`} disabled={token.used} title={token.used ? "Token is in use" : "Delete token"} onClick={() => remove(token.storageName)}><Icon name="trash" /></button>
              </div>
              <TokenValue storageName={token.storageName} value={value} onChange={(next) => { if (editing !== token.storageName) editingBase.current = doc.tokens; setEditing(token.storageName); setDrafts((current) => ({ ...current, [token.storageName]: next })); }} onCommit={(next) => next === token.value ? setEditing(null) : commitValue(token.storageName, next)} onCancel={() => { editingBase.current = undefined; setEditing(null); setDrafts((current) => { const clean = { ...current }; delete clean[token.storageName]; return clean; }); }} />
              <div className="token-bindings">
                {BINDINGS[kind].map(([label, property]) => <button key={label} type="button" className="button" onClick={() => bind(token.storageName, property)}>{label}</button>)}
              </div>
              {token.used && <span className="token-used">In use</span>}
            </article>
          );
        })}
      </div>
      <form className="token-add" onSubmit={(event) => { event.preventDefault(); add(); }}>
        <select aria-label="New token kind" value={newKind} onChange={(event) => setNewKind(event.target.value as TokenKind)}>{TOKEN_KINDS.map((kind) => <option key={kind}>{kind}</option>)}</select>
        <input aria-label="New token name" placeholder="Name" value={newName} onChange={(event) => setNewName(event.target.value)} />
        <input aria-label="New token value" placeholder="Value" value={newValue} onChange={(event) => setNewValue(event.target.value)} />
        <button type="submit" className="button is-solid" disabled={!newName.trim() || !newValue.trim()}>Add</button>
      </form>
      {tokens.length === 0 && <p className="token-empty">Add a color, spacing, radius, or font token to begin.</p>}
    </Section>
  );
}
