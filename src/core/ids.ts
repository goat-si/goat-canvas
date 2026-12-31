const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Whether `id` can name a record. Words that every JavaScript object answers to, such as `constructor`, cannot. */
export const isId = (id: unknown): id is string => typeof id === "string" && ID_PATTERN.test(id) && !(id in Object.prototype);

export function createId(prefix = "n"): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  let id = prefix;
  for (const byte of bytes) id += ALPHABET[byte % ALPHABET.length];
  return id;
}
