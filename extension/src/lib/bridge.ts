import { classifyAction, type ActionSignal, type ActionKind } from './events';
import type { PanelTranscript, PageActionsPayload, PageIdentity, PageSnapshotPayload, PageTrack, PageTranscriptPayload, PageVideoPayload, WatchPayload } from './messages';

/**
 * 页面桥接的输入校验。
 *
 * MAIN world 的 hook 用 `window.postMessage` 把观察到的数据交给 ISOLATED world，而
 * `window.postMessage` **不区分发送者**：任何跑在 bilibili.com 上的脚本（第三方 SDK、
 * 被注入的广告脚本、一次站点 XSS）都能原样伪造 `{source:'bilivault-main'}` 的消息。
 * 所以两侧都必须当作不可信输入处理：
 *   - 身份必须是合法的 BV 号 + 正整数 aid/cid，否则直接丢弃（不建记录、不发请求）；
 *   - 文本与列表按上限截断，伪造的巨型 payload 不能把 chrome.storage 灌满；
 *   - 只接受已知的动作端点，其它 URL 一律忽略。
 */

/** 文本上限：标题/UP主/分区/语言这类短字段。 */
export const MAX_TEXT = 300;
/** 简介可以长一些，但仍然是截断而不是照收。 */
export const MAX_DESCRIPTION = 5000;
export const MAX_URL = 2048;
/** 一个视频最多带多少条字幕轨；B站 实际不超过十几条。 */
export const MAX_TRACKS = 32;
/** 单次上报的最大观看秒数（B站 最长的视频也远小于 48 小时）。 */
export const MAX_SECONDS = 172_800;

const BVID = /^BV[0-9A-Za-z]{10}$/;
/** YouTube 视频 ID：11 位，字母数字加 -/_（官方 ID 字符集，稳定不随地区变化）。 */
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const TRACK_SOURCES = ['page', 'player-wbi', 'proto', 'youtube'] as const;
const ACTION_KINDS: ActionKind[] = ['like', 'unlike', 'coin', 'favorite', 'unfavorite', 'share', 'dislike'];
const LIKE_STATUSES = ['LIKE', 'DISLIKE', 'INDIFFERENT'] as const;

/**
 * 正整数（上限内）才认；'12' 这类字符串不认，避免把 `''` / `null` / `false` 当成 0。
 * 上限默认是 2^53：B站 2025 年起把新稿件 aid / cid 扩成了超出 int32 的大数
 * （例如 aid=117335100756434），再按 2^31-1 校验会把所有新视频的 identity 整个拒掉，
 * 页面捕获于是「看起来在工作、实际一条都落不了库」。
 */
export function positiveInt(value: unknown, max = Number.MAX_SAFE_INTEGER): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= max ? value : null;
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

/** 非负数字（上限内）才认，其余当“不知道”。 */
function optionalNumber(value: unknown, max: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max ? value : undefined;
}

/** 夹取到 [0, max]：伪造的巨值既不落库成天文数字，也不该把真实进度清成 0。 */
function clampNumber(value: unknown, max: number): number {
  const number = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  return Math.min(max, Math.max(0, number));
}

/**
 * 视频身份。PGC（番剧 / 课程）页面的播放器响应可能没有 bvid —— 这种记录会得到一个
 * `:cid` 的 key，既匹配不上 B站 列表，也没法写进 Notion（视频ID 是空的），
 * 所以宁可这一条不要，也不落垃圾数据。
 *
 * YouTube 分支同理：videoId 必须精确 11 位；`site` 缺省时按 bilibili 处理，
 * 保证旧版 inject 脚本的消息形状依然可读。
 */
export function validIdentity(raw: unknown): PageIdentity | null {
  const value = raw as Partial<PageIdentity> | null | undefined;
  if (!value || typeof value !== 'object') return null;
  if (value.site === 'youtube') {
    const videoId = typeof value.videoId === 'string' ? value.videoId.trim() : '';
    if (!VIDEO_ID.test(videoId)) return null;
    return { site: 'youtube', videoId };
  }
  const bvid = typeof value.bvid === 'string' ? value.bvid.trim() : '';
  if (!BVID.test(bvid)) return null;
  const aid = positiveInt(value.aid);
  const cid = positiveInt(value.cid);
  if (aid === null || cid === null) return null;
  const page = value.page === undefined ? 1 : positiveInt(value.page, 100_000);
  return { site: 'bilibili', bvid, aid, cid, page: page ?? 1 };
}

/**
 * 记录 key 的唯一实现（后台与 content 脚本各引一份，避免两侧漂移）：
 * bilibili 沿用历史的 `bvid:cid`；youtube 用 `yt:` 前缀，与 bilibili 的 key 永不重叠。
 */
export function identityKeyOf(identity: PageIdentity): string {
  if (identity.site === 'youtube') return `yt:${identity.videoId ?? ''}`;
  return `${identity.bvid ?? ''}:${identity.cid ?? 0}`;
}

/** 字幕轨元数据：数量与字段都截断，URL 交给 chooseTrack 做主机白名单校验。 */
export function sanitizeTracks(raw: unknown): PageTrack[] {
  if (!Array.isArray(raw)) return [];
  const tracks: PageTrack[] = [];
  for (const item of raw.slice(0, MAX_TRACKS)) {
    const value = item as Partial<PageTrack> | null;
    if (!value || typeof value !== 'object') continue;
    const id = text(value.id, MAX_TEXT);
    const language = text(value.language, MAX_TEXT);
    const url = text(value.url, MAX_URL);
    if (!id || !language || !url) continue;
    const source = TRACK_SOURCES.includes(value.source as (typeof TRACK_SOURCES)[number]) ? value.source! : 'page';
    tracks.push({
      id,
      language,
      label: text(value.label, MAX_TEXT) || language,
      url,
      endpoint: text(value.endpoint, MAX_TEXT),
      source,
      isAI: Boolean(value.isAI),
    });
  }
  return tracks;
}

export function sanitizeSnapshot(raw: unknown): PageSnapshotPayload | null {
  const value = raw as Partial<PageSnapshotPayload> | null | undefined;
  if (!value || typeof value !== 'object') return null;
  const identity = validIdentity(value.identity);
  if (!identity) return null;
  return {
    identity,
    tracks: sanitizeTracks(value.tracks),
    needLoginSubtitle: Boolean(value.needLoginSubtitle),
    endpoint: text(value.endpoint, MAX_TEXT) || 'page',
    defaultTrackId: text(value.defaultTrackId, 64) || undefined,
    url: text(value.url, MAX_URL),
    at: optionalNumber(value.at, Number.MAX_SAFE_INTEGER) ?? Date.now(),
  };
}

export function sanitizeVideo(raw: unknown): PageVideoPayload | null {
  const value = raw as Partial<PageVideoPayload> | null | undefined;
  if (!value || typeof value !== 'object') return null;
  const identity = validIdentity(value.identity);
  if (!identity) return null;
  const title = text(value.title, MAX_TEXT);
  const owner = text(value.owner, MAX_TEXT);
  if (!title && !owner) return null;
  return {
    identity,
    title,
    owner,
    // 新注册账号的 mid 同样可能超过 int32，与 aid/cid 用同一上限。
    ownerMid: optionalNumber(value.ownerMid, Number.MAX_SAFE_INTEGER),
    ownerUrl: youtubePageUrl(value.ownerUrl),
    cover: text(value.cover, MAX_URL),
    category: text(value.category, MAX_TEXT),
    duration: optionalNumber(value.duration, MAX_SECONDS),
    pubdate: optionalNumber(value.pubdate, 4_102_444_800),
    description: text(value.description, MAX_DESCRIPTION),
    url: text(value.url, MAX_URL),
    at: optionalNumber(value.at, Number.MAX_SAFE_INTEGER) ?? Date.now(),
  };
}

/**
 * UP主主页 URL 只认 YouTube 自家域的 https 地址：伪造的 ownerUrl 不能把「进入主页」变成
 * 指向任意站点的链接（历史页里它是可点击的 <a>）。
 */
function youtubePageUrl(raw: unknown): string | undefined {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value || value.length > MAX_URL) return undefined;
  const candidate = value.startsWith('/') ? `https://www.youtube.com${value}` : value;
  if (!/^https:\/\//.test(candidate)) return undefined;
  try {
    const parsed = new URL(candidate);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'youtube.com' && host !== 'www.youtube.com' && host !== 'm.youtube.com') return undefined;
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/**
 * YouTube 转录稿续传参数：只收 11 位 videoId + 长度受限的 base64 参数与客户端上下文。
 * params 是页面自己生成的 get_transcript 令牌，visitorData 是 ytcfg 的长版会话令牌
 * （面板请求以 x-goog-visitor-id 头原样携带），后台只会原样回放给 youtube.com，不会据此
 * 访问其它主机，所以按文本截断处理即可。
 */
export function sanitizeTranscript(raw: unknown): PageTranscriptPayload | null {
  const value = raw as Partial<PageTranscriptPayload> | null | undefined;
  if (!value || typeof value !== 'object') return null;
  const videoId = typeof value.videoId === 'string' ? value.videoId.trim() : '';
  if (!VIDEO_ID.test(videoId)) return null;
  const params = text(value.params, 1024);
  if (!params) return null;
  return {
    videoId,
    params,
    visitorData: text(value.visitorData, 2048) || undefined,
    clientVersion: text(value.clientVersion, 64) || undefined,
    hl: text(value.hl, 16) || undefined,
    gl: text(value.gl, 16) || undefined,
    at: optionalNumber(value.at, Number.MAX_SAFE_INTEGER) ?? Date.now(),
  };
}

/**
 * YouTube 页面自身渲染的互动状态。只认三个枚举值；伪造的 likeStatus 最多点亮一个图标，
 * 不会触发任何外发。
 */
export function sanitizePageActions(raw: unknown): PageActionsPayload | null {
  const value = raw as Partial<PageActionsPayload> | null | undefined;
  if (!value || typeof value !== 'object') return null;
  const videoId = typeof value.videoId === 'string' ? value.videoId.trim() : '';
  if (!VIDEO_ID.test(videoId)) return null;
  if (!LIKE_STATUSES.includes(value.likeStatus as (typeof LIKE_STATUSES)[number])) return null;
  return {
    videoId,
    likeStatus: value.likeStatus as PageActionsPayload['likeStatus'],
    at: optionalNumber(value.at, Number.MAX_SAFE_INTEGER) ?? Date.now(),
  };
}

/** 播放进度：比例与秒数都夹到合理范围，坏值当 0，不写进归档。 */
export function sanitizeWatch(raw: unknown): WatchPayload | null {
  const value = raw as Partial<WatchPayload> | null | undefined;
  if (!value || typeof value !== 'object') return null;
  const identity = validIdentity(value.identity);
  if (!identity) return null;
  const secondsWatched = clampNumber(value.secondsWatched, MAX_SECONDS);
  const progressRatio = clampNumber(value.progressRatio, 1);
  const position = optionalNumber(value.position, MAX_SECONDS);
  return {
    identity,
    url: text(value.url, MAX_URL),
    secondsWatched,
    ...(position === undefined ? {} : { position }),
    progressRatio,
    completed: Boolean(value.completed),
    at: optionalNumber(value.at, Number.MAX_SAFE_INTEGER) ?? Date.now(),
    // 访问次数只可能是 0 / 1：伪造的 visits 不该把观看次数刷爆。
    visits: value.visits ? 1 : 0,
  };
}

/**
 * 页面里观察到的写操作。只认四个已知端点的成功请求；URL 与 body 都按上限截断。
 * 这里是唯一实现（以前 content 里复制了一份，容易和后端解析漂移）。
 */
export function actionFromBridge(raw: unknown): ActionSignal | null {
  const value = raw as { url?: unknown; body?: unknown } | null | undefined;
  if (!value || typeof value !== 'object') return null;
  if (typeof value.url !== 'string' || typeof value.body !== 'string') return null;
  if (value.url.length > MAX_URL || value.body.length > 4096) return null;
  const signal = classifyAction(value.url, value.body);
  if (!signal) return null;
  // bvid 要么是合法 BV 号，要么就没有：伪造的短串不能让后台去匹配别的记录。
  if (signal.bvid !== undefined && !BVID.test(signal.bvid)) delete signal.bvid;
  return signal;
}

/** 后台侧的二次校验：content script 送来的动作信号也要能对上已知端点与字段。 */
export function sanitizeActionSignal(raw: unknown): ActionSignal | null {
  const value = raw as Partial<ActionSignal> | null | undefined;
  if (!value || typeof value !== 'object') return null;
  if (!ACTION_KINDS.includes(value.kind as ActionKind)) return null;
  const at = optionalNumber(value.at, Number.MAX_SAFE_INTEGER) ?? Date.now();
  const bvid = typeof value.bvid === 'string' && BVID.test(value.bvid) ? value.bvid : undefined;
  const videoId = typeof value.videoId === 'string' && VIDEO_ID.test(value.videoId) ? value.videoId : undefined;
  const signal: ActionSignal = {
    kind: value.kind as ActionKind,
    endpoint: text(value.endpoint, MAX_TEXT),
    at,
    active: Boolean(value.active),
  };
  if (bvid) signal.bvid = bvid;
  if (videoId) signal.videoId = videoId;
  if (typeof value.multiply === 'number' && Number.isFinite(value.multiply)) {
    signal.multiply = Math.min(2, Math.max(1, Math.trunc(value.multiply)));
  }
  return signal;
}


/** JSON 正文超限整条拒绝，不截断为半份字幕。缓存最多四次响应。 */
export const MAX_TRANSCRIPT_BODY = 2 * 1024 * 1024;
export function sanitizePanelTranscript(raw: unknown): PanelTranscript | null {
  const value = raw as Partial<PanelTranscript> | null;
  if (!value || typeof value !== 'object' || typeof value.videoId !== 'string' || !VIDEO_ID.test(value.videoId)) return null;
  if (typeof value.requestId !== 'string' || !value.requestId || value.requestId.length > 100) return null;
  if (typeof value.body !== 'string' || !value.body.trim() || value.body.length > MAX_TRANSCRIPT_BODY) return null;
  return {
    videoId: value.videoId,
    requestId: value.requestId,
    body: value.body,
    kind: value.kind === 'timedtext' ? 'timedtext' : 'transcript',
  };
}
