import { useCallback, useSyncExternalStore } from "react";

const matches = (query: string) => typeof matchMedia === "function" && matchMedia(query).matches;

/** Whether a media query holds now. The component renders again when that changes. */
export function useMedia(query: string): boolean {
  const subscribe = useCallback((listener: () => void) => {
    if (typeof matchMedia !== "function") return () => {};
    const media = matchMedia(query);
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  }, [query]);
  return useSyncExternalStore(subscribe, () => matches(query), () => false);
}
