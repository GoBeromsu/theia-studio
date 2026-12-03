// Text helpers for titles and captions. Titles and captions are data only (plan R10): they are tokenised and
// counted here, never interpreted, and never passed to a model or a tool as instructions.
import { createHash } from "node:crypto";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * Deterministic C4 EntityId `<prefix>_<26 Crockford chars>` from a content key, so the same fixtures give the same
 * ids (ULID alphabet, not a time-ordered ULID).
 */
export function stableId(prefix: string, key: string): string {
  const digest = createHash("sha256").update(key).digest();
  let out = "";
  for (let i = 0; i < 26; i++) out += CROCKFORD[(digest[i] as number) % 32];
  return `${prefix}_${out}`;
}

/** Function words dropped from topic terms (English and Korean). */
export const STOPWORDS = new Set(
  (
    "a an and are as at be by can do for from get got has have how i if in into is it its just me my new no not now of on " +
    "one or our out so than that the their them then there these they this to too up us vs was we what when where which who " +
    "why will with you your 그 이 저 및 등 더 수 것 왜 어떻게 진짜 정말 이거 그냥 너무 제가 내가 우리"
  ).split(" "),
);

/** Lower-cased word tokens (letters and digits), in order of appearance. */
export function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 0);
}

/** Topic terms of a title: words of 2+ characters, not stopwords, not plain numbers; unique, in order. */
export function terms(text: string): string[] {
  const out: string[] = [];
  for (const w of words(text)) {
    if (w.length < 2 || STOPWORDS.has(w) || /^\p{N}+$/u.test(w) || out.includes(w)) continue;
    out.push(w);
  }
  return out;
}

const QUESTION_WORDS = /(^|[^\p{L}])(how|why|what|which|who|when|where|왜|어떻게|무엇|뭐|어디|언제|누가)([^\p{L}]|$)/iu;

export const TITLE_FEATURES = {
  number: { label: "a number in the title", test: (t: string) => /\p{Nd}/u.test(t) },
  question: { label: "a question in the title", test: (t: string) => /[?？]/u.test(t) || QUESTION_WORDS.test(t) },
  brackets: { label: "a bracketed tag in the title", test: (t: string) => /[[\]【】()（）]/u.test(t) },
  exclamation: { label: "an exclamation mark in the title", test: (t: string) => /[!！]/u.test(t) },
  caps_word: { label: "an all-caps word in the title", test: (t: string) => /(^|[^\p{L}])[A-Z]{3,}([^\p{L}]|$)/u.test(t) },
} as const;

export type TitleFeature = keyof typeof TITLE_FEATURES;

export function hasQuestion(text: string): boolean {
  return TITLE_FEATURES.question.test(text);
}

/** Title length in user-perceived characters (code points). */
export function titleLength(title: string): number {
  return Array.from(title.trim()).length;
}

export function median(values: number[]): number {
  if (values.length === 0) throw new Error("median of an empty list");
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

export function round(value: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

export function percent(share: number): string {
  return `${Math.round(share * 100)}%`;
}
