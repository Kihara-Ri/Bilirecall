import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runAgentTool, transcriptLines, type AgentSources } from '../src/lib/agent-tools';
import type { HistoryEvent, StoredItem } from '../src/lib/history-db';
import { newRecord } from '../src/lib/store';
import { DEFAULT_SETTINGS, type VideoRecord } from '../src/lib/types';

const at = (value: string) => new Date(value).getTime();
function video(bvid: string, title: string, over: Partial<VideoRecord> = {}): VideoRecord {
  return { ...newRecord({ bvid, aid: 1, cid: 2, title, owner: 'UP', url: '' }), library: { saved: true }, ...over };
}
function subtitle(lines: Array<[number, string]>): VideoRecord['subtitle'] {
  const segments = lines.map(([from, content]) => ({ from, to: from + 5, content }));
  const track = { id: '1', language: 'zh', label: '中文', source: 'page' as const };
  return { track, availableTracks: [track], segments, plainText: lines.map(([, line]) => line).join('\n'), digest: 'd', fetchedAt: 1, observations: 2, warnings: [] };
}
const analysis = (summary: string, subtitleDigest = 'd') => ({ summary, outline: [], keyPoints: [], provider: 'P', model: 'M', createdAt: 1, subtitleDigest });
function item(id: number, title: string, when: string, over: Partial<StoredItem> = {}): StoredItem {
  return {
    id, business: 'archive', bvid: `BV1xx411c7m${id}`, cid: 2, title, tag_name: '', cover: '', view_at: at(when) / 1000, uri: '', author_name: 'UP',
    author_mid: 1, progress: -1, duration: 600, is_fav: false, content_key: `archive:${id}`, ...over,
  };
}
function sources(records: VideoRecord[], items: StoredItem[] = [], events: HistoryEvent[] = []): AgentSources {
  return {
    records: async () => records,
    items: async () => items,
    events: async () => events,
    settings: async () => ({ ...DEFAULT_SETTINGS, ai: { ...DEFAULT_SETTINGS.ai, apiKey: 'sk-secret' } }),
    notice: async () => undefined,
    write: {
      update: async (key, change) => {
        const record = records.find((entry) => entry.key === key)!;
        change(record);
        return record;
      },
      create: async () => undefined,
      run: async () => ({ ok: true, steps: [] }),
    },
  };
}
const run = (tool: string, args: unknown, from: AgentSources): Promise<any> => runAgentTool(tool, args, from);

describe('search_videos', () => {
  const records = [
    video('BV1aaaaaaaaa', '别的', { subtitle: subtitle([[0, '开头'], [75, '这里讲到黑胶保养'], [80, '用软刷']]) }),
    video('BV1bbbbbbbbb', '黑胶入门'),
    video('BV1ccccccccc', '黑胶没收录', { library: { saved: false } }),
  ];

  it('ranks title hits first and links subtitle hits to their moment', async () => {
    const result = await run('search_videos', { query: '黑胶' }, sources(records));
    expect(result.videos.map((entry: any) => entry.title)).toEqual(['黑胶入门', '别的']);
    expect(result.videos[1].matches).toEqual([
      { in: '字幕', text: '开头 这里讲到黑胶保养 用软刷', at: '01:15', url: 'https://www.bilibili.com/video/BV1aaaaaaaaa/?t=75' },
    ]);
  });

  it('needs every word, wherever each one appears', async () => {
    expect((await run('search_videos', { query: '别的 软刷' }, sources(records))).total).toBe(1);
    expect((await run('search_videos', { query: '黑胶 软刷 不存在' }, sources(records))).total).toBe(0);
  });

  it('pages through results', async () => {
    const first = await run('search_videos', { limit: 1 }, sources(records));
    expect(first).toMatchObject({ total: 2, next_offset: 1 });
    const last = await run('search_videos', { limit: 1, offset: 1 }, sources(records));
    expect(last.next_offset).toBeUndefined();
  });
});

describe('get_video', () => {
  const long = video('BV1ddddddddd', '长视频', {
    subtitle: subtitle(Array.from({ length: 900 }, (_, i) => [i * 10, `第${i}句，凑够一定长度的字幕内容`])),
    analysis: analysis('旧摘要', 'older'),
  });

  it('accepts an id, a BV number or a link, and picks the asked part', async () => {
    const second = { ...long, key: 'p2', page: 2, title: '第二集' };
    const from = sources([long, second]);
    for (const id of [long.key, 'BV1ddddddddd', 'https://www.bilibili.com/video/BV1ddddddddd/?t=3'])
      expect((await run('get_video', { id }, from)).title).toBe('长视频');
    const part = await run('get_video', { id: 'https://www.bilibili.com/video/BV1ddddddddd/?p=2' }, from);
    expect(part.title).toBe('第二集');
    expect(part.other_parts).toEqual([{ id: long.key, part: 1, title: '长视频' }]);
  });

  it('pages a long transcript without losing or repeating a line', async () => {
    const from = sources([long]);
    const first = await run('get_video', { id: long.key }, from);
    expect(first.summary).toMatchObject({ text: '旧摘要', outdated: true });
    expect(first.transcript.jump_url).toBe('https://www.bilibili.com/video/BV1ddddddddd/?t={seconds}');
    const texts = [first.transcript.text];
    for (let page = 2; page <= first.transcript.pages; page += 1) {
      const next = await run('get_video', { id: long.key, transcript_page: page }, from);
      expect(next.summary).toBeUndefined();
      texts.push(next.transcript.text);
    }
    expect(texts.length).toBeGreaterThan(1);
    expect(texts.join('\n')).toBe(transcriptLines(long.subtitle!.segments).join('\n'));
    for (let i = 0; i < 900; i += 1) expect(texts.join('\n')).toContain(`第${i}句`);
    await expect(run('get_video', { id: long.key, transcript_page: 99 }, from)).rejects.toThrow(/只有/);
  });

  it('treats a video removed from history as gone', async () => {
    const removed = video('BV1eeeeeeeee', '移除过', { library: { saved: false }, history: { watchedAt: 1, position: 0, finished: false, hidden: true } });
    await expect(run('get_video', { id: 'BV1eeeeeeeee' }, sources([removed]))).rejects.toThrow(/没有这个视频/);
  });
});

describe('search_history', () => {
  const items = [item(1, '一月的视频', '2026-01-31T23:30:00'), item(2, '二月的直播', '2026-02-01T00:10:00', { business: 'live', bvid: '', content_key: 'live:2' })];

  it('filters by local day, kind and words', async () => {
    const from = sources([], items);
    const titles = async (args: unknown) => (await run('search_history', args, from)).entries.map((entry: any) => entry.title);
    expect(await titles({})).toEqual(['二月的直播', '一月的视频']);
    expect(await titles({ to: '2026-01-31' })).toEqual(['一月的视频']);
    expect(await titles({ kind: 'live' })).toEqual(['二月的直播']);
    expect(await titles({ query: 'up 一月' })).toEqual(['一月的视频']);
    expect((await run('search_history', { to: '2026-01-31' }, from)).entries[0]).toMatchObject({ watched_at: '2026-01-31 23:30', progress: '看完', kind: '视频' });
  });

  it('can list every viewing', async () => {
    const event = (when: string): HistoryEvent => ({ ...item(1, '一月的视频', when), event_id: when, observed_at: 1, schema_version: 1 });
    const from = sources([], items, [event('2026-01-31T23:30:00'), event('2026-01-20T10:00:00')]);
    expect((await run('search_history', { every_viewing: true }, from)).total).toBe(2);
  });
});

describe('list_pending', () => {
  it('names what is missing and why a step failed', async () => {
    const failed = video('BV1fffffffff', '失败');
    failed.steps.subtitle = { state: 'error', error: '需要登录' };
    const done = video('BV1ggggggggg', '完成', { subtitle: subtitle([[0, 'x']]), analysis: analysis('s') });
    const stale = video('BV1hhhhhhhhh', '过期', { subtitle: subtitle([[0, 'x']]), analysis: analysis('s', 'old') });
    const { videos } = await run('list_pending', {}, sources([failed, done, stale]));
    const byTitle = Object.fromEntries(videos.map((entry: any) => [entry.title, entry]));
    expect(Object.keys(byTitle).sort()).toEqual(['失败', '过期'].sort());
    expect(byTitle['失败']).toMatchObject({ missing: ['subtitle', 'summary'], errors: { subtitle: '需要登录' } });
    expect(byTitle['过期'].missing).toEqual(['summary_outdated']);
  });
});

describe('write tools', () => {
  const allow = (records: VideoRecord[], items: StoredItem[] = []): AgentSources => ({
    ...sources(records, items),
    settings: async () => ({ ...DEFAULT_SETTINGS, agent: { enabled: true, write: true } }),
  });
  const withSubtitle = () => video('BV1jjjjjjjjj', '可写', { subtitle: { ...subtitle([[0, 'x']])!, digest: 'abcdef0123456789' } });

  it('changes nothing unless the second switch is on', async () => {
    const record = withSubtitle();
    for (const name of ['collect', 'save_summary', 'add_note', 'write_notion'])
      await expect(run(name, { id: record.key, text: 'a', summary: 'a' }, sources([record]))).rejects.toThrow(/没有允许/);
    expect(record.userNotes.freeform).toBe('');
    expect(record.analysis).toBeUndefined();
  });

  it('appends a dated note once and keeps what was there', async () => {
    const record = withSubtitle();
    record.userNotes.freeform = '我自己写的';
    const from = allow([record]);
    expect((await run('add_note', { id: record.key, text: '记一下' }, from)).added).toBe(true);
    expect((await run('add_note', { id: record.key, text: '记一下' }, from)).added).toBe(false);
    expect(record.userNotes.freeform).toMatch(/^我自己写的\n（AI 记录 \d{4}-\d\d-\d\d）记一下$/);
  });

  it('binds a summary to the subtitle it was read from and will not overwrite silently', async () => {
    const record = withSubtitle();
    const from = allow([record]);
    const read = await run('get_video', { id: record.key }, from);
    expect(read.subtitle_version).toBe('abcdef012345');
    const save = (over: object) => run('save_summary', { id: record.key, summary: '新摘要', subtitle_version: read.subtitle_version, ...over }, from);
    for (const wrong of ['', 'abc', '000000000000']) await expect(save({ subtitle_version: wrong })).rejects.toThrow(/不一致/);
    await save({ model: 'M1' });
    expect(record.analysis).toMatchObject({ summary: '新摘要', provider: 'AI Agent', model: 'M1', subtitleDigest: 'abcdef0123456789' });
    await expect(save({ summary: '再来' })).rejects.toThrow(/已经有摘要/);
    await save({ summary: '再来', replace: true });
    expect(record.analysis!.summary).toBe('再来');
  });

  it('collects only videos found in the history', async () => {
    await expect(run('collect', { id: 'BV1kkkkkkkkk' }, allow([]))).rejects.toThrow(/历史里没有/);
    const record = video('BV1llllllllll', '未收录', { library: { saved: false } });
    expect(await run('collect', { id: record.key }, allow([record]))).toMatchObject({ collected: true });
    expect(record.library).toEqual({ saved: true });
  });

  it('explains why Notion cannot be written', async () => {
    const record = withSubtitle();
    await expect(run('write_notion', { id: record.key }, allow([record]))).rejects.toThrow(/不能写入 Notion/);
  });
});

describe('agent requests', () => {
  it('refuses bad arguments instead of guessing', async () => {
    const from = sources([]);
    await expect(run('search_history', { from: '2026-02-30' }, from)).rejects.toThrow(/日期/);
    await expect(run('search_history', { kind: 'movie' }, from)).rejects.toThrow(/只能是/);
    await expect(run('search_videos', { limit: 0 }, from)).rejects.toThrow(/limit/);
    await expect(run('search_videos', { query: 3 }, from)).rejects.toThrow(/query/);
    await expect(run('constructor', {}, from)).rejects.toThrow(/不认识/);
    await expect(run('delete_video', {}, from)).rejects.toThrow(/不认识/);
  });

  it('is off by default and never hands out settings', async () => {
    expect(DEFAULT_SETTINGS.agent.enabled).toBe(false);
    const from = sources([video('BV1iiiiiiiii', 'a')], [item(1, 'b', '2026-01-01T00:00:00')]);
    for (const name of ['search_videos', 'search_history', 'list_pending'])
      expect(JSON.stringify(await run(name, {}, from))).not.toContain('sk-secret');
  });

  it('declares the same tools on both sides', () => {
    const server = readFileSync('mcp/server.mjs', 'utf8');
    const source = readFileSync('src/lib/agent-tools.ts', 'utf8');
    const declared = [...server.matchAll(/^    '([a-z_]+)',$/gm)].map((match) => match[1]);
    const answered = [...source.matchAll(/^  ([a-z_]+): [a-z]\w+,$/gm)].map((match) => match[1]);
    expect(declared).toHaveLength(8);
    expect(declared).toEqual(answered);
    expect(readFileSync('mcp/shared.mjs', 'utf8')).toContain(/AGENT_HOST = '(.+)'/.exec(readFileSync('src/lib/agent-link.ts', 'utf8'))![1]);
  });
});
