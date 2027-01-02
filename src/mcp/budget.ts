import { weigh } from "../core/outline.ts";

/** What an answer may cost if the caller did not ask for more: 4,000 characters or 7,000 bytes, with everything around the content. */
export const DEFAULT_CHARS = 4000;

type Answer = Record<string, unknown>;
export const sizeOf = (answer: unknown): number => weigh(JSON.stringify(answer));

/** Takes the first of several forms of an answer that fits, from the fullest to the shortest. */
export function firstThatFits(forms: readonly (() => Answer)[], limit = DEFAULT_CHARS): Answer {
  let answer: Answer = {};
  for (const form of forms) {
    answer = form();
    if (sizeOf(answer) <= limit) break;
  }
  return answer;
}

/** As many of the first items as fit into the answer that `write` makes of them. At least one. */
export function asManyAsFit<T>(items: readonly T[], write: (items: readonly T[]) => Answer, limit = DEFAULT_CHARS): Answer {
  let [count, tooMany] = [Math.min(1, items.length), items.length + 1];
  while (tooMany - count > 1) {
    const middle = Math.floor((count + tooMany) / 2);
    if (sizeOf(write(items.slice(0, middle))) <= limit) count = middle;
    else tooMany = middle;
  }
  return write(items.slice(0, count));
}
