import { describe, expect, it } from 'vitest';
import { keepAppended } from '../src/lib/notes';

const notes = (freeform: string) => ({ highlights: [], questions: [], freeform });

describe('keepAppended', () => {
  it('keeps what was appended while an editor was open', () => {
    expect(keepAppended(notes('我改过'), notes('原来\nAI 追加'), '原来').freeform).toBe('我改过\nAI 追加');
    expect(keepAppended(notes(''), notes('AI 追加'), '').freeform).toBe('AI 追加');
  });

  it('otherwise saves exactly what the editor sent', () => {
    for (const [next, stored, base] of [['删空了', '原来', '原来'], ['', '原来', '原来'], ['改', '别的内容', '原来'], ['改', '原来\n追加', undefined]] as const)
      expect(keepAppended(notes(next), notes(stored), base).freeform).toBe(next);
    expect(keepAppended(notes('新\n追加'), notes('原来\n追加'), '原来').freeform).toBe('新\n追加');
  });
});
