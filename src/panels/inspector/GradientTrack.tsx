import { useT } from "../../app/locale.ts";
import { useRef } from "react";
import { useScrub } from "../../components/useScrub.ts";
import { resolveTokenValue, type TokenMap } from "../../core/tokens.ts";
import { formatGradient, type Stop } from "../paint.ts";

interface TrackProps {
  stops: readonly Stop[];
  tokens?: TokenMap;
  onPreview: (index: number, at: number | null) => void;
  onCommit: (index: number, at: number) => void;
}

const bounded = (at: number) => Math.max(0, Math.min(100, at));

function Handle({ stops, index, tokens, onPreview, onCommit }: TrackProps & { index: number }) {
  const t = useT();
  const { color, at } = stops[index]!;
  const handle = useRef<HTMLButtonElement>(null);
  const width = useRef(0);
  // The release can arrive before React renders the last pointer move.
  const pending = useRef<number | null>(null);
  const scrub = useScrub({
    step: 1,
    read: () => {
      width.current = handle.current!.parentElement!.getBoundingClientRect().width;
      return String(at);
    },
    fromDistance: (start, distance) => bounded(Math.round(start + distance * 100 / width.current)),
    onText: (text) => {
      pending.current = Number(text);
      onPreview(index, pending.current);
    },
    onEnd: (keep) => {
      const value = pending.current;
      pending.current = null;
      onPreview(index, null);
      if (keep && value !== null) onCommit(index, value);
    },
  });
  const step = (key: string, amount: number) => {
    if (key === "Home") return 0;
    if (key === "End") return 100;
    if (key === "ArrowLeft" || key === "ArrowDown") return bounded(at - amount);
    if (key === "ArrowRight" || key === "ArrowUp") return bounded(at + amount);
  };
  return (
    <button {...scrub} ref={handle} type="button" className="gradient-handle" role="slider"
      aria-label={t("Stop {n} position", { n: index + 1 })} aria-valuemin={0} aria-valuemax={100} aria-valuenow={at} aria-valuetext={`${at}%`}
      title={`${color} · ${at}%`} style={{ left: `${at}%` }}
      onKeyDown={(event) => {
        const next = step(event.key, event.shiftKey ? 10 : 1);
        if (next === undefined || pending.current !== null) return;
        event.preventDefault();
        onCommit(index, next);
      }}>
      <span style={{ backgroundColor: resolveTokenValue(color, tokens) ?? "transparent" }} />
    </button>
  );
}

/** Stops run from start to end, including center to edge for radial fills. */
export function GradientTrack(props: TrackProps) {
  const ramp = formatGradient({ angle: 90, stops: props.stops });
  return (
    <div className="gradient-track">
      <div className="gradient-bar" style={{ "--gradient": resolveTokenValue(ramp, props.tokens) } as React.CSSProperties}>
        {props.stops.map((_stop, index) => <Handle {...props} key={index} index={index} />)}
      </div>
    </div>
  );
}
