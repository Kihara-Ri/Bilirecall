import { describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { HistoryDb, LOCAL_EVENT_SECONDS } from '../src/lib/history-db';
import { backfillHistory, bvidToAid, localItem } from '../src/lib/local-history';
import { ALERT_AFTER_MS, historyAlert } from '../src/lib/history-alert';
import { groupViewings } from '../src/lib/history-entries';
import { newRecord } from '../src/lib/store';
import type { HistorySyncStatus } from '../src/lib/history-sync';
import type { VideoRecord } from '../src/lib/types';

const T = 1_798_000_000;
const BV = 'BV17x411w7KC';
const create = () => {
  const factory = new IDBFactory();
  return new HistoryDb(() => factory);
};
function record(over: Partial<VideoRecord> = {}): VideoRecord {
  return {
    ...newRecord({ bvid: BV, aid: 0, cid: 9, title: '视频', owner: 'UP', url: `https://www.bilibili.com/video/${BV}/` }),
    history: { watchedAt: T * 1000, position: 10, finished: false },
    ...over,
  };
}
const at = (seconds: number, over: Partial<VideoRecord> = {}) => localItem(record(over), (T + seconds) * 1000)!;

describe('local viewings', () => {
  it('derives the same identity B站 uses, and rejects malformed ids', () => {
    expect(bvidToAid(BV)).toBe(170001);
    expect(bvidToAid('BVtest1')).toBe(0);
    expect(bvidToAid('BV1000000000')).toBe(0);
  });

  it('leaves YouTube, bangumi and courses to their own sources', () => {
    expect(at(0, { site: 'youtube' })).toBeNull();
    expect(at(0, { url: 'https://www.bilibili.com/bangumi/play/ep1' })).toBeNull();
    expect(at(0, { url: 'https://www.bilibili.com/cheese/play/ep1' })).toBeNull();
  });

  it('turns an hour of heartbeats into one viewing with few events and the latest progress', async () => {
    const db = create();
    for (let s = 0; s <= 3600; s += 60) await db.observe(at(s, { history: { watchedAt: 0, position: s, finished: false } }));
    const events = await db.events();
    expect(events).toHaveLength(3600 / LOCAL_EVENT_SECONDS + 1);
    expect(groupViewings(events)).toHaveLength(1);
    expect((await db.items())[0].progress).toBe(3600);
  });

  it('fills in metadata that arrives after the first heartbeat', async () => {
    const db = create();
    await db.observe(at(0, { title: '', owner: '' }));
    await db.observe(at(10));
    expect((await db.events())).toMatchObject([{ title: '视频', author_name: 'UP', view_at: T }]);
  });

  it('records a rewatch, and ignores a heartbeat older than what is known', async () => {
    const db = create();
    await db.observe(at(0));
    await db.observe(at(7200));
    await db.observe(at(3600));
    expect((await db.events()).map((event) => event.view_at)).toEqual([T, T + 7200]);
  });

  it('does not bring a removed viewing back when the same viewing syncs later', async () => {
    const db = create();
    await db.observe(at(0));
    await db.removeContent('archive:170001', Date.now(), T + 300);
    expect((await db.merge([at(300)])).skipped).toBe(1);
    await db.observe(at(5000));
    expect(await db.counts()).toEqual({ items: 1, events: 1 });
  });
});

describe('backfill', () => {
  it('adds missing viewings once and leaves out hidden or already known ones', async () => {
    const db = create();
    const other = record({ bvid: 'BV1xx411c7mD', history: { watchedAt: (T + 60) * 1000, position: 0, finished: true } });
    await db.merge([at(0)]);
    const hidden = record({ bvid: 'BV1Q541167Qg', history: { watchedAt: T * 1000, position: 0, finished: false, hidden: true } });
    const unknownTime = record({ bvid: 'BV1mK4y1C7Bz', history: undefined });
    const records = [record({ history: { watchedAt: (T + 900) * 1000, position: 1, finished: false } }), other, hidden, unknownTime];
    expect(await backfillHistory(db, records)).toBe(1);
    expect(await backfillHistory(db, records)).toBe(0);
    expect((await db.items()).find((item) => item.bvid === other.bvid)).toMatchObject({ view_at: T + 60, progress: -1 });
  });
});

describe('history alert', () => {
  const now = T * 1000;
  const status = (error?: string, since = now - 1000, lastCompletedAt = 1): HistorySyncStatus => ({
    state: 'running', phase: 'history', count: 0, warnings: [], lastCompletedAt, failing: error ? { since, error } : undefined,
  });
  const signedOut = '请先登录 B站，再重试';
  it('speaks up at once for login problems but waits out short outages', () => {
    expect(historyAlert(status(signedOut), true, now)).toContain('登录');
    expect(historyAlert(status('Failed to fetch'), true, now)).toBeUndefined();
    expect(historyAlert(status('Failed to fetch', now - ALERT_AFTER_MS), true, now)).toBeTruthy();
  });
  it('stays quiet when updates are off, never worked, or work again', () => {
    expect(historyAlert(status(signedOut), false, now)).toBeUndefined();
    expect(historyAlert(status(signedOut, now, 0), true, now)).toBeUndefined();
    expect(historyAlert(status(), true, now)).toBeUndefined();
  });
});
