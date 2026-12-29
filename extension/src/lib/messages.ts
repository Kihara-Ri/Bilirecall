import type { AiConnection } from './ai-connection';
import type { DeepPartial, Settings, UserNotes, VideoRecord } from './types';
import type { ActionSignal } from './events';
import type { YouTubeHistoryVideo } from './youtube';

export type SiteName = 'bilibili' | 'youtube';

export interface PageTrack {
  id: string;
  language: string;
  label: string;
  url: string;
  endpoint: string;
  source: 'page' | 'player-wbi' | 'proto' | 'youtube';
  isAI: boolean;
}

/**
 * 视频身份。`site` 是判别字段：
 *  - bilibili：bvid + aid/cid（与旧消息形状兼容，`site` 缺省时按 bilibili 处理）；
 *  - youtube：videoId（11 位）。
 */
export interface PageIdentity {
  site?: SiteName;
  /** bilibili：BV 号。 */
  bvid?: string;
  aid?: number;
  cid?: number;
  page?: number;
  /** youtube：11 位视频 ID。 */
  videoId?: string;
}

export interface PageSnapshotPayload {
  identity: PageIdentity;
  tracks: PageTrack[];
  needLoginSubtitle: boolean;
  endpoint: string;
  title?: string;
  /** YouTube：播放器 audioTracks 指定的默认字幕轨（原生语言），auto 语言时优先选它。 */
  defaultTrackId?: string;
  url: string;
  at: number;
}

/** YouTube 页面自身渲染的互动状态（frameworkUpdates 的 likeStatusEntity）。 */
export interface PageActionsPayload {
  videoId: string;
  likeStatus: 'LIKE' | 'DISLIKE' | 'INDIFFERENT';
  at: number;
}

/** YouTube「显示转录稿」面板的续传参数，以及发起该请求所需的页面客户端上下文。 */
export interface PageTranscriptPayload {
  videoId: string;
  params: string;
  /** ytcfg 的 VISITOR_DATA（长版会话令牌）；面板请求以 x-goog-visitor-id 头携带它。 */
  visitorData?: string;
  clientVersion?: string;
  hl?: string;
  gl?: string;
  at: number;
}

/** 每次网络响应独立编号；桥重放不得增加一致性读取次数。 */
export interface PanelTranscript {
  videoId: string;
  requestId: string;
  body: string;
  /**
   * 捕获来源：`transcript` = 转录稿面板的 get_transcript 响应（transcriptSegmentRenderer 结构）；
   * `timedtext` = 播放器 CC 字幕的 timedtext 响应（json3 结构）。两者解析方式不同，
   * 缺省按 transcript 处理（旧消息兼容）。
   */
  kind?: 'transcript' | 'timedtext';
}

export type TabRequest = { type: 'page-read-transcripts'; videoId: string } | PageFetchTranscriptRequest;
export type PanelTranscriptResponse = { ok: true; captures: PanelTranscript[] } | { ok: false; error: string };

export interface PageFetchTranscriptRequest {
  type: 'page-fetch-transcript';
  videoId: string;
  params: string;
  visitorData?: string;
  clientVersion?: string;
  hl?: string;
  gl?: string;
}

export type TabResponse = { ok: true; text: string } | { ok: false; error: string };

export interface WatchPayload {
  identity: PageIdentity;
  url: string;
  secondsWatched: number;
  /** 当前播放位置，与累计/最大观看位置分开，允许回看时回退。 */
  position?: number;
  progressRatio: number;
  completed: boolean;
  at: number;
  /** 1 on the first heartbeat of a page load, otherwise omitted. */
  visits?: number;
}

export interface PageVideoPayload {
  identity: PageIdentity;
  title: string;
  owner: string;
  ownerMid?: number;
  /** YouTube：频道主页 URL（https + youtube.com 自家域），历史页里「UP主名可点击」用。 */
  ownerUrl?: string;
  cover?: string;
  category?: string;
  duration?: number;
  pubdate?: number;
  description?: string;
  url: string;
  at: number;
}

export type ContentMessage =
  | { type: 'page-snapshot'; payload: PageSnapshotPayload }
  | { type: 'page-video'; payload: PageVideoPayload }
  | { type: 'page-transcript'; payload: PageTranscriptPayload }
  | { type: 'page-actions'; payload: PageActionsPayload }
  | { type: 'action'; payload: ActionSignal }
  | { type: 'watch'; payload: WatchPayload };

export type RuntimeRequest =
  | { type: 'get-current'; tabId?: number }
  | { type: 'get-record'; key: string }
  | { type: 'list-records'; query?: string }
  /** base：编辑框内容来自哪个版本的随笔，用于保住期间追加的内容。 */
  | { type: 'save-notes'; key: string; notes: UserNotes; base?: string }
  | { type: 'sync-now'; key: string; step?: PipelineStep }
  | { type: 'refresh-actions'; key: string; force?: boolean }
  | { type: 'test-relation' }
  | { type: 'sync-all' }
  | { type: 'get-settings' }
  | { type: 'save-settings'; patch: DeepPartial<Settings> }
  | { type: 'test-notion' }
  | { type: 'test-webhook' }
  | { type: 'check-notion'; key: string }
  | { type: 'sync-bilibili'; force?: boolean }
  | { type: 'history-status' }
  /** 状态 + 归档版本号一次问完：轮询只搬这一小段，不再每 2 秒重读整份归档。 */
  | { type: 'history-poll' }
  /** key 指向 VideoRecord，contentKey 指向历史库条目；历史库里的视频可能还没有 VideoRecord。 */
  | { type: 'collect-record'; key?: string; contentKey?: string }
  | { type: 'hide-history'; key?: string; contentKey?: string }
  /** 删除某一次观看（可能由多个原始事件合并而成）。 */
  | { type: 'remove-viewing'; contentKey: string; events: Array<{ event_id: string; content_key: string; view_at: number }> }
  | { type: 'import-youtube'; items: YouTubeHistoryVideo[] }
  /** 带 connection 时测试还没保存的配置；三项必须齐全，不会拿已存的密钥去配新地址。 */
  | { type: 'test-ai'; connection?: AiConnection }
  | { type: 'probe-login' }
  | { type: 'delete-record'; key: string }
  | { type: 'export-bundle' }
  | { type: 'request-origin'; origin: string }
  /** 本机 AI 连接的状态；agent-connect 会先重试一次。 */
  | { type: 'agent-status' }
  | { type: 'agent-connect' }
  | { type: 'open-options' }
  | { type: 'stats' };

export type PipelineStep = 'subtitle' | 'analysis' | 'notion';

export interface PipelineStepResult {
  step: PipelineStep;
  state: 'ok' | 'error' | 'skipped' | 'running';
  error?: string;
  reason?: string;
}

export interface PipelineResult {
  ok: boolean;
  steps: PipelineStepResult[];
}

export interface CurrentVideoState {
  identity: PageIdentity | null;
  record: VideoRecord | null;
  loginState?: { isLogin: boolean; checkedAt: number };
  error?: string;
}

export interface StatsResult {
  total: number;
  /** Videos whose stored B站 state says they were liked / coined / favourited / shared. */
  liked: number;
  coined: number;
  faved: number;
  shared: number;
  /** 本地归档里来自 B站 列表的记录数，以及其中 B站 已不再返回（本地保留）的条数。 */
  archived: number;
  dropped: number;
  withSubtitle: number;
  withAnalysis: number;
  synced: number;
  pending: number;
  needsReview: number;
  topTags: Array<{ tag: string; count: number }>;
}

export interface BackgroundResult<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
}

/**
 * UI 等待后台的预算。单次外部请求（B站 / 字幕 CDN / AI / Notion / Webhook）都必须能在它之前失败，
 * 否则界面会先报「后台响应超时」，而请求其实还在跑 —— 用户重试就会重复触发一次。
 */
export const SYNC_TIMEOUT_MS = 120_000;
export const DEFAULT_TIMEOUT_MS = 15_000;

export async function sendToBackground<T = unknown>(message: RuntimeRequest): Promise<BackgroundResult<T>> {
  try {
    // 长任务只返回排队回执；通道超时后给 UI 可重试结果，避免 SW 休眠导致永久等待。
    let timer: ReturnType<typeof setTimeout> | undefined;
    let result: BackgroundResult<T> | undefined;
    try {
      result = await Promise.race([
        chrome.runtime.sendMessage(message) as Promise<BackgroundResult<T> | undefined>,
        new Promise<BackgroundResult<T>>(resolve => { timer = setTimeout(() => resolve({ ok: false, error: '后台响应超时，请重试' }), message.type === 'sync-now' ? SYNC_TIMEOUT_MS : DEFAULT_TIMEOUT_MS); }),
      ]);
    } finally { if (timer) clearTimeout(timer); }
    return result ?? { ok: false, error: '后台没有响应' };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
