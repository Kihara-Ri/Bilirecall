import { historyTime } from './history';
import { contentKeyOf, normalizeItem, type HistoryDb, type HistoryItem } from './history-db';
import { VIEWING_GAP_SECONDS } from './history-entries';
import type { VideoRecord } from './types';

const ALPHABET = 'FcwAPNKTMug3GV5Lj7EJnHpWsx4tb8haYeviqBz6rkCy12mUSDQX9RdoZf';
const XOR = 23442827791579n;
const MASK = (1n << 51n) - 1n;

/**
 * BV 号换算成 aid（历史库的身份）；格式不对返回 0。
 * 页面和旧记录不一定带 aid，为此再请求一次接口既慢又可能失败，而换算是确定的。
 */
export function bvidToAid(bvid: string): number {
  if (!/^BV1[A-Za-z0-9]{9}$/.test(bvid)) return 0;
  const chars = [...bvid];
  [chars[3], chars[9]] = [chars[9], chars[3]];
  [chars[4], chars[7]] = [chars[7], chars[4]];
  let value = 0n;
  for (const char of chars.slice(3)) {
    const digit = ALPHABET.indexOf(char);
    if (digit < 0) return 0;
    value = value * 58n + BigInt(digit);
  }
  return Number((value & MASK) ^ XOR);
}

/**
 * 把本机记录换成历史库条目；time 为毫秒。
 * 番剧和课程在 B站 历史里用的是另一套身份，猜错会多出一条重复内容，所以只由 B站 同步写入。
 */
export function localItem(record: VideoRecord, time = historyTime(record)): HistoryItem | null {
  if (record.site === 'youtube' || /\/(bangumi|cheese)\//.test(record.url)) return null;
  return normalizeItem({
    id: bvidToAid(record.bvid),
    business: 'archive',
    bvid: record.bvid,
    cid: record.cid,
    title: record.title,
    tag_name: record.category,
    cover: record.cover,
    view_at: Math.floor(time / 1000),
    author_name: record.owner,
    author_mid: record.ownerMid,
    progress: record.history?.finished ? -1 : record.history?.position,
    duration: record.duration,
    is_fav: record.actions.favorite === true,
  });
}

/**
 * 1.3.0 之前的 B站 观看只存在 VideoRecord 里，把它们并入历史库，否则完整导出会少这一部分。
 * 半小时内已有记录的算同一次观看，不再添加；用户移除过的不带回来。
 */
export async function backfillHistory(db: Pick<HistoryDb, 'events' | 'merge'>, records: VideoRecord[]): Promise<number> {
  const known = new Map<string, number[]>();
  for (const event of await db.events()) {
    const times = known.get(event.content_key);
    if (times) times.push(event.view_at);
    else known.set(event.content_key, [event.view_at]);
  }
  const missing = records
    .filter((record) => !record.history?.hidden)
    .map((record) => localItem(record))
    .filter((item): item is HistoryItem => item !== null)
    .filter((item) => !known.get(contentKeyOf(item))?.some((time) => Math.abs(time - item.view_at) < VIEWING_GAP_SECONDS));
  return (await db.merge(missing)).newEvents;
}
