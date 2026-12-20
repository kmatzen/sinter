import font from 'three/examples/fonts/helvetiker_regular.typeface.json';
import type { SDFNode } from './types';

type TextNode = Extract<SDFNode, { kind: 'text' }>;
const glyphs: Record<string, { ha: number; o?: string }> = font.glyphs;
export const TEXT_LIMIT = 32;

export function textProblem(text: string): string | null {
  if (!text.trim()) return 'Enter at least one visible character.';
  if (text.length > TEXT_LIMIT) return 'Use up to 32 characters per text node.';
  for (const char of text) {
    if (char !== ' ' && !glyphs[char]?.o) return 'Helvetiker has no glyph for ' + JSON.stringify(char) + '.';
  }
  return null;
}

// The bundled typeface stores endpoints before quadratic controls, with Y up.
// Both SDF backends expect Y down, relative to the top left of the ink box.
export function vectorText(text: string, size: number, depth: number): TextNode {
  const error = textProblem(text);
  if (error) throw new Error(error);
  const scale = size / font.resolution;
  const glyphSegments: NonNullable<TextNode['glyphSegments']> = [];
  const glyphBeziers: NonNullable<TextNode['glyphBeziers']> = [];
  let left = Infinity, right = -Infinity, top = -Infinity, bottom = Infinity;
  let pen = 0;
  for (const char of text) {
    const glyph = glyphs[char];
    if (glyph.o) {
      const tokens = glyph.o.trim().split(/\s+/);
      let i = 0, x0 = 0, y0 = 0;
      function point() {
        const x = (pen + Number(tokens[i++])) * scale;
        const y = Number(tokens[i++]) * scale;
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.max(top, y);
        bottom = Math.min(bottom, y);
        return [x, y];
      }
      while (i < tokens.length) {
        const command = tokens[i++];
        const [x, y] = point();
        if (command === 'l') glyphSegments.push({ type: 'L', x0, y0, x1: x, y1: y });
        else if (command === 'q') {
          const [x1, y1] = point();
          glyphBeziers.push({ type: 'Q', x0, y0, x1, y1, x2: x, y2: y });
        } else if (command !== 'm') throw new Error('Unsupported font curve');
        x0 = x;
        y0 = y;
      }
    }
    pen += glyph.ha;
  }
  for (const edge of [...glyphSegments, ...glyphBeziers]) {
    edge.x0 -= left;
    edge.y0 = top - edge.y0;
    edge.x1 -= left;
    edge.y1 = top - edge.y1;
    if (edge.type === 'Q') {
      edge.x2 -= left;
      edge.y2 = top - edge.y2;
    }
  }
  return { kind: 'text', text, size, depth, font: 'Helvetiker', glyphSegments, glyphBeziers,
    glyphWidth: right - left, glyphAscent: top - bottom, glyphDescent: 0 };
}
