/** How well `word` fits `text`, or null. A whole match beats the start of a word, and that beats scattered letters. */
function fit(word: string, text: string): number | null {
  const at = text.indexOf(word);
  if (at === 0) return 100 - Math.min(20, text.length - word.length);
  if (at > 0) return /[^\p{L}\p{N}]/u.test(text[at - 1]!) ? 75 : 50;
  let score = 0;
  let from = 0;
  let last = -2;
  for (const char of word) {
    const next = text.indexOf(char, from);
    if (next < 0) return null;
    score += next === last + 1 ? 4 : next === 0 || text[next - 1] === " " ? 3 : 0;
    last = next;
    from = next + 1;
  }
  return (score / (word.length * 4)) * 30;
}

/** Ranks a label for a search. Every word has to fit the label, or start a word of the keywords. null means no match. */
export function rank(query: string, label: string, keywords = ""): number | null {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const text = label.toLowerCase();
  const more = `  ${keywords.toLowerCase()}`;
  let total = 0;
  for (const word of words) {
    const direct = fit(word, text);
    const other = more.includes(` ${word}`) ? 40 : null;
    if (direct === null && other === null) return null;
    total += Math.max(direct ?? 0, other ?? 0);
  }
  return words.length === 0 ? 0 : total / words.length;
}
