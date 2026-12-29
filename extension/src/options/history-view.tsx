import { Component, type ComponentChildren } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { durationLabel, inLibrary, interaction, ownerHomeUrl, ownerLinkTitle, type HistoryFilter } from '../lib/history';
import {
  buildEntries,
  filterEntries,
  groupByDay,
  groupViewings,
  KIND_LABELS,
  rangeDates,
  type DateRange,
  type HistoryEntry,
  type HistoryMode,
  type KindFilter,
} from '../lib/history-entries';
import type { HistoryDb, HistoryEvent, StoredItem } from '../lib/history-db';
import type { VideoRecord } from '../lib/types';
import type { HistorySyncStatus } from '../lib/history-sync';
import { sendToBackground } from '../lib/messages';
import { normalizeCoverUrl } from '../lib/media';
import { safeClock, safeIso, safeStamp } from '../lib/time';
import { Cover, LoadMore, RowMenu, type Ask } from './ui';
import { CoinIcon, FavoriteIcon, LikeIcon, SiteMark, YouTubeDislikeIcon, YouTubeLikeIcon } from '../lib/icons';

/** 站点 + UP主 名称行：名称可点击直接进入对方主页，后面接观看进度。 */
function OwnerLine({ entry, children }: { entry: HistoryEntry; children?: ComponentChildren }) {
  const site = entry.kind === 'youtube' ? 'youtube' : 'bilibili';
  const name = entry.owner || '未知 UP主';
  const home = entry.ownerUrl ?? (entry.record && ownerHomeUrl(entry.record));
  const label = entry.record ? ownerLinkTitle(entry.record) : `打开 ${name} 的 B站 主页`;
  return (
    <p>
      <SiteMark site={site} size={13} />
      {home ? (
        <a class="owner-link" data-site={site} href={home} target="_blank" rel="noreferrer" title={label} aria-label={label}>
          {name}
        </a>
      ) : (
        <span>{name}</span>
      )}
      {entry.kind !== 'archive' && entry.kind !== 'youtube' && <span class="kind-tag">{kindLabel(entry)}</span>}
      {children && <span class="meta-dot">·</span>}
      {children}
    </p>
  );
}

/**
 * 一条记录的数据坏了，也只牺牲这一行。以前渲染期抛一次错会让整棵视图停止更新 ——
 * 表现就是筛选按钮「点不动」，而且再也恢复不了。
 */
class RowGuard extends Component<{ children: ComponentChildren }, { failed: boolean }> {
  state = { failed: false };
  componentDidCatch(error: unknown) {
    console.warn('记录渲染失败，已跳过这一行', error);
    this.setState({ failed: true });
  }
  render() {
    if (this.state.failed) return <p class="quiet">这条记录的数据有问题，已跳过渲染。</p>;
    return this.props.children;
  }
}

const kindLabel = (entry: HistoryEntry): string =>
  entry.kind === 'archive' ? KIND_LABELS.video : entry.kind === 'article-list' ? '文集' : KIND_LABELS[entry.kind];

/** 直播、专栏没有进度概念，只写类型；视频类才谈「看到哪里」，不知道就不写。 */
function progressText(entry: HistoryEntry): string {
  if (entry.kind === 'live') return '看过直播';
  if (entry.kind === 'article' || entry.kind === 'article-list') return '读过';
  if (entry.finished) return '已看完';
  if (entry.position) return `已看到 ${durationLabel(entry.position)}`;
  return entry.record?.watched.completed ? '已看完' : '';
}

interface Props {
  db: Pick<HistoryDb, 'items' | 'events'>;
  records: VideoRecord[];
  refresh: () => Promise<void>;
  notify: (text: string, error?: boolean) => void;
  ask: Ask;
}

const PAGE = 40;
const RANGES: Record<DateRange, string> = { all: '全部时间', today: '今天', week: '近 7 天', month: '近 30 天', custom: '自选日期…' };
interface Conditions {
  filter: HistoryFilter;
  query: string;
  mode: HistoryMode;
  kind: KindFilter;
  range: DateRange;
  from: string;
  to: string;
}
const NO_CONDITIONS: Conditions = { filter: 'all', query: '', mode: 'content', kind: 'all', range: 'all', from: '', to: '' };
/** 切到别的页面再回来时视图会重建；条件留在这里，搜到一半不用重来。刷新页面即清空。 */
let remembered = NO_CONDITIONS;

/** 封面底部的进度条：0–1；没有可靠进度时不画，避免暗示「没看」。 */
function progressRatio(entry: HistoryEntry): number {
  if (entry.finished) return 1;
  return entry.duration > 0 && entry.position > 0 ? Math.min(1, entry.position / entry.duration) : 0;
}

/** 历史浏览与知识处理分离；更新状态轮询不会清空已经显示的本地列表。 */
export function HistoryView({ db, records, refresh, notify, ask }: Props) {
  const [conditions, setConditions] = useState<Conditions>(remembered);
  const { filter, query, mode, kind, range } = conditions;
  const { from, to } = range === 'custom' ? conditions : rangeDates(range);
  function narrow(patch: Partial<Conditions>) {
    remembered = { ...remembered, ...patch };
    setConditions(remembered);
  }
  const [items, setItems] = useState<StoredItem[]>([]);
  const [viewings, setViewings] = useState<HistoryEvent[][] | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const [status, setStatus] = useState<HistorySyncStatus | null>(null);
  const [requesting, setRequesting] = useState(false);
  const seenRevision = useRef<number | null>(null);
  // 逐次观看的数据量大得多，只在切到那个视图时才读。
  const wantsViewings = useRef(remembered.mode === 'viewing');
  const generation = useRef(0);
  async function reload() {
    const version = ++generation.current;
    try {
      const nextItems = await db.items();
      const nextViewings = wantsViewings.current ? groupViewings(await db.events()) : null;
      // 轮询与手动刷新会重叠：只认最后一次发起的读取，旧结果不能覆盖新列表。
      if (version !== generation.current) return;
      setItems(nextItems);
      setViewings(nextViewings);
    } catch (error) {
      notify(`读取历史失败：${error instanceof Error ? error.message : String(error)}`, true);
    }
    setLoaded(true);
  }
  async function refreshAll() {
    await Promise.all([refresh(), reload()]);
  }
  function switchMode(next: HistoryMode) {
    wantsViewings.current = next === 'viewing';
    narrow({ mode: next });
    void reload();
  }
  async function update(force: boolean) {
    setRequesting(true);
    const result = await sendToBackground<HistorySyncStatus>({ type: 'sync-bilibili', force });
    setRequesting(false);
    if (result.ok && result.data) setStatus(result.data);
    else notify(result.error ?? '更新失败，请重试', true);
    // 手动点「更新历史」时立刻重读一次，不用等下一次轮询的版本号比较。
    if (force) await refreshAll();
  }
  useEffect(() => {
    let active = true;
    void reload();
    void update(false);
    const timer = setInterval(
      () =>
        void (async () => {
          const result = await sendToBackground<{ status: HistorySyncStatus; revision: number }>({ type: 'history-poll' });
          if (!active || !result.ok || !result.data) return;
          setStatus(result.data.status);
          // 只有归档真的变了才重读记录：轮询本身必须便宜，否则越用越卡。
          if (seenRevision.current === result.data.revision) return;
          seenRevision.current = result.data.revision;
          await refreshAll();
        })(),
      2000,
    );
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);
  useEffect(() => setLimit(PAGE), [conditions]);
  const entries = useMemo(
    () => buildEntries(items, records, mode === 'viewing' ? (viewings ?? []) : undefined),
    [items, records, viewings, mode],
  );
  const matched = useMemo(
    () => filterEntries(entries, { filter, kind, text: query, from, to }),
    [entries, filter, kind, query, from, to],
  );
  const total = matched.length;
  const shown = useMemo(() => groupByDay(matched.slice(0, limit)), [matched, limit]);
  const narrowed = Boolean(query || from || to || kind !== 'all');
  const clearable = narrowed || filter !== 'all';
  const running = requesting || status?.state === 'running';
  const text =
    status?.state === 'error'
      ? status.error?.includes('登录') ? '请先登录 B站，再重试' : '历史更新失败，请重试'
      : status?.state === 'running'
        ? `${status.phase === 'history' ? '正在更新历史' : '历史已获取，正在补全互动'} · 已获取 ${status.count} 条`
        : status?.warnings.length
          ? '历史已更新，部分互动数据未更新'
          : status?.lastCompletedAt
            ? `上次更新于 ${safeStamp(status.lastCompletedAt)}`
            : '本地记录长期保留';
  async function action(type: 'collect-record' | 'hide-history', entry: HistoryEntry) {
    const single = type === 'hide-history' && mode === 'viewing' && entry.events && entry.contentKey;
    if (
      type === 'hide-history' &&
      !(await ask(
        single
          ? { title: '删除这次观看？', body: `「${entry.title}」的其他观看记录会保留。`, confirm: '删除' }
          : {
              title: '从本地历史移除？',
              body: `「${entry.title}」的全部观看记录会从这台电脑删除。不影响 B站历史和知识库；以后重新观看会再次出现。`,
              confirm: '移除',
            },
      ))
    )
      return;
    const result = await sendToBackground(
      single
        ? {
            type: 'remove-viewing',
            contentKey: entry.contentKey!,
            events: entry.events!.map(({ event_id, content_key, view_at }) => ({ event_id, content_key, view_at })),
          }
        : { type, key: entry.record?.key, contentKey: entry.contentKey },
    );
    notify(
      result.ok ? (type === 'collect-record' ? '已收录到知识库' : '已从本地历史移除') : (result.error ?? '操作失败'),
      !result.ok,
    );
    if (result.ok) await refreshAll();
  }
  return (
    <section aria-labelledby="history-title">
      <div class="page-heading">
        <div>
          <h1 id="history-title">历史记录</h1>
          <div class={`history-status ${status?.state === 'error' ? 'failed' : ''}`} role="status">
            <span>{text}</span>
            {status?.error?.includes('登录') && (
              <a href="https://www.bilibili.com/" target="_blank" rel="noreferrer">
                去登录
              </a>
            )}
            {(Boolean(status?.warnings.length) || status?.state === 'error') && (
              <details class="sync-details">
                <summary>详情</summary>
                <div>
                  {status?.error && <p>{status.error}</p>}
                  {status?.warnings.map((warning) => (
                    <p key={warning}>{warning}</p>
                  ))}
                </div>
              </details>
            )}
          </div>
        </div>
        <button disabled={running} onClick={() => void update(true)}>
          {running ? '更新中…' : status?.state === 'error' ? '重试更新' : '更新历史'}
        </button>
      </div>
      <div class="history-toolbar">
        <div class="history-search">
          <input
            type="search"
            aria-label="搜索历史"
            placeholder="搜索标题、UP主（按 / 开始）"
            value={query}
            onInput={(event) => narrow({ query: event.currentTarget.value })}
          />
          <select aria-label="类型" class={kind !== 'all' ? 'on' : ''} value={kind} onChange={(event) => narrow({ kind: event.currentTarget.value as KindFilter })}>
            <option value="all">全部类型</option>
            {Object.entries(KIND_LABELS).map(([value, label]) => (
              <option value={value} key={value}>
                {label}
              </option>
            ))}
          </select>
          <select aria-label="时间范围" class={range !== 'all' ? 'on' : ''} value={range} onChange={(event) => narrow({ range: event.currentTarget.value as DateRange })}>
            {Object.entries(RANGES).map(([value, label]) => (
              <option value={value} key={value}>
                {label}
              </option>
            ))}
          </select>
          <select
            aria-label="显示方式"
            title="同一内容相隔不到 30 分钟算一次观看"
            value={mode}
            onChange={(event) => switchMode(event.currentTarget.value as HistoryMode)}
          >
            <option value="content">每个内容一条</option>
            <option value="viewing">每次观看一条</option>
          </select>
        </div>
        {range === 'custom' && (
          <div class="history-dates">
            <input type="date" aria-label="开始日期" value={from} max={to || undefined} onInput={(event) => narrow({ from: event.currentTarget.value })} />
            <span>至</span>
            <input type="date" aria-label="结束日期" value={to} min={from || undefined} onInput={(event) => narrow({ to: event.currentTarget.value })} />
          </div>
        )}
        <div class="history-tools">
          <div class="history-filters" role="group" aria-label="互动筛选">
            {(
              [
                ['all', '全部'],
                ['liked', '点赞过'],
                ['coined', '投币过'],
                ['faved', '收藏过'],
              ] as const
            ).map(([value, label]) => (
              <button
                aria-pressed={filter === value}
                class={filter === value ? 'selected' : ''}
                onClick={() => narrow({ filter: value })}
                key={value}
              >
                {label}
              </button>
            ))}
          </div>
          <span class="history-total">共 {total.toLocaleString('zh-CN')} 条</span>
          {clearable && (
            <button class="text-button" onClick={() => narrow({ ...NO_CONDITIONS, mode })}>
              清除筛选
            </button>
          )}
        </div>
      </div>
      {filter !== 'all' && (
        <p class="quiet filter-note">
          显示最近确认的状态；未检查的记录不计入结果。{filter === 'coined' ? '投币状态仅覆盖本地已发现的视频。' : ''}
        </p>
      )}
      {shown.map((group) => (
        <section class="history-group" key={group.label}>
          <h2>
            {group.label}
            {group.hint && <span>{group.hint}</span>}
          </h2>
          <ul>
            {group.entries.map((entry) => {
              const { record, time } = entry;
              const ratio = progressRatio(entry);
              const saved = Boolean(record && inLibrary(record));
              return (
                <li class="history-row" key={entry.id}>
                  <RowGuard>
                  <time class="history-time" dateTime={safeIso(time)}>
                    {safeClock(time)}
                  </time>
                  <a
                    class="video-cover"
                    href={entry.href}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={`打开 ${entry.title}`}
                  >
                    <Cover src={normalizeCoverUrl(entry.cover)}>
                    {entry.duration > 0 && <span class="video-duration">{durationLabel(entry.duration)}</span>}
                      {ratio > 0 && (
                        <span class="cover-progress" aria-hidden="true">
                          <i style={{ width: `${ratio * 100}%` }} />
                        </span>
                      )}
                    </Cover>
                  </a>
                  <div class="history-info">
                    <a class="video-title" href={entry.href} target="_blank" rel="noreferrer">
                      {entry.title || entry.bvid || '无标题'}
                    </a>
                    <div class="history-meta">
                    <OwnerLine entry={entry}>{progressText(entry)}</OwnerLine>
                    {record && <div class="interaction-marks">
                      {interaction(record, 'like') === true && (
                        <span title={record.site === 'youtube' ? '已喜欢' : '已点赞'} aria-label={record.site === 'youtube' ? '已喜欢' : '已点赞'}>
                          {record.site === 'youtube' ? <YouTubeLikeIcon on size={16} /> : <LikeIcon on size={16} />}
                        </span>
                      )}
                      {record.actions.disliked && (
                        <span title="已点踩（YouTube）" aria-label="已点踩">
                          <YouTubeDislikeIcon on size={16} />
                        </span>
                      )}
                      {interaction(record, 'coin') === true && (
                        <span
                          title={`已投币 ${record.actions.coin} 枚`}
                          aria-label={`已投币 ${record.actions.coin} 枚`}
                        >
                          <CoinIcon on size={16} /> {record.actions.coin}
                        </span>
                      )}
                      {interaction(record, 'favorite') === true && (
                        <span title="已收藏" aria-label="已收藏">
                          <FavoriteIcon on size={16} />
                        </span>
                      )}
                    </div>}
                    </div>
                  </div>
                  <div class="row-actions">
                    {saved ? (
                      <a class="row-action saved" href={`viewer.html?key=${encodeURIComponent(record!.key)}`} target="_blank" rel="noreferrer" title="打开字幕、摘要和笔记">
                        已收录
                      </a>
                    ) : (
                      (record || (entry.kind === 'archive' && entry.bvid)) && (
                        <button class="row-action" aria-label="收录到知识库" title="收录到知识库" onClick={() => void action('collect-record', entry)}>
                          收录
                        </button>
                      )
                    )}
                    <RowMenu label={`更多操作：${entry.title}`}>
                      <button
                        onClick={() =>
                          void navigator.clipboard.writeText(entry.href).then(
                            () => notify('链接已复制'),
                            () => notify('复制失败，请重试', true),
                          )
                        }
                      >
                        复制链接
                      </button>
                      <button class="danger" onClick={() => void action('hide-history', entry)}>
                        {mode === 'viewing' && entry.events ? '删除这次观看' : '从本地历史移除'}
                      </button>
                    </RowMenu>
                  </div>
                  </RowGuard>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
      {!total && loaded && (
        <div class="empty">
          <h2>{narrowed ? '没有找到相关记录' : filter === 'all' ? '还没有观看记录' : '暂无已确认的记录'}</h2>
          <p>
            {narrowed
              ? '换个关键词、类型或日期试试。'
              : running
                ? '正在获取记录，稍后会自动显示。'
                : '更新历史后，能获取到的记录会显示在这里。'}
          </p>
          {clearable && <button onClick={() => narrow({ ...NO_CONDITIONS, mode })}>清除筛选</button>}
        </div>
      )}
      {total > limit && <LoadMore remaining={total - limit} limit={limit} more={() => setLimit((value) => value + PAGE)} />}
    </section>
  );
}
