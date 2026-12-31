/** Adds to the number at the start of a text and keeps its unit. Words such as "normal" count as 0. */
export function addToNumber(text: string, amount: number): string {
  const match = /^(-?(?:\d+\.?\d*|\.\d+))(.*)$/.exec(text.trim());
  const [base, unit] = match ? [Number(match[1]), match[2]!] : [0, ""];
  return `${Math.round((base + amount) * 1000) / 1000}${unit}`;
}

/** How much a sideways drag changes a value. One pixel is one step, and fine steps such as 0.05 need four pixels each. */
export function dragAmount(distance: number, step: number, keys: { readonly shiftKey: boolean; readonly altKey: boolean }): number {
  const steps = Math.trunc(distance / (step < 1 ? 4 : 1));
  return steps * step * (keys.shiftKey ? 10 : keys.altKey ? 0.1 : 1);
}
