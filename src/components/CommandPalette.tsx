import { isImeKey } from "../interaction/ime.ts";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useT } from "../app/locale.ts";
import { choosePalette, GOAT2_PALETTES } from "../styles/goat2Palettes.ts";
import { useApp, useEditor } from "../state/useEditor.ts";
import { type Command, listCommands, searchCommands } from "./commands.ts";
import { Icon } from "./icons.tsx";
import { Modal } from "./Modal.tsx";

export function CommandPalette() {
  const { editor, view } = useApp();
  const t = useT();
  const palette = useEditor((state) => state.palette);
  // The list is made once per opening. Nothing behind an open dialog changes what it offers.
  const [commands] = useState(() => listCommands(view).map((command) => {
    if (command.group === "Pages") return command;
    const board = command.group === "Artboards" && /^(.*) (\d+)$/.exec(command.label);
    const label = board ? `${t(board[1]!)} ${board[2]}` : command.id.startsWith("instance-")
      ? t("Insert instance of {name}", { name: command.label.slice("Insert instance of ".length) }) : t(command.label);
    return label === command.label ? command : { ...command, label, words: `${command.label} ${command.words ?? ""}` };
  }));
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const groups = useMemo(() => searchCommands(commands, query), [commands, query]);
  const flat = groups.flatMap((group) => group.commands);
  const active = flat[Math.min(at, flat.length - 1)];
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const close = () => editor.set({ modal: null });
  const run = (command: Command) => {
    // Closed for good before the command runs: copying does not work behind an open dialog. And in one go, so that no key
    // typed next can reach the canvas before a dialog that the command opens.
    flushSync(close);
    command.run();
    requestAnimationFrame(() => {
      if (!editor.state.modal && document.activeElement === document.body) view.viewport.focus({ preventScroll: true });
    });
  };
  const onKey = (event: KeyboardEvent) => {
    if (isImeKey(event.nativeEvent) || flat.length === 0) return;
    const next = { ArrowDown: (at + 1) % flat.length, ArrowUp: (at - 1 + flat.length) % flat.length, PageDown: Math.min(flat.length - 1, at + 8), PageUp: Math.max(0, at - 8) }[event.key];
    if (next !== undefined) setAt(next);
    else if (event.key === "Enter" && active) run(active);
    else return;
    event.preventDefault();
  };
  return (
    <Modal label={t("Insert or run a command")} className="palette" onClose={close}>
      <div className="palette-search">
        <Icon name="search" />
        <input data-autofocus="" type="text" role="combobox" aria-expanded="true" aria-controls="palette-list" aria-activedescendant={active ? `command-${active.id}` : undefined} aria-label={t("Search blocks, artboards and actions")} placeholder={t("Blocks, artboards, commands")} spellCheck={false} autoComplete="off" value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setAt(0);
          }} onKeyDown={onKey} />
        <kbd>Esc</kbd>
      </div>
      <div ref={list} id="palette-list" className="palette-list" role="listbox" aria-label={t("Commands")}>
        {groups.map((group) => (
          <div key={group.name} role="group" aria-label={t(group.name)}>
            <h2 aria-hidden="true">{t(group.name)}</h2>
            {group.commands.map((command) => (
              <div key={command.id} id={`command-${command.id}`} role="option" aria-selected={command === active} className="palette-row" onPointerMove={() => setAt(flat.indexOf(command))} onClick={() => run(command)}>
                <Icon name={command.icon} /><span>{command.label}</span>
                {command.hint && <small>{t(command.hint)}</small>}
                {command.keys && <kbd>{command.keys}</kbd>}
              </div>
            ))}
          </div>
        ))}
      </div>
      {flat.length === 0 && <p className="palette-empty" role="status">{t("Nothing matches \"{query}\". Try \"button\", \"mobile\" or \"theme\".", { query })}</p>}
      <footer className="palette-foot">
        <span aria-hidden="true"><kbd>↑</kbd><kbd>↓</kbd> {t("Choose")}</span>
        <span aria-hidden="true"><kbd>↵</kbd> {t("Run")}</span>
        <label>{t("Color palette")}
          <select value={palette} onChange={(event) => choosePalette(event.target.value)}>
            {GOAT2_PALETTES.map(({ id, name }) => <option key={id} value={id}>{t(name)}</option>)}
          </select>
        </label>
      </footer>
    </Modal>
  );
}
