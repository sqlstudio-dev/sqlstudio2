// Controls, format characters (bidirectional and zero-width ones among them), line and paragraph separators, other
// characters that render as nothing, and unpaired surrogates. Newline and tab stay, as does the CR of a CRLF.
const hidden = /(?!\r\n|[\n\t])[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

/** Agent-controlled text as it is safe to review: every character that can hide or reorder it becomes a \uXXXX escape.
 *  For display only; what is sent stays unchanged. */
export const visibleText = (text: string) => text.replace(hidden, character => {
  const code = character.codePointAt(0)!.toString(16).toUpperCase();
  return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, '0')}`;
});
