import {
  eventIdOf,
  normalizeItem,
  type HistoryBackup,
  type HistoryDb,
  type HistoryItem,
  type HistoryTombstone,
} from './history-db';
import { historyTime } from './history';
import { safeTime } from './time';
import type { VideoRecord } from './types';
import type { YouTubeHistoryVideo } from './youtube';

/**
 * 历史备份的读写。格式与「Bilibili 无限历史记录」的 formatVersion 2 相同（history / historyEvents /
 * historyTombstones），额外多一段 youtubeHistory；两边都会忽略自己不认识的字段。
 */
export const BACKUP_FORMAT = 2;

export interface ParsedBackup {
  /** history 与 historyEvents 合并去重后的全部观看。 */
  viewings: HistoryItem[];
  observedAt: Map<string, number>;
  tombstones: HistoryTombstone[];
  youtube: YouTubeHistoryVideo[];
  /** 缺少身份或时间而读不了的条数；要如实告诉用户，不能悄悄丢掉。 */
  invalid: number;
}

export interface ImportResult {
  newItems: number;
  newEvents: number;
  existing: number;
  skipped: number;
  invalid: number;
}

function parseTombstone(raw: any): HistoryTombstone | null {
  const scope = raw?.scope;
  const key = String(raw?.content_key ?? '');
  const through = safeTime(raw?.deleted_through_view_at);
  if ((scope !== 'event' && scope !== 'content') || !/^[a-z-]+:\d+$/.test(key)) return null;
  const event = scope === 'event' ? String(raw.event_id ?? '') : undefined;
  if (event !== undefined && !event.startsWith(`${key}:`)) return null;
  return {
    tombstone_id: event ? `event:${event}` : `content:${key}`,
    scope,
    content_key: key,
    ...(event ? { event_id: event } : {}),
    deleted_through_view_at: through,
    deleted_at: safeTime(raw.deleted_at),
    source: 'import',
  };
}

function parseYouTube(raw: any): YouTubeHistoryVideo | null {
  const videoId = String(raw?.videoId ?? '');
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return null;
  const ownerUrl = String(raw.ownerUrl ?? '');
  return {
    videoId,
    title: String(raw.title ?? ''),
    owner: String(raw.owner ?? ''),
    ownerUrl: /^https:\/\/(www\.)?youtube\.com\//.test(ownerUrl) ? ownerUrl : undefined,
    cover: String(raw.cover ?? ''),
    duration: Number(raw.duration) || 0,
    watchedAt: safeTime(raw.watchedAt) || undefined,
  } as YouTubeHistoryVideo;
}

/** 解析备份文本；认不出格式时抛出可以直接给用户看的错误。 */
export function parseBackup(content: string): ParsedBackup {
  let data: any;
  try {
    data = JSON.parse(content);
  } catch {
    throw new Error('文件不是有效的 JSON');
  }
  const history = Array.isArray(data) ? data : data?.history;
  const events = data?.historyEvents;
  if (!Array.isArray(history) && !Array.isArray(events)) throw new Error('文件里没有找到历史记录');
  const viewings = new Map<string, HistoryItem>();
  const observedAt = new Map<string, number>();
  let invalid = 0;
  // 先放逐次记录，再放最近状态：旧插件关掉「记录每次观看」后，最近几天只存在于 history 里。
  for (const raw of [...(Array.isArray(events) ? events : []), ...(Array.isArray(history) ? history : [])]) {
    const item = normalizeItem(raw);
    if (!item) {
      invalid += 1;
      continue;
    }
    const id = eventIdOf(item);
    viewings.set(id, item);
    const seen = safeTime(raw.observed_at);
    if (seen) observedAt.set(id, seen);
  }
  const list = <T>(value: unknown, parse: (raw: any) => T | null): T[] =>
    (Array.isArray(value) ? value : []).map(parse).filter((entry): entry is Awaited<T> & T => entry !== null);
  return {
    viewings: [...viewings.values()],
    observedAt,
    tombstones: list(data?.historyTombstones, parseTombstone),
    youtube: list(data?.youtubeHistory, parseYouTube),
    invalid,
  };
}

const BATCH = 2000;

/** 分批写入：单个大事务会让页面长时间没有反应，也没法显示进度。重复导入同一文件不会产生重复。 */
export async function importBackup(
  db: Pick<HistoryDb, 'merge' | 'applyTombstones'>,
  backup: ParsedBackup,
  onProgress: (done: number, total: number) => void = () => {},
): Promise<ImportResult> {
  const total = { newItems: 0, newEvents: 0, skipped: 0 };
  await db.applyTombstones(backup.tombstones);
  for (let start = 0; start < backup.viewings.length; start += BATCH) {
    const result = await db.merge(backup.viewings.slice(start, start + BATCH), backup.observedAt);
    total.newItems += result.newItems;
    total.newEvents += result.newEvents;
    total.skipped += result.skipped;
    onProgress(Math.min(start + BATCH, backup.viewings.length), backup.viewings.length);
  }
  return {
    ...total,
    existing: backup.viewings.length - total.newEvents - total.skipped,
    invalid: backup.invalid,
  };
}

/** 生成完整历史备份。与知识库导出不同：不看是否收录，所有观看都在里面。 */
export function buildHistoryBackup(backup: HistoryBackup, records: VideoRecord[] = [], now = Date.now()): string {
  const newestFirst = (a: { view_at: number }, b: { view_at: number }) => b.view_at - a.view_at;
  return JSON.stringify({
    formatVersion: BACKUP_FORMAT,
    exportedAt: new Date(now).toISOString(),
    exportedBy: 'Recall',
    history: [...backup.items].sort(newestFirst),
    historyEvents: [...backup.events].sort(newestFirst),
    historyTombstones: backup.tombstones,
    youtubeHistory: records
      .filter((record) => record.site === 'youtube' && !record.history?.hidden)
      .map((record) => ({
        videoId: record.bvid,
        title: record.title,
        owner: record.owner,
        ownerUrl: record.ownerUrl,
        cover: record.cover,
        duration: record.duration,
        watchedAt: historyTime(record) || undefined,
      })),
  });
}

/** 本地日期，用在文件名里（toISOString 在东八区凌晨会写成前一天）。 */
export function backupFilename(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `recall-history-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.json`;
}

