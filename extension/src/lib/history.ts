import type { VideoRecord } from './types';
import { hasPlayback } from './archive';
import { hasAnyAction } from './events';
import { safeTime } from './time';

export type HistoryFilter = 'all' | 'liked' | 'coined' | 'faved';

/**
 * 返回真实观看时间；旧导入占位时间不能用作观看证据，坏时间戳一律当 0。
 * YouTube 记录例外：`watched.lastAt` 来自站点列表的「N 天前看过」断言（不是本地播放上报），
 * 不需要 hasPlayback 门。相对时间解析失败时时间为 0——记录会进「无观看时间」组而不是消失，
 * 但绝不能拿同步时间冒充观看时间（B站 版本修过的那类 bug）。
 */
export function historyTime(record: VideoRecord): number {
  return Math.max(
    safeTime(record.history?.watchedAt),
    hasPlayback(record.watched) || record.site === 'youtube' ? safeTime(record.watched.lastAt) : 0,
  );
}

/**
 * UP主主页（三处视图共用）：B站 用 ownerMid 拼空间主页；YouTube 用页面捕获的频道 URL。
 * 旧记录可能没有 ownerUrl——退化为 YouTube 站内搜索，保证 UP主 名**始终可点击**，
 * 下一次页面捕获 / 历史同步会用真实频道页覆盖（applyInfo / applyYouTubeHistoryItem 均只加不减）。
 */
export function ownerHomeUrl(record: VideoRecord): string | undefined {
  if (record.site === 'youtube') {
    if (record.ownerUrl) return record.ownerUrl;
    return record.owner ? `https://www.youtube.com/results?search_query=${encodeURIComponent(record.owner)}` : undefined;
  }
  return record.ownerMid ? `https://space.bilibili.com/${record.ownerMid}` : undefined;
}

/** 悬停标题如实反映目标：有频道页说「打开频道」，退化为搜索就说「搜索」。 */
export function ownerLinkTitle(record: VideoRecord): string {
  const name = record.owner || '未知 UP主';
  if (record.site === 'youtube') {
    return record.ownerUrl ? `打开 ${name} 的 YouTube 频道` : `在 YouTube 搜索「${name}」`;
  }
  return `打开 ${name} 的 B站 主页`;
}

/** false 只用于经过 API 确认的否定状态；页面或列表观察到的正值仍有效。 */
export function interaction(record: VideoRecord, kind: 'like' | 'coin' | 'favorite'): boolean | null {
  if (record.actions[kind]) return true;
  return record.relation?.source === 'api' && !record.relation.error ? false : null;
}

/** 兼容旧知识数据，但新导入显式 saved=false，不因互动补全自动触发处理。 */
export function inLibrary(record: VideoRecord): boolean {
  const notes = record.userNotes;
  return (
    record.library?.saved ??
    Boolean(
      hasAnyAction(record.actions) ||
        record.subtitle ||
        record.analysis ||
        record.steps?.notion?.pageId ||
        notes?.freeform ||
        notes?.highlights?.length ||
        notes?.questions?.length,
    )
  );
}

/** 按本地日历日分组，避免夏令时用固定24小时减法跨错日期。 */
export function historyGroups(
  records: VideoRecord[],
  filter: HistoryFilter,
  query = '',
  now = Date.now(),
): Array<{ label: string; records: VideoRecord[] }> {
  const day = (value: number) => {
    const time = safeTime(value);
    return time ? new Date(time).toLocaleDateString('zh-CN') : '无观看时间';
  };
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const groups = new Map<string, VideoRecord[]>();
  const needle = query.trim().toLowerCase();
  for (const record of [...records].sort((a, b) => historyTime(b) - historyTime(a))) {
    if (record.history?.hidden) continue;
    if (needle && !`${record.title}\n${record.owner}`.toLowerCase().includes(needle)) continue;
    const time = historyTime(record);
    // 无观看时间的历史导入（B站 历史 / YouTube 历史）仍要显示，归入「无观看时间」组。
    const origins = record.archive?.origins ?? [];
    if (filter === 'all' && !time && !origins.includes('history') && !origins.includes('yt-history')) continue;
    if (
      filter !== 'all' &&
      interaction(record, filter === 'liked' ? 'like' : filter === 'coined' ? 'coin' : 'favorite') !== true
    )
      continue;
    const date = day(time);
    const label = !time ? '无观看时间' : date === day(now) ? '今天' : date === day(yesterday.getTime()) ? '昨天' : date;
    groups.set(label, [...(groups.get(label) ?? []), record]);
  }
  return [...groups].map(([label, records]) => ({ label, records }));
}

/** 只使用确切位置恢复播放；累计观看时长不能作为当前位置。 */
export function playbackUrl(record: VideoRecord): string {
  // youtube 记录没有分 P 与 B站 t= 参数的语义，直接回 watch 页（bvid 槽位存的是 videoId）。
  if (record.site === 'youtube') return `https://www.youtube.com/watch?v=${encodeURIComponent(record.bvid)}`;
  const url = new URL(`https://www.bilibili.com/video/${encodeURIComponent(record.bvid)}/`);
  if (record.page > 1) url.searchParams.set('p', String(record.page));
  if (record.history?.position && !record.history.finished)
    url.searchParams.set('t', String(Math.floor(record.history.position)));
  return url.href;
}

/** 紧凑时长格式。 */
export function durationLabel(seconds: number): string {
  const n = Math.max(0, Math.floor(seconds || 0));
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`;
}
