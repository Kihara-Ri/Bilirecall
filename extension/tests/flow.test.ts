import { describe, expect, it } from 'vitest';
import { describeFlow } from '../src/lib/flow';
import { newRecord } from '../src/lib/store';
import type { VideoRecord } from '../src/lib/types';

const ALL = { ai: true, notion: true };
const make = () => newRecord({ bvid: 'BV1xx411c7mD', cid: 2, title: 't', owner: 'o', url: 'u' });
const subtitle = { digest: 'a', segments: [], plainText: '' } as unknown as VideoRecord['subtitle'];
const analysis = (digest: string) => ({ summary: 's', subtitleDigest: digest }) as unknown as VideoRecord['analysis'];

describe('describeFlow', () => {
  it('lists only enabled steps', () => {
    const flow = describeFlow(make(), { ai: false, notion: false });
    expect(flow.steps.map((item) => item.step)).toEqual(['subtitle']);
    expect(flow.headline).toBe('还没整理');
  });

  it('names what is left', () => {
    const record = { ...make(), subtitle, analysis: analysis('a') };
    expect(describeFlow(record, ALL).headline).toBe('还差Notion');
    expect(describeFlow(record, { ai: true, notion: false })).toMatchObject({ state: 'done', headline: '已整理好' });
  });

  it('treats an outdated summary as unfinished only while it can be regenerated', () => {
    const record = { ...make(), subtitle, analysis: analysis('old') };
    expect(describeFlow(record, { ai: true, notion: false }).headline).toBe('还差摘要');
    expect(describeFlow(record, { ai: false, notion: false }).state).toBe('done');
  });

  it('reports the failing step with its reason, and running wins over an earlier failure', () => {
    const record = make();
    record.steps.subtitle = { ...record.steps.subtitle, state: 'error', error: '没有字幕轨' };
    expect(describeFlow(record, ALL)).toMatchObject({ state: 'error', headline: '字幕没抓到', error: { step: 'subtitle', text: '没有字幕轨' } });
    record.steps.subtitle.state = 'running';
    expect(describeFlow(record, ALL)).toMatchObject({ state: 'running', headline: '正在抓取字幕…' });
  });

  it('keeps a good subtitle done when only the refetch failed', () => {
    const record = { ...make(), subtitle };
    record.steps.subtitle = { ...record.steps.subtitle, state: 'error', error: 'x' };
    expect(describeFlow(record, { ai: false, notion: false }).state).toBe('done');
  });
});
