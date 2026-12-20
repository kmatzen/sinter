import { describe, expect, it } from 'vitest';
import { assistantProse, streamProse } from './assistantText';

const tree = JSON.stringify({
  id: 'label', kind: 'text', params: { size: 12 }, data: { text: 'A "}" and ``` and a \\' }, children: [],
});
const replace = `{"action":"replace","tree":${tree}}`;
const modify = '{"action":"modify","changes":[{"update":"box","params":{"width":2}}]}';

describe('assistant text', () => {
  it.each([
    replace, modify, tree, `[${tree}]`, '`' + modify + '`',
    '```json\n' + replace + '\n```', '```\n' + tree + '\n```',
    '```JSON\r\n' + modify + '\r\n```', '~~~json\n' + replace + '\n~~~',
    '{"action":"operators"}', '{"action":"inspect","points":[[1,2,3]]}',
  ])('keeps explanations around payload %s', (payload) => {
    const reply = 'Before.\n' + payload + '\nAfter.';
    expect(assistantProse(reply)).toBe('Before.\n\nAfter.');
    expect(assistantProse(payload)).toBe('');
    // Every delimiter, escape or JSON key can be split across SSE frames.
    let prefix = '';
    const send = streamProse(token => { prefix += token; });
    for (const char of reply) send(char);
    expect(prefix).toBe('Before.\n');
  });

  it('suppresses incomplete, rejected and repeated payloads', () => {
    expect(assistantProse('Intro.\n```json\n{"action":')).toBe('Intro.');
    expect(assistantProse('Intro.\n{"tree":{"id":"partial"}')).toBe('Intro.');
    expect(assistantProse('{"unknown":true}\nExplanation.\n' + modify)).toBe('Explanation.');
  });

  it('keeps ordinary advice, arrays of dimensions and formula placeholders', () => {
    const text = 'Use [20, 30, 40] mm.\nSet `{width}` to the span.';
    expect(assistantProse(text)).toBe(text);
  });
});
