import { describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { fromCursorEntry, HistoryDb, normalizeItem, type HistoryItem } from '../src/lib/history-db';
import { buildHistoryBackup, importBackup, parseBackup } from '../src/lib/history-backup';
import { tabFromHash } from '../src/lib/open-page';
import { videoUrlAt } from '../src/lib/history';
import { buildEntries, filterEntries, groupByDay, groupViewings, itemUrl, rangeDates } from '../src/lib/history-entries';
import { newRecord } from '../src/lib/store';
import { applyArchiveItem } from '../src/lib/archive';

const T = 1_798_000_000;
const make = (over: Partial<HistoryItem> = {}): HistoryItem => ({
  id: 1,
  business: 'archive',
  bvid: 'BV1xx411c7mD',
  cid: 2,
  title: '视频',
  tag_name: '日常',
  cover: 'https://i0.hdslb.com/a.jpg',
  view_at: T,
  uri: '',
  author_name: 'UP',
  author_mid: 7,
  progress: 10,
  duration: 600,
  is_fav: false,
  ...over,
});
const create = () => {
  const factory = new IDBFactory();
  return new HistoryDb(() => factory);
};

describe('history database', () => {
  it('keeps every viewing but only the latest state per content, and replays are idempotent', async () => {
    const db = create();
    await db.merge([make({ view_at: T + 5000, progress: 99 }), make()]);
    expect(await db.merge([make()])).toEqual({ newItems: 0, newEvents: 0, skipped: 0 });
    expect(await db.counts()).toEqual({ items: 1, events: 2 });
    expect((await db.items())[0]).toMatchObject({ view_at: T + 5000, progress: 99 });
  });

  it('does not let an empty field erase known metadata', async () => {
    const db = create();
    await db.merge([make()]);
    await db.merge([make({ view_at: T + 1, title: '', cover: '' })]);
    expect((await db.items())[0]).toMatchObject({ title: '视频', cover: 'https://i0.hdslb.com/a.jpg' });
  });

  it('keeps same ids from different businesses apart', async () => {
    const db = create();
    await db.merge([make(), make({ business: 'live', bvid: '' })]);
    expect((await db.counts()).items).toBe(2);
  });

  it('removes content for good, but shows it again after a new viewing', async () => {
    const db = create();
    await db.merge([make(), make({ view_at: T + 5000 })]);
    await db.removeContent('archive:1');
    expect(await db.counts()).toEqual({ items: 0, events: 0 });
    expect((await db.merge([make(), make({ view_at: T + 5000 })])).skipped).toBe(2);
    expect((await db.merge([make({ view_at: T + 9000 })])).newItems).toBe(1);
  });

  it('falls back to the previous viewing when the latest one is removed', async () => {
    const db = create();
    await db.merge([make({ progress: 10 }), make({ view_at: T + 5000, progress: 50 })]);
    const latest = (await db.events()).find((event) => event.view_at === T + 5000)!;
    await db.removeEvents([latest]);
    expect(await db.items()).toMatchObject([{ view_at: T, progress: 10 }]);
    expect((await db.merge([make({ view_at: T + 5000 })])).skipped).toBe(1);
  });
});

describe('external input', () => {
  it('reads every business from the cursor response, including article covers', () => {
    expect(
      fromCursorEntry({ title: '专栏', covers: ['http://i0.hdslb.com/c.jpg'], view_at: T, history: { oid: 5, business: 'article' } }),
    ).toMatchObject({ id: 5, business: 'article', cover: 'https://i0.hdslb.com/c.jpg' });
  });
  it('rejects entries without identity, unknown types and millisecond timestamps', () => {
    for (const bad of [null, {}, { ...make(), id: 0 }, { ...make(), business: 'ad' }, { ...make(), view_at: T * 1000 }]) {
      expect(normalizeItem(bad)).toBeNull();
    }
  });
  it('drops links and images that do not point at bilibili', () => {
    expect(normalizeItem({ ...make(), uri: 'javascript:alert(1)' })?.uri).toBe('');
    expect(normalizeItem({ ...make(), uri: 'https://evil.example/bilibili.com' })?.uri).toBe('');
    expect(normalizeItem({ ...make(), cover: 'https://evil.example/a.jpg' })?.cover).toBe('');
  });
});

describe('backup', () => {
  const file = JSON.stringify({
    formatVersion: 2,
    // 最近一次只在 history 里：旧插件关掉逐次记录后就是这种形状。
    history: [make({ view_at: T + 9000 }), { broken: true }],
    historyEvents: [{ ...make(), observed_at: 123, event_id: 'x' }],
    historyTombstones: [],
  });

  it('imports both lists, reports unreadable rows, and is idempotent', async () => {
    const db = create();
    const first = await importBackup(db, parseBackup(file));
    expect(first).toEqual({ newItems: 1, newEvents: 2, existing: 0, skipped: 0, invalid: 1 });
    expect((await db.events()).find((event) => event.view_at === T)?.observed_at).toBe(123);
    expect(await importBackup(db, parseBackup(file))).toMatchObject({ newEvents: 0, existing: 2 });
  });

  it('round-trips a full export into an empty database, tombstones included', async () => {
    const db = create();
    await db.merge([make(), make({ id: 9, business: 'live', bvid: '' }), make({ id: 3, view_at: T + 1 })]);
    await db.removeContent('archive:3');
    const yt = newRecord({ site: 'youtube', bvid: 'dQw4w9WgXcQ', title: 'YT', owner: '频道', url: 'u' });
    const parsed = parseBackup(buildHistoryBackup(await db.backup(), [yt]));
    expect(parsed.youtube).toMatchObject([{ videoId: 'dQw4w9WgXcQ', title: 'YT' }]);
    const copy = create();
    await importBackup(copy, parsed);
    expect(await copy.backup()).toMatchObject({ items: (await db.backup()).items, events: (await db.backup()).events });
    expect((await copy.merge([make({ id: 3, view_at: T + 1 })])).skipped).toBe(1);
  });

  it('explains files it cannot use', () => {
    expect(() => parseBackup('{')).toThrow('不是有效的 JSON');
    expect(() => parseBackup('{"a":1}')).toThrow('没有找到历史记录');
  });
});

describe('history entries', () => {
  const query = { filter: 'all' as const, kind: 'all' as const, text: '', from: '', to: '' };
  const stored = (item: HistoryItem) => ({ ...item, content_key: `${item.business}:${item.id}` });

  it('folds progress refreshes into one viewing and separates real re-watches', async () => {
    const db = create();
    await db.merge([make(), make({ view_at: T + 600 }), make({ view_at: T + 1200 }), make({ view_at: T + 90_000 })]);
    const groups = groupViewings(await db.events());
    expect(groups.map((group) => group.length)).toEqual([1, 3]);
    expect(buildEntries(await db.items(), [], groups)).toHaveLength(2);
  });

  it('attaches the matching record without listing the video twice', () => {
    const record = newRecord({ bvid: 'BV1xx411c7mD', cid: 2, title: 't', owner: 'o', url: 'u' });
    record.archive!.origins = ['history'];
    const entries = buildEntries([stored(make())], [record]);
    expect(entries).toHaveLength(1);
    expect(entries[0].record?.key).toBe(record.key);
  });

  it('filters by type and by inclusive local dates', () => {
    const entries = buildEntries([stored(make()), stored(make({ id: 2, business: 'live', bvid: '', view_at: T + 3 * 86_400 }))], []);
    expect(filterEntries(entries, { ...query, kind: 'live' })).toHaveLength(1);
    const local = new Date(T * 1000);
    const day = `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-${String(local.getDate()).padStart(2, '0')}`;
    expect(filterEntries(entries, { ...query, from: day, to: day }).map((entry) => entry.kind)).toEqual(['archive']);
  });

  it('builds a link for every type', () => {
    expect(itemUrl(make())).toBe('https://www.bilibili.com/video/BV1xx411c7mD/?t=10');
    expect(itemUrl(make({ business: 'article', id: 5 }))).toBe('https://www.bilibili.com/read/cv5');
    expect(itemUrl(make({ business: 'live', id: 6 }))).toBe('https://live.bilibili.com/6');
  });

  it('shows a removed video again only after a newer viewing', () => {
    const record = newRecord({ bvid: 'BV1xx411c7mD', cid: 2, title: 't', owner: 'o', url: 'u' });
    record.history = { watchedAt: T * 1000, position: 0, finished: false, hidden: true };
    const again = (watchedAt: number) =>
      applyArchiveItem(record, { bvid: 'BV1xx411c7mD', aid: 1, cid: 2, title: 't', owner: 'o', cover: '', duration: 1, source: 'history', watchedAt });
    expect(again(T * 1000).history?.hidden).toBe(true);
    expect(again(T * 1000 + 1000).history?.hidden).toBeFalsy();
  });

  it('turns shortcuts into inclusive start dates, across a month boundary', () => {
    const now = new Date(2026, 2, 3, 0, 30).getTime();
    expect(rangeDates('today', now)).toEqual({ from: '2026-03-03', to: '' });
    expect(rangeDates('week', now).from).toBe('2026-02-25');
    expect(rangeDates('all', now)).toEqual({ from: '', to: '' });
  });

  it('labels days with weekday and only adds the year when it differs', () => {
    const now = new Date(2026, 11, 29, 12).getTime();
    const at = (...date: [number, number, number]) => stored(make({ id: date[2], view_at: new Date(...date, 9).getTime() / 1000 }));
    const groups = groupByDay(buildEntries([at(2026, 11, 29), at(2026, 11, 27), at(2025, 11, 26)], []), now);
    expect(groups.map((group) => [group.label, group.hint])).toEqual([
      ['今天', '12月29日 周二'],
      ['12月27日 周日', ''],
      ['2025年12月26日 周五', ''],
    ]);
  });

  it('opens a video at the clicked timestamp instead of the last position', () => {
    const record = newRecord({ bvid: 'BV1xx411c7mD', cid: 2, title: 't', owner: 'o', url: 'u' });
    record.history = { watchedAt: 1, position: 300, finished: false };
    expect(videoUrlAt(record, 12.8)).toBe('https://www.bilibili.com/video/BV1xx411c7mD/?t=12');
    const yt = newRecord({ site: 'youtube', bvid: 'dQw4w9WgXcQ', title: 't', owner: 'o', url: 'u' });
    expect(videoUrlAt(yt, 5)).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=5s');
  });

  it('falls back to history for unknown page addresses', () => {
    expect(['#library', '#settings', '', '#x'].map(tabFromHash)).toEqual(['library', 'settings', 'history', 'history']);
  });
});
