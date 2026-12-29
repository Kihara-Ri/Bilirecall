import { BiliVaultError } from './errors';
import { inLibrary, interaction, historyTime, playbackUrl, videoUrlAt, type HistoryFilter } from './history';
import { buildEntries, filterEntries, groupViewings, KIND_LABELS, type HistoryEntry, type KindFilter } from './history-entries';
import type { HistoryEvent, StoredItem } from './history-db';
import type { PipelineResult } from './messages';
import { analysisFresh, notionFresh, notionMissing, notionUsable } from './pipeline';
import { safeTime } from './time';
import type { Settings, SubtitleSegment, VideoRecord } from './types';

/** 写入动作由后台实现：要走记录锁和现有流水线。 */
export interface AgentWriter {
  /** 在记录锁内读最新记录、修改、写回。 */
  update: (key: string, change: (record: VideoRecord) => void) => Promise<VideoRecord>;
  /** 为历史库里还没有记录的普通视频建一条，返回 key；其他类型返回 undefined。 */
  create: (contentKey: string) => Promise<string | undefined>;
  run: (key: string, step: 'subtitle' | 'notion') => Promise<PipelineResult>;
}
/** 等流水线的上限，要短于桥接进程的超时。 */
const WAIT_MS = 18_000;

/**
 * 给本机 AI Agent 的查询和少量写入。返回值直接进 Agent 的上下文，所以一律分页、只给用得上的字段，
 * 并且不碰设置里的密钥。工具的名称与参数说明在 mcp/server.mjs，两边要一起改。
 */
export interface AgentSources {
  records: () => Promise<VideoRecord[]>;
  items: () => Promise<StoredItem[]>;
  events: () => Promise<HistoryEvent[]>;
  settings: () => Promise<Settings>;
  /** 历史更新中断时的说明；结果可能不是最新的，要让 Agent 知道。 */
  notice: () => Promise<string | undefined>;
  write: AgentWriter;
}
type Args = Record<string, unknown>;

const PAGE_CHARS = 8000;
/** 字幕按约半分钟合成一行：逐句给时间戳会让上下文里一大半都是数字。 */
const LINE_SECONDS = 30;
const SNIPPETS = 3;

function text(args: Args, name: string): string {
  const value = args[name];
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new BiliVaultError(`${name} 要是文字`);
  return value.trim();
}
function whole(args: Args, name: string, fallback: number, min: number, max: number): number {
  const value = args[name];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) throw new BiliVaultError(`${name} 要是不小于 ${min} 的整数`);
  return Math.min(value, max);
}
function choice<T extends string>(args: Args, name: string, allowed: readonly T[], fallback: T): T {
  const value = text(args, name);
  if (!value) return fallback;
  if (!allowed.includes(value as T)) throw new BiliVaultError(`${name} 只能是 ${allowed.join('、')}`);
  return value as T;
}
function day(args: Args, name: string): string {
  const value = text(args, name);
  if (!value) return '';
  const date = new Date(`${value}T00:00:00`);
  // 2026-02-30 会被 Date 悄悄顺延成 3 月，所以还要核对日。
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(date.getTime()) || date.getDate() !== Number(value.slice(8)))
    throw new BiliVaultError(`${name} 要写成 2026-01-31 这样的日期`);
  return value;
}

/** 本机时区的「2026-01-31 09:05」；未知时间不编造。 */
function stamp(value: unknown): string | undefined {
  const time = safeTime(value);
  if (!time) return undefined;
  const date = new Date(time);
  const two = (part: number) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}
function clock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const two = (part: number) => String(part).padStart(2, '0');
  const hours = Math.floor(total / 3600);
  return `${hours ? `${hours}:` : ''}${two(Math.floor(total / 60) % 60)}:${two(total % 60)}`;
}
function page<T>(all: T[], args: Args, fallback: number, max: number) {
  const offset = whole(args, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
  const slice = all.slice(offset, offset + whole(args, 'limit', fallback, 1, max));
  const next = offset + slice.length;
  return { slice, info: { total: all.length, ...(next < all.length && slice.length ? { next_offset: next } : {}) } };
}
// 很早的记录可能缺字段；一条残缺的旧记录不能让整次查询失败。
const lines = (...parts: Array<string | string[] | undefined>): string[] =>
  parts.flatMap((part) => part ?? []).map((line) => line.trim()).filter(Boolean);
const noteLines = ({ userNotes: notes }: VideoRecord): string[] => lines(notes?.freeform, notes?.highlights, notes?.questions);
const summaryLines = ({ analysis }: VideoRecord): string[] => lines(analysis?.summary, analysis?.keyPoints, analysis?.outline);

function brief(record: VideoRecord) {
  return {
    id: record.key,
    title: record.title || record.bvid,
    owner: record.owner || undefined,
    site: record.site,
    url: playbackUrl(record),
    watched_at: stamp(historyTime(record)),
    duration: record.duration ? clock(record.duration) : undefined,
    has: {
      subtitle: Boolean(record.subtitle),
      summary: Boolean(record.analysis),
      notes: noteLines(record).length > 0,
    },
  };
}

interface Snippet {
  in: '笔记' | '摘要' | '字幕' | '简介';
  text: string;
  at?: string;
  url?: string;
}
/** 命中处前后各留一点，长段落不整段返回。 */
function around(source: string, term: string): string | null {
  const flat = source.replace(/\s+/g, ' ').trim();
  const index = flat.toLowerCase().indexOf(term);
  if (index < 0) return null;
  const start = Math.max(0, index - 60);
  const end = Math.min(flat.length, index + term.length + 90);
  return `${start ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`;
}
function snippets(record: VideoRecord, terms: string[]): Snippet[] {
  const found: Snippet[] = [];
  const prose: Array<[Snippet['in'], string[]]> = [
    ['笔记', noteLines(record)],
    ['摘要', summaryLines(record)],
    ['简介', [record.description ?? '']],
  ];
  for (const term of terms) {
    for (const [where, passages] of prose) {
      const hit = passages.map((line) => around(line, term)).find(Boolean);
      if (hit) found.push({ in: where, text: hit });
    }
    const segments = record.subtitle?.segments ?? [];
    const index = segments.findIndex((segment) => segment.content.toLowerCase().includes(term));
    if (index >= 0) {
      const nearby = segments.slice(Math.max(0, index - 1), index + 3);
      found.push({
        in: '字幕',
        text: nearby.map((segment) => segment.content).join(' '),
        at: clock(segments[index].from),
        url: videoUrlAt(record, segments[index].from),
      });
    }
  }
  const seen = new Set<string>();
  return found.filter(({ text: value }) => !seen.has(value) && seen.add(value)).slice(0, SNIPPETS);
}

/** 命中在标题、UP主、标签里的排最前，其次是自己写的笔记，再是摘要，最后才是字幕里提到。 */
function relevance(record: VideoRecord, terms: string[]): number {
  const layers = [
    lines(record.title, record.owner, record.bvid, record.tags),
    noteLines(record),
    summaryLines(record),
    [record.description ?? '', record.subtitle?.plainText ?? ''],
  ].map((parts) => parts.join('\n').toLowerCase());
  let score = 0;
  for (const term of terms) {
    const layer = layers.findIndex((part) => part.includes(term));
    if (layer < 0) return 0;
    score += layers.length - layer;
  }
  return score;
}

async function searchVideos(args: Args, sources: AgentSources) {
  const terms = text(args, 'query').toLowerCase().split(/\s+/).filter(Boolean);
  const records = (await sources.records()).filter(inLibrary);
  const recent = (a: VideoRecord, b: VideoRecord) => (historyTime(b) || b.createdAt) - (historyTime(a) || a.createdAt);
  const ranked = records
    .map((record) => ({ record, score: relevance(record, terms) }))
    .filter(({ score }) => !terms.length || score > 0)
    .sort((a, b) => b.score - a.score || recent(a.record, b.record));
  const { slice, info } = page(ranked, args, 10, 50);
  return { ...info, videos: slice.map(({ record }) => ({ ...brief(record), matches: terms.length ? snippets(record, terms) : undefined })) };
}

/** 合并后的字幕行：「[12:30 | 750s] 内容」，秒数可直接套进 jump_url。 */
export function transcriptLines(segments: SubtitleSegment[]): string[] {
  const merged: string[] = [];
  let start = 0;
  let parts: string[] = [];
  const flush = () => {
    if (parts.length) merged.push(`[${clock(start)} | ${Math.floor(start)}s] ${parts.join(' ')}`);
    parts = [];
  };
  for (const segment of segments) {
    if (parts.length && segment.from - start >= LINE_SECONDS) flush();
    if (!parts.length) start = segment.from;
    parts.push(segment.content.trim());
  }
  flush();
  return merged;
}
function transcriptPages(rows: string[]): string[] {
  const pages: string[] = [];
  let current = '';
  for (const line of rows) {
    if (current && current.length + line.length > PAGE_CHARS) {
      pages.push(current);
      current = '';
    }
    current += `${current ? '\n' : ''}${line}`;
  }
  if (current) pages.push(current);
  return pages;
}

/** 接受工具返回的 id、BV 号、YouTube 视频 ID 或整条链接。 */
function findRecord(records: VideoRecord[], id: string): { record?: VideoRecord; siblings: VideoRecord[] } {
  // 从历史里移除过、又没有收录的视频，对 Agent 也要当作不存在。
  const visible = records.filter((record) => inLibrary(record) || !record.history?.hidden);
  const exact = visible.find((record) => record.key === id);
  const video =
    exact?.bvid ?? /BV[0-9A-Za-z]{10}/.exec(id)?.[0] ?? /(?:[?&]v=|youtu\.be\/|\/shorts\/)([\w-]{11})/.exec(id)?.[1] ?? id;
  const parts = visible.filter((record) => record.bvid === video).sort((a, b) => a.page - b.page);
  const wanted = Number(/[?&]p=(\d+)/.exec(id)?.[1] ?? 0);
  const record = exact ?? parts.find((part) => part.page === wanted) ?? parts.find((part) => part.subtitle) ?? parts[0];
  return { record, siblings: parts.filter((part) => part !== record) };
}

async function getVideo(args: Args, sources: AgentSources) {
  const id = text(args, 'id');
  if (!id) throw new BiliVaultError('请给出 id，可以是搜索结果里的 id、BV 号或视频链接');
  const { record, siblings } = findRecord(await sources.records(), id);
  if (!record) throw new BiliVaultError('Recall 里没有这个视频的记录。只看过、没收录的视频请用 search_history 查');
  const { subtitle, analysis, userNotes } = record;
  const pages = subtitle ? transcriptPages(transcriptLines(subtitle.segments)) : [];
  const number = whole(args, 'transcript_page', 1, 1, Number.MAX_SAFE_INTEGER);
  if (pages.length && number > pages.length) throw new BiliVaultError(`字幕只有 ${pages.length} 页`);
  const { has: _has, ...basics } = brief(record);
  return {
    ...basics,
    in_library: inLibrary(record),
    published_at: stamp((record.pubdate ?? 0) * 1000),
    tags: record.tags?.length ? record.tags : undefined,
    other_parts: siblings.length ? siblings.map((part) => ({ id: part.key, part: part.page, title: part.title })) : undefined,
    notion_url: record.steps.notion.url,
    // 翻后面的字幕时不重复给前面已经看过的内容。
    ...(number === 1
      ? {
          // save_summary 要带上它，字幕在读和写之间换过就拒绝。
          subtitle_version: subtitle?.digest.slice(0, 12),
          description: record.description || undefined,
          notes: noteLines(record).length ? userNotes : undefined,
          summary: analysis
            ? {
                text: analysis.summary,
                key_points: analysis.keyPoints,
                outline: analysis.outline,
                written_by: `${analysis.provider} · ${analysis.model}`,
                outdated: analysisFresh(record) ? undefined : true,
              }
            : undefined,
        }
      : {}),
    transcript: pages.length
      ? {
          language: subtitle!.track.label || subtitle!.track.language,
          page: number,
          pages: pages.length,
          jump_url: videoUrlAt(record, 0).replace(/([?&]t=)0(s?)$/, '$1{seconds}$2'),
          text: pages[number - 1],
        }
      : null,
  };
}

const INTERACTIONS: Record<string, HistoryFilter> = { any: 'all', liked: 'liked', coined: 'coined', favorited: 'faved' };
function historyRow(entry: HistoryEntry) {
  const record = entry.record;
  return {
    id: record?.key ?? (entry.bvid || undefined),
    title: entry.title || '（没有标题）',
    owner: entry.owner || undefined,
    kind: entry.kind === 'archive' ? '视频' : entry.kind === 'article-list' ? '专栏' : KIND_LABELS[entry.kind],
    url: entry.href,
    watched_at: stamp(entry.time),
    duration: entry.duration ? clock(entry.duration) : undefined,
    progress: entry.finished ? '看完' : entry.position ? `看到 ${clock(entry.position)}` : undefined,
    liked: (record && interaction(record, 'like')) || undefined,
    coined: (record && interaction(record, 'coin')) || undefined,
    favorited: (record && interaction(record, 'favorite')) || undefined,
    in_library: record ? inLibrary(record) || undefined : undefined,
  };
}

async function searchHistory(args: Args, sources: AgentSources) {
  const kinds = ['all', ...Object.keys(KIND_LABELS)] as KindFilter[];
  const kind = choice(args, 'kind', kinds, 'all');
  const filter = INTERACTIONS[choice(args, 'interaction', Object.keys(INTERACTIONS), 'any')];
  const from = day(args, 'from');
  const to = day(args, 'to');
  if (args.every_viewing !== undefined && typeof args.every_viewing !== 'boolean') throw new BiliVaultError('every_viewing 要是 true 或 false');
  const terms = text(args, 'query').split(/\s+/).filter(Boolean);
  const [items, records] = await Promise.all([sources.items(), sources.records()]);
  const viewings = args.every_viewing ? groupViewings(await sources.events()) : undefined;
  let entries = filterEntries(buildEntries(items, records, viewings), { filter, kind, text: terms[0] ?? '', from, to });
  for (const term of terms.slice(1)) entries = filterEntries(entries, { filter, kind, text: term, from, to });
  const { slice, info } = page(entries, args, 30, 100);
  return { ...info, notice: await sources.notice(), entries: slice.map(historyRow) };
}

async function listPending(args: Args, sources: AgentSources) {
  const [records, settings] = await Promise.all([sources.records(), sources.settings()]);
  const pending = records.filter(inLibrary).flatMap((record) => {
    const missing = [
      ...(record.subtitle ? [] : ['subtitle']),
      // 没配置 AI 时也列出来：缺摘要的事实与由谁来写无关。
      ...(analysisFresh(record) ? [] : [record.analysis ? 'summary_outdated' : 'summary']),
      ...(notionUsable(settings) && !notionFresh(record) ? ['notion'] : []),
    ];
    const errors = Object.fromEntries(
      (['subtitle', 'analysis', 'notion'] as const)
        .filter((step) => record.steps[step].state === 'error')
        .map((step) => [step, record.steps[step].error ?? '没有返回原因']),
    );
    if (!missing.length && !Object.keys(errors).length) return [];
    return [{ record, missing, errors }];
  });
  pending.sort((a, b) => b.record.updatedAt - a.record.updatedAt);
  const { slice, info } = page(pending, args, 20, 100);
  return {
    ...info,
    videos: slice.map(({ record, missing, errors }) => ({
      ...brief(record),
      missing,
      errors: Object.keys(errors).length ? errors : undefined,
    })),
  };
}

async function writable(args: Args, sources: AgentSources) {
  if (!(await sources.settings()).agent.write)
    throw new BiliVaultError('用户没有允许 AI 修改。需要时请用户在 Recall 设置里打开「允许 AI 修改」');
  const id = text(args, 'id');
  if (!id) throw new BiliVaultError('请给出 id，可以是搜索结果里的 id、BV 号或视频链接');
  return { id, record: findRecord(await sources.records(), id).record };
}
async function existing(args: Args, sources: AgentSources): Promise<VideoRecord> {
  const { record } = await writable(args, sources);
  if (!record) throw new BiliVaultError('Recall 里没有这个视频的记录，请先用 collect 收录');
  return record;
}
/** 流水线可能比一次调用久；超时不代表失败，告诉 Agent 稍后再查。 */
async function settle(run: Promise<PipelineResult>): Promise<PipelineResult | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), WAIT_MS);
  });
  try {
    return await Promise.race([run, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function collect(args: Args, sources: AgentSources) {
  const found = await writable(args, sources);
  let { record } = found;
  if (!record) {
    const video = /BV[0-9A-Za-z]{10}/.exec(found.id)?.[0] ?? found.id;
    const item = (await sources.items()).find((entry) => entry.business === 'archive' && entry.bvid === video);
    const key = item ? await sources.write.create(item.content_key) : undefined;
    if (!key) throw new BiliVaultError('观看历史里没有这个普通视频。collect 只能收录看过的 B站 视频，直播、专栏、番剧不行');
    record = (await sources.records()).find((entry) => entry.key === key);
    if (!record) throw new BiliVaultError('没能建立记录，请再试一次');
  }
  const saved = await sources.write.update(record.key, (latest) => {
    latest.library = { saved: true };
  });
  const basics = { id: saved.key, title: saved.title, collected: true };
  if (saved.subtitle) return { ...basics, subtitle: '已有' };
  const result = await settle(sources.write.run(saved.key, 'subtitle'));
  if (!result) return { ...basics, subtitle: '还在抓取，稍后用 get_video 查看' };
  const failed = result.steps.find((step) => step.state === 'error');
  return { ...basics, subtitle: failed ? `没抓到：${failed.error}` : '已抓到' };
}

function strings(args: Args, name: string): string[] {
  const value = args[name];
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 50 || value.some((line) => typeof line !== 'string'))
    throw new BiliVaultError(`${name} 要是不超过 50 条的文字列表`);
  return (value as string[]).map((line) => line.trim()).filter(Boolean);
}

async function saveSummary(args: Args, sources: AgentSources) {
  const record = await existing(args, sources);
  const summary = text(args, 'summary');
  const version = text(args, 'subtitle_version');
  const outline = strings(args, 'outline');
  const keyPoints = strings(args, 'key_points');
  const model = text(args, 'model') || '未说明型号';
  if (!summary) throw new BiliVaultError('summary 不能为空');
  if (summary.length > 8000 || [...outline, ...keyPoints].join('').length > 16000) throw new BiliVaultError('摘要太长，请压缩后再保存');
  if (args.replace !== undefined && typeof args.replace !== 'boolean') throw new BiliVaultError('replace 要是 true 或 false');
  const saved = await sources.write.update(record.key, (latest) => {
    // 在锁内核对：读和写之间字幕或摘要都可能变过。
    if (!latest.subtitle) throw new BiliVaultError('这个视频没有字幕，不能保存摘要');
    if (!version || !latest.subtitle.digest.startsWith(version) || version.length < 12)
      throw new BiliVaultError('subtitle_version 与当前字幕不一致，请重新用 get_video 读取后再总结');
    if (latest.analysis && analysisFresh(latest) && args.replace !== true)
      throw new BiliVaultError('已经有摘要了。用户明确要求覆盖时，带上 replace: true');
    latest.analysis = {
      summary, outline, keyPoints, provider: 'AI Agent', model: model.slice(0, 80),
      createdAt: Date.now(), subtitleDigest: latest.subtitle.digest,
    };
    latest.steps = { ...latest.steps, analysis: { state: 'ok', at: Date.now() } };
    latest.library = { saved: true };
  });
  return { id: saved.key, title: saved.title, saved: true };
}

async function addNote(args: Args, sources: AgentSources) {
  const record = await existing(args, sources);
  const note = text(args, 'text');
  if (!note) throw new BiliVaultError('text 不能为空');
  if (note.length > 4000) throw new BiliVaultError('一次最多记 4000 字');
  // 带上来源和日期，用户回看时分得清哪些不是自己敲的。
  const line = `（AI 记录 ${stamp(Date.now())!.slice(0, 10)}）${note}`;
  let added = false;
  const saved = await sources.write.update(record.key, (latest) => {
    const before = latest.userNotes?.freeform ?? '';
    // 超时重试时不重复记。
    if (before.includes(line)) return;
    latest.userNotes = {
      highlights: latest.userNotes?.highlights ?? [],
      questions: latest.userNotes?.questions ?? [],
      freeform: before.trim() ? `${before}\n${line}` : line,
    };
    latest.library = { saved: true };
    added = true;
  });
  return { id: saved.key, title: saved.title, added, ...(added ? {} : { reason: '同样的内容已经记过' }) };
}

async function writeNotion(args: Args, sources: AgentSources) {
  const record = await existing(args, sources);
  const settings = await sources.settings();
  if (!notionUsable(settings)) throw new BiliVaultError(`不能写入 Notion：${notionMissing(settings.notion)}`);
  const basics = { id: record.key, title: record.title };
  const result = await settle(sources.write.run(record.key, 'notion'));
  if (!result) return { ...basics, state: '还在写入，稍后用 get_video 查看 notion_url，不要马上重试' };
  const failed = result.steps.find((step) => step.state !== 'ok');
  if (failed) throw new BiliVaultError(failed.error ?? failed.reason ?? '没有写入');
  const latest = (await sources.records()).find((entry) => entry.key === record.key);
  return { ...basics, written: true, notion_url: latest?.steps.notion.url };
}

const TOOLS: Record<string, (args: Args, sources: AgentSources) => Promise<unknown>> = {
  search_videos: searchVideos,
  get_video: getVideo,
  search_history: searchHistory,
  list_pending: listPending,
  collect: collect,
  save_summary: saveSummary,
  add_note: addNote,
  write_notion: writeNotion,
};

export async function runAgentTool(name: unknown, args: unknown, sources: AgentSources): Promise<unknown> {
  const tool = typeof name === 'string' && Object.hasOwn(TOOLS, name) ? TOOLS[name] : undefined;
  if (!tool) throw new BiliVaultError('Recall 不认识这个工具，扩展和连接程序的版本可能不一致');
  if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) throw new BiliVaultError('参数格式不对');
  return tool((args ?? {}) as Args, sources);
}
