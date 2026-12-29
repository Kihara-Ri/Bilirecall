import { historyTime, interaction, playbackUrl, type HistoryFilter } from './history';
import type { HistoryBusiness, HistoryEvent, HistoryItem, StoredItem } from './history-db';
import { safeTime } from './time';
import type { VideoRecord } from './types';

export type EntryKind = HistoryBusiness | 'youtube';
export type KindFilter = 'all' | 'video' | 'pgc' | 'live' | 'article' | 'cheese' | 'youtube';
/** content：每个内容一行；viewing：每次观看一行。 */
export type HistoryMode = 'content' | 'viewing';

/** 历史页的一行。把历史库条目与 VideoRecord（互动、知识库状态、YouTube）合成同一种形状。 */
export interface HistoryEntry {
  id: string;
  kind: EntryKind;
  bvid: string;
  title: string;
  owner: string;
  ownerUrl?: string;
  cover: string;
  duration: number;
  /** 观看时间（毫秒）；0 表示未知。 */
  time: number;
  position: number;
  finished: boolean;
  href: string;
  contentKey?: string;
  record?: VideoRecord;
  /** viewing 模式：这一次观看由哪些原始事件合并而来，删除时一起删。 */
  events?: Array<Pick<HistoryEvent, 'event_id' | 'content_key' | 'view_at'>>;
}

/**
 * 同一内容相隔不到 30 分钟的记录算同一次观看：B站 会随播放不断刷新 view_at，
 * 每次同步都会观察到一个新时间，直接逐条列出来会把一次观看显示成好几次。
 * 原始事件仍全部保留在历史库和备份里，这里只影响展示。
 */
export const VIEWING_GAP_SECONDS = 30 * 60;

export const KIND_LABELS: Record<Exclude<KindFilter, 'all'>, string> = {
  video: '视频',
  pgc: '番剧影视',
  live: '直播',
  article: '专栏',
  cheese: '课程',
  youtube: 'YouTube',
};

/** 把同一内容的事件按时间聚成「一次次观看」，由近到远。 */
export function groupViewings(events: HistoryEvent[]): HistoryEvent[][] {
  const byContent = new Map<string, HistoryEvent[]>();
  for (const event of events) {
    const list = byContent.get(event.content_key);
    if (list) list.push(event);
    else byContent.set(event.content_key, [event]);
  }
  const viewings: HistoryEvent[][] = [];
  for (const list of byContent.values()) {
    list.sort((a, b) => b.view_at - a.view_at);
    let current = [list[0]];
    for (const event of list.slice(1)) {
      if (current[current.length - 1].view_at - event.view_at < VIEWING_GAP_SECONDS) current.push(event);
      else {
        viewings.push(current);
        current = [event];
      }
    }
    viewings.push(current);
  }
  return viewings;
}

/** 历史库条目的打开地址。接口只给一部分条目带 uri，其余按类型拼。 */
export function itemUrl(item: HistoryItem): string {
  if (item.business === 'archive' && item.bvid) {
    const url = new URL(`https://www.bilibili.com/video/${item.bvid}/`);
    if (item.progress > 0) url.searchParams.set('t', String(item.progress));
    return url.href;
  }
  if (item.uri) return item.uri;
  if (item.business === 'live') return `https://live.bilibili.com/${item.id}`;
  if (item.business === 'article') return `https://www.bilibili.com/read/cv${item.id}`;
  if (item.business === 'article-list') return `https://www.bilibili.com/read/readlist/rl${item.id}`;
  return 'https://www.bilibili.com/history';
}

function fromItem(item: HistoryItem & { content_key: string }, id: string, record?: VideoRecord): HistoryEntry {
  return {
    id,
    kind: item.business,
    bvid: item.bvid,
    // 刚打开页面时标题可能还没拿到，用本机记录补上。
    title: item.title || record?.title || '',
    owner: item.author_name || record?.owner || '',
    ownerUrl: item.author_mid ? `https://space.bilibili.com/${item.author_mid}` : undefined,
    cover: item.cover,
    duration: item.duration,
    time: item.view_at * 1000,
    position: Math.max(0, item.progress),
    finished: item.progress === -1,
    href: itemUrl(item),
    contentKey: item.content_key,
    record,
  };
}

function fromRecord(record: VideoRecord): HistoryEntry {
  return {
    id: record.key,
    kind: record.site === 'youtube' ? 'youtube' : 'archive',
    bvid: record.bvid,
    title: record.title,
    owner: record.owner,
    cover: record.cover ?? '',
    duration: record.duration ?? 0,
    time: historyTime(record),
    position: record.history?.position ?? 0,
    finished: record.history?.finished ?? record.watched?.completed ?? false,
    href: playbackUrl(record),
    record,
  };
}

/** 合成历史页的数据，由近到远。viewings 只在 viewing 模式需要。 */
export function buildEntries(items: StoredItem[], records: VideoRecord[], viewings?: HistoryEvent[][]): HistoryEntry[] {
  const byBvid = new Map<string, VideoRecord[]>();
  for (const record of records) {
    if (record.site === 'youtube') continue;
    const list = byBvid.get(record.bvid);
    if (list) list.push(record);
    else byBvid.set(record.bvid, [record]);
  }
  // 多 P 视频在 B站 历史里只有一条，本地可能有好几个分 P 的记录：优先取 cid 相同的那条。
  const recordOf = (item: HistoryItem) => {
    const list = item.bvid ? byBvid.get(item.bvid) : undefined;
    return list?.find((record) => record.cid === item.cid) ?? list?.[0];
  };
  const covered = new Set<string>();
  const entries: HistoryEntry[] = [];
  for (const item of items) if (item.bvid) covered.add(item.bvid);
  if (viewings) {
    for (const group of viewings) {
      const entry = fromItem(group[0], group[0].event_id, recordOf(group[0]));
      entries.push({ ...entry, events: group });
    }
  } else {
    for (const item of items) {
      const record = recordOf(item);
      const hidden = record?.history?.hidden && item.view_at * 1000 <= safeTime(record.history.watchedAt);
      if (hidden) continue;
      const entry = fromItem(item, item.content_key, record);
      // 刚在本机看过、还没等到下一次同步：用本机记录的时间和位置，免得最新的观看排在后面。
      const local = safeTime(record?.history?.watchedAt);
      if (record && !record.history?.hidden && local > entry.time) {
        entry.time = local;
        entry.position = record.history?.position ?? 0;
        entry.finished = record.history?.finished ?? false;
        entry.href = playbackUrl(record);
      }
      entries.push(entry);
    }
  }
  for (const record of records) {
    if (record.history?.hidden) continue;
    if (record.site !== 'youtube' && covered.has(record.bvid)) continue;
    entries.push(fromRecord(record));
  }
  return entries.sort((a, b) => b.time - a.time || (a.id < b.id ? -1 : 1));
}

export interface EntryQuery {
  filter: HistoryFilter;
  kind: KindFilter;
  text: string;
  /** 本地日期 yyyy-mm-dd，含首尾两天；空串表示不限。 */
  from: string;
  to: string;
}

function matchesKind(kind: EntryKind, filter: KindFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'video') return kind === 'archive';
  if (filter === 'article') return kind === 'article' || kind === 'article-list';
  return kind === filter;
}

export function filterEntries(entries: HistoryEntry[], query: EntryQuery): HistoryEntry[] {
  const needle = query.text.trim().toLowerCase();
  const start = query.from ? new Date(`${query.from}T00:00:00`).getTime() : 0;
  let end = Infinity;
  if (query.to) {
    const next = new Date(`${query.to}T00:00:00`);
    next.setDate(next.getDate() + 1);
    end = next.getTime();
  }
  const dated = Boolean(query.from || query.to);
  return entries.filter((entry) => {
    if (!matchesKind(entry.kind, query.kind)) return false;
    if (dated && (!entry.time || entry.time < start || entry.time >= end)) return false;
    if (needle && !`${entry.title}\n${entry.owner}\n${entry.bvid}`.toLowerCase().includes(needle)) return false;
    if (query.filter !== 'all') {
      const action = query.filter === 'liked' ? 'like' : query.filter === 'coined' ? 'coin' : 'favorite';
      return Boolean(entry.record) && interaction(entry.record!, action) === true;
    }
    // 仅点赞 / 收藏而没有观看证据的条目不混进普通历史。
    const origins = entry.record?.archive?.origins ?? [];
    return Boolean(entry.time || entry.contentKey || origins.includes('history') || origins.includes('yt-history'));
  });
}

/** 按本地日历日分组；只处理要显示的那一段，不为上万条都算一遍日期。 */
export type DateRange = 'all' | 'today' | 'week' | 'month' | 'custom';

/** 快捷时间范围换成日期筛选用的起止日；「近 7 天」含今天。 */
export function rangeDates(range: DateRange, now = Date.now()): { from: string; to: string } {
  if (range === 'all' || range === 'custom') return { from: '', to: '' };
  const start = new Date(now);
  start.setDate(start.getDate() - (range === 'today' ? 0 : range === 'week' ? 6 : 29));
  const pad = (value: number) => String(value).padStart(2, '0');
  return { from: `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}`, to: '' };
}

/** 分组标题旁的日期说明：今年省略年份，带上星期方便回忆。 */
function dayText(time: number, now: number): string {
  const date = new Date(time);
  const year = date.getFullYear() === new Date(now).getFullYear() ? '' : `${date.getFullYear()}年`;
  return `${year}${date.getMonth() + 1}月${date.getDate()}日 周${'日一二三四五六'[date.getDay()]}`;
}

export function groupByDay(
  entries: HistoryEntry[],
  now = Date.now(),
): Array<{ label: string; hint: string; entries: HistoryEntry[] }> {
  const day = (value: number) => new Date(value).toLocaleDateString('zh-CN');
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const groups = new Map<string, { hint: string; entries: HistoryEntry[] }>();
  for (const entry of entries) {
    const date = entry.time ? day(entry.time) : '';
    const label = !date ? '无观看时间' : date === day(now) ? '今天' : date === day(yesterday.getTime()) ? '昨天' : dayText(entry.time, now);
    const list = groups.get(label);
    if (list) list.entries.push(entry);
    else groups.set(label, { hint: label === '今天' || label === '昨天' ? dayText(entry.time, now) : '', entries: [entry] });
  }
  return [...groups].map(([label, group]) => ({ label, ...group }));
}
