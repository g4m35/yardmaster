/**
 * Characters that change what a person sees, or that show as nothing while an agent still reads them: control, format,
 * tag and zero-width characters, blank fillers and line separators. Only the ones that belong to an emoji may stay.
 */
export const HIDING = /(?!(?<=\p{Emoji})[\ufe0e\ufe0f]|(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f])\u200d(?=\p{Extended_Pictographic}))[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

const written = (c: string) => { const hex = c.codePointAt(0)!.toString(16); return hex.length > 4 ? `\\u{${hex}}` : `\\u${hex.padStart(4, '0')}`; };

/** Text somebody else wrote, for a person to read: every character that could hide something is written out. Lines stay lines. */
export function printable(s: string): string {
  return s.replace(/\r\n/g, '\n').replace(new RegExp(HIDING, 'gu'), (c) => (c === '\n' || c === '\t' ? c : written(c)));
}
