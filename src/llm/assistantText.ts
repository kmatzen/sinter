// The model and the proposal parser need the original response. Only the
// chat bubble should omit the machine-readable parts.

/** Stream the prose prefix. A delimiter can arrive in a token of its own.
 * Once one appears, wait for the complete reply to recover any trailing
 * prose instead of scanning a growing model tree on every token. */
export function streamProse(append: (text: string) => void) {
  let held = false;
  return (token: string) => {
    if (held) return;
    const index = token.search(/[`~{\[]/);
    held = index >= 0;
    const text = held ? token.slice(0, index) : token;
    if (text) append(text);
  };
}

// Delimiters in a quoted label or engraving are part of the model. Only
// count unquoted ones. A truncated payload stays hidden to the end.
function endOfPayload(text: string, start: number, fence?: string): number {
  let depth = 0;
  let quoted = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (quoted && char === '\\') {
      i++;
      continue;
    }
    if (char === '"') quoted = !quoted;
    if (quoted) continue;
    if (fence) {
      if (text.startsWith(fence, i)) return i + fence.length;
    } else if (char === '{' || char === '[') {
      depth++;
    } else if (char === '}' || char === ']') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
}

/** Project a finished or restored assistant reply into readable text.
 * Keep prose, including dimensions like [20, 30, 40] and formula examples.
 * This is independent of validation so even a rejected payload stays hidden. */
export function assistantProse(text: string): string {
  const parts: string[] = [];
  const start = /(```|~~~)\s*(?:json\b|(?=[{\[]))|\{(?=\s*(?:["'}]|\w+\s*:|$))|\[(?=\s*\{)/gi;
  let offset = 0;
  let match;
  while ((match = start.exec(text))) {
    const fence = match[1];
    let from = match.index;
    let end = endOfPayload(text, fence ? start.lastIndex : from, fence);
    if (!fence && text[from - 1] === '`' && text[end] === '`') {
      from--;
      end++;
    }
    parts.push(text.slice(offset, from).trim());
    offset = start.lastIndex = end;
  }
  parts.push(text.slice(offset).trim());
  return parts.filter(Boolean).join('\n\n');
}
