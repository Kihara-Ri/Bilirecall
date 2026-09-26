import type { PanelTranscript } from './messages';
import { sanitizePanelTranscript } from './bridge';
import { BiliVaultError, HttpFailure, NoSubtitles, TrackUnavailable, UnstableSubtitle } from './errors';
import { REQUEST_TIMEOUT_MS, browserFetch, type FetchLike } from './http';
import { clampSegments, digestSegments, segmentsToText, type Track } from './subtitle';
import type { SubtitleResult, SubtitleSegment, SubtitleTrackMeta } from './types';

/**
 * YouTube 字幕：timedtext → 页内代发 / SW get_transcript；已捕获的原生面板正文优先。
 * 同源 fetch 仍可能因请求上下文不完整而被 400 拒绝，不能等同于原生面板请求。
 * MAIN-world 捕获经过大小、视频身份、请求去重及正文一致性校验，不保存请求头或会话信息。
 * 共识只证明多次读取一致；页面桥仍属于不可信输入，不能证明内容来源的真实性。
 */

export const INNERTUBE_BASE = 'https://www.youtube.com/youtubei/v1';
export const DEFAULT_CLIENT_VERSION = '2.20250910.01.00';

export interface TranscriptContext {
  params: string;
  visitorData?: string;
  clientVersion?: string;
  hl?: string;
  gl?: string;
}

export interface YouTubeVideoInfo {
  videoId: string;
  title: string;
  owner: string;
  /** 频道 ID，落库到 ownerMid 槽位之外没有其它用途，仅透传。 */
  channelId?: string;
  /** 频道主页 URL（用于「UP主名可点击」），https + youtube.com 自家域。 */
  ownerUrl?: string;
  cover: string;
  duration: number;
  description: string;
  pubdate?: number;
  url: string;
}

/** feed/history 里的条目。watchedAt 是「X 天前看过」解析出的近似时间，拿不到就是 undefined。 */
export interface YouTubeHistoryVideo {
  videoId: string;
  title: string;
  owner: string;
  ownerUrl?: string;
  cover?: string;
  duration?: number;
  watchedAt?: number;
}

export interface HistoryPage {
  items: YouTubeHistoryVideo[];
  more: boolean;
  continuation?: string;
}

export interface ResolveOptions {
  panelTranscripts?: PanelTranscript[];
  pageTracks?: Track[];
  /** 页面捕获的默认轨（原生语言）；auto 语言时优先选它。 */
  defaultTrackId?: string;
  transcript?: TranscriptContext;
  /**
   * 页内代发通道（后台提供：找到打开该视频的标签页 → content script 同源 fetch）。
   * 返回 get_transcript 的响应**文本**；抛错或不可用时回退到 SW 直连。
   */
  pageFetch?: (context: TranscriptContext) => Promise<string>;
  preferredLanguage?: string;
  trackId?: string;
  consensusReads?: number;
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- 解析（纯函数，可直接单测）

/** captionTracks 的 baseUrl 只允许指向 youtube.com 自家域，杜绝 hook 伪造外发地址。 */
export function isUsableYouTubeUrl(url: string): boolean {
  if (!url) return false;
  const normalized = url.startsWith('//') ? 'https:' + url : url;
  if (!/^https:\/\//.test(normalized)) return false;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  return host === 'youtube.com' || host === 'www.youtube.com' || host.endsWith('.youtube.com');
}

export function normalizeYouTubeUrl(url: string): string {
  return url.startsWith('//') ? 'https:' + url : url;
}

/** 播放器响应 → 轨道列表。字段缺失的轨道直接丢弃。 */
export function extractYouTubeTracks(playerResponse: unknown, endpoint: string): Track[] {
  const container = playerResponse as Record<string, any> | null;
  const list = container?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
  if (!Array.isArray(list)) return [];
  const tracks: Track[] = [];
  for (const raw of list) {
    const item = raw as Record<string, any>;
    const url = typeof item.baseUrl === 'string' ? item.baseUrl : '';
    const language = typeof item.languageCode === 'string' ? item.languageCode : '';
    const id = String(item.vssId ?? item.languageCode ?? '');
    if (!isUsableYouTubeUrl(url) || !language || !id) continue;
    const name = item.name ?? {};
    const label = String(name.simpleText ?? (Array.isArray(name.runs) ? name.runs.map((r: any) => String(r?.text ?? '')).join('') : '')) || language;
    tracks.push({
      id,
      language,
      label,
      url: normalizeYouTubeUrl(url),
      endpoint,
      source: 'youtube',
      isAI: item.kind === 'asr',
    });
  }
  return tracks;
}

/** 播放器 audioTracks 指定的默认字幕轨——即视频的原生语言；没有就返回空串。 */
export function extractDefaultTrackId(playerResponse: unknown): string {
  const container = playerResponse as Record<string, any> | null;
  const list = container?.captions?.playerCaptionsTracklistRenderer?.audioTracks;
  if (!Array.isArray(list)) return '';
  for (const track of list) {
    const id = track?.defaultCaptionTrackId;
    if (typeof id === 'string' && id) return id;
  }
  return '';
}

/**
 * 轨道选择：语言过滤同 B站；`defaultTrackId`（原生语言）优先——「auto」的语义就是抓原生语言；
 * 其余同语言下**人工字幕优先于 ASR**（YouTube 的 asr 轨是机器识别，正文质量低于创作者上传
 * 的字幕），再按 languageCode、id 排序保证确定性。
 */
export function chooseYouTubeTrack(
  tracks: Track[],
  options: { language?: string; trackId?: string; defaultTrackId?: string } = {},
): Track {
  const language = options.language ?? 'auto';
  const usable = tracks.filter((t) => isUsableYouTubeUrl(t.url));
  const byLanguage = usable.filter((t) => language === 'auto' || t.language === language || t.language.split('-')[0] === language.split('-')[0]);
  const filtered = byLanguage.filter((t) => options.trackId === undefined || t.id === options.trackId);
  if (!filtered.length) {
    throw new TrackUnavailable(
      `请求的字幕轨道不可用：language=${language}, id=${options.trackId ?? '-'}（可用：${usable.map((t) => t.language).join(', ') || '无'}）`,
    );
  }
  // 原生语言轨是 YouTube 自己指定的「这条视频配哪条字幕」，比任何启发式都权威。
  const rank = (t: Track) => [t.id === options.defaultTrackId ? 0 : 1, t.isAI ? 1 : 0, t.language, t.id] as const;
  return [...filtered].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < ra.length; i++) {
      if (ra[i] < rb[i]) return -1;
      if (ra[i] > rb[i]) return 1;
    }
    return 0;
  })[0];
}

/**
 * json3 timedtext → 字幕段。
 * - 时间单位是毫秒，统一转秒；
 * - 滚动字幕的 `aAppend` 事件与上一条同起点，按同起点合并（否则时间轴校验会拒绝）；
 * - 没有 segs 的纯样式事件跳过；解析失败抛错而不是返回半份数据。
 */
export function parseJson3(payload: unknown): SubtitleSegment[] {
  const events = (payload as { events?: unknown } | null)?.events;
  if (!Array.isArray(events)) throw new BiliVaultError('timedtext 响应不是有效的 json3');
  const out: SubtitleSegment[] = [];
  for (const raw of events) {
    const event = raw as Record<string, any>;
    if (typeof event.tStartMs !== 'number' || !Number.isFinite(event.tStartMs) || event.tStartMs < 0) continue;
    const segs = Array.isArray(event.segs) ? event.segs : [];
    const content = segs.map((seg: any) => String(seg?.utf8 ?? '')).join('').replace(/\s+/g, ' ').trim();
    if (!content) continue;
    const from = event.tStartMs / 1000;
    const to = from + (typeof event.dDurationMs === 'number' && Number.isFinite(event.dDurationMs) && event.dDurationMs > 0 ? event.dDurationMs / 1000 : 2);
    const previous = out[out.length - 1];
    if (event.aAppend === 1 && previous && Math.abs(previous.from - from) < 1e-9) {
      previous.content = `${previous.content} ${content}`.trim();
      continue;
    }
    out.push({ from, to, content });
  }
  if (!out.length) throw new BiliVaultError('timedtext json3 中没有可用字幕段');
  return out;
}

/** 递归收集 get_transcript 响应里的 transcriptSegmentRenderer（响应层级随版本漂移，按 key 找最稳）。 */
export function collectTranscriptSegments(payload: unknown): SubtitleSegment[] {
  const found: SubtitleSegment[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const record = node as Record<string, any>;
    const renderer = record.transcriptSegmentRenderer;
    if (renderer && typeof renderer === 'object') {
      const from = Number(renderer.startMs) / 1000;
      const runs = renderer.snippet?.runs;
      const content = (Array.isArray(runs) ? runs : []).map((run: any) => String(run?.text ?? '')).join('').trim();
      if (Number.isFinite(from) && from >= 0 && content) {
        // endMs 缺失/空串（面板对最后一段常这样给）按 2 秒兜底，clampSegments 会再用视频时长裁。
        const end = Number(renderer.endMs);
        const to = Number.isFinite(end) && end > renderer.startMs ? end / 1000 : from + 2;
        found.push({ from, to, content });
      }
    }
    Object.values(record).forEach(visit);
  };
  visit(payload);
  if (!found.length) throw new BiliVaultError('get_transcript 响应中没有字幕段');
  return found;
}

/** 从 /youtubei/v1/next 响应里取出转录稿面板的现成续传令牌；没有则返回空串。 */
export function transcriptParamsFromNext(payload: unknown): string {
  let params = '';
  const visit = (node: unknown): void => {
    if (params || Array.isArray(node) || !node || typeof node !== 'object') {
      if (Array.isArray(node)) node.forEach(visit);
      return;
    }
    const endpoint = (node as Record<string, any>).getTranscriptEndpoint;
    if (endpoint && typeof endpoint.params === 'string' && endpoint.params) {
      params = endpoint.params;
      return;
    }
    Object.values(node as Record<string, unknown>).forEach(visit);
  };
  visit(payload);
  return params;
}

// ---------------------------------------------------------------- 客户端

export class YouTubeClient {
  constructor(private readonly http: FetchLike = browserFetch) {}

  headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache',
      // Origin/Referer 与页面自身发起的 InnerTube 请求一致；SW 里补 Referer 需要显式写。
      Origin: 'https://www.youtube.com',
      Referer: 'https://www.youtube.com/',
    };
  }

  private innertubeContext(transcript?: TranscriptContext): Record<string, unknown> {
    // visitorData / clientVersion / hl / gl 来自页面捕获（ytcfg），保证与用户真实会话同一上下文。
    const client: Record<string, unknown> = {
      clientName: 'WEB',
      clientVersion: transcript?.clientVersion || DEFAULT_CLIENT_VERSION,
      hl: transcript?.hl || 'en',
      gl: transcript?.gl || 'US',
    };
    if (transcript?.visitorData) client.visitorData = transcript.visitorData;
    return { client };
  }

  /** InnerTube player：页面 hook 未捕获时的兜底轨道来源（带 cookie，走用户自己的会话）。 */
  async player(videoId: string): Promise<{ info: YouTubeVideoInfo; tracks: Track[]; defaultTrackId: string }> {
    const response = await this.http(`${INNERTUBE_BASE}/player?prettyPrint=false`, {
      method: 'POST',
      headers: this.headers(),
      credentials: 'include',
      body: JSON.stringify({ context: this.innertubeContext(), videoId }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status !== 200) throw new HttpFailure('/youtubei/v1/player', response.status);
    let payload: any;
    try {
      payload = await response.json();
    } catch {
      throw new BiliVaultError('/youtubei/v1/player: 返回的不是 JSON');
    }
    if (payload?.playabilityStatus?.status && payload.playabilityStatus.status !== 'OK') {
      throw new BiliVaultError(`播放器返回 ${payload.playabilityStatus.status}（该视频可能不可播放或需要登录）`);
    }
    const details = payload?.videoDetails;
    if (details?.videoId && details.videoId !== videoId) throw new TrackUnavailable('播放器返回了其它视频的元数据');
    const microformat = payload?.microformat?.playerMicroformatRenderer;
    const thumbnails = Array.isArray(details?.thumbnail?.thumbnails) ? details.thumbnail.thumbnails : [];
    const cover = thumbnails.length ? String(thumbnails[thumbnails.length - 1]?.url ?? '') : '';
    const publishDate = typeof microformat?.publishDate === 'string' ? Date.parse(microformat.publishDate) : Number.NaN;
    const info: YouTubeVideoInfo = {
      videoId,
      title: String(details?.title ?? videoId),
      owner: String(details?.author ?? ''),
      channelId: typeof details?.channelId === 'string' ? details.channelId : undefined,
      ownerUrl: normalizeOwnerUrl(typeof microformat?.ownerProfileUrl === 'string' ? microformat.ownerProfileUrl : undefined),
      cover: isUsableYouTubeCover(cover) ? cover : '',
      duration: Number(details?.lengthSeconds ?? 0) || 0,
      description: String(details?.shortDescription ?? ''),
      pubdate: Number.isFinite(publishDate) ? Math.round(publishDate / 1000) : undefined,
      url: `https://www.youtube.com/watch?v=${videoId}`,
    };
    return { info, tracks: extractYouTubeTracks(payload, '/youtubei/v1/player'), defaultTrackId: extractDefaultTrackId(payload) };
  }

  /**
   * 观看历史一页。首页抓 `feed/history` 页面内联的 ytInitialData（YouTube 没有对外的
   * 历史读取 API，这是页面自身渲染历史用的数据），续页用 browse 端点的 continuation。
   * 未登录时 feed 页没有数据，报「需要登录」而不是空列表——不能把「没登录」当「没历史」。
   */
  async historyPage(continuation?: string): Promise<HistoryPage> {
    if (continuation) {
      const response = await this.http(`${INNERTUBE_BASE}/browse?prettyPrint=false`, {
        method: 'POST',
        headers: this.headers(),
        credentials: 'include',
        body: JSON.stringify({ context: this.innertubeContext(), continuation }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.status !== 200) throw new HttpFailure('/youtubei/v1/browse', response.status);
      let data: unknown;
      try {
        data = await response.json();
      } catch {
        throw new BiliVaultError('/youtubei/v1/browse: 返回的不是 JSON');
      }
      const next = extractHistoryContinuation(data);
      return { items: extractHistoryItems(data), more: Boolean(next), continuation: next || undefined };
    }
    const response = await this.http('https://www.youtube.com/feed/history', {
      headers: this.headers(),
      credentials: 'include',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status !== 200) throw new HttpFailure('feed/history', response.status);
    const data = extractInitialData(await response.text());
    if (!data) throw new BiliVaultError('YouTube 观看历史需要先在浏览器里登录 YouTube（feed 页没有返回数据）');
    const next = extractHistoryContinuation(data);
    return { items: extractHistoryItems(data), more: Boolean(next), continuation: next || undefined };
  }

  /** 单次 timedtext 抓取。POT 强制时 YouTube 返回 200 + 空体，这里以「零段」回信号给上层换路径。 */
  private async fetchTimedtext(url: string): Promise<SubtitleSegment[]> {
    let target: URL;
    try {
      target = new URL(normalizeYouTubeUrl(url));
    } catch {
      throw new BiliVaultError('字幕地址不是合法网址');
    }
    target.searchParams.set('fmt', 'json3');
    const response = await this.http(target.toString(), {
      headers: { 'Cache-Control': 'no-cache', Referer: 'https://www.youtube.com/' },
      credentials: 'include',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status !== 200) throw new HttpFailure('timedtext', response.status);
    const text = await response.text();
    if (!text.trim()) return [];
    try {
      return parseJson3(JSON.parse(text));
    } catch (error) {
      if (error instanceof BiliVaultError) throw error;
      throw new BiliVaultError('timedtext 响应不是有效 JSON');
    }
  }

  /** 面板同款请求头：x-goog-visitor-id 是面板鉴别会话的关键（body 里的 visitorData 之外还要带头）。 */
  private transcriptHeaders(context: TranscriptContext): Record<string, string> {
    const clientVersion = context.clientVersion || DEFAULT_CLIENT_VERSION;
    return {
      ...this.headers(),
      'x-youtube-client-name': '1',
      'x-youtube-client-version': clientVersion,
      ...(context.visitorData ? { 'x-goog-visitor-id': context.visitorData } : {}),
      ...(context.visitorData ? { 'x-youtube-bootstrap-logged-in': 'false' } : {}),
    };
  }

  /** get_transcript 回退：返回面板默认语言的转录稿。 */
  private async fetchTranscript(context: TranscriptContext): Promise<SubtitleSegment[]> {
    const response = await this.http(`${INNERTUBE_BASE}/get_transcript?prettyPrint=false`, {
      method: 'POST',
      headers: this.transcriptHeaders(context),
      credentials: 'include',
      body: JSON.stringify({ context: this.innertubeContext(context), params: context.params }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status !== 200) throw new HttpFailure('/youtubei/v1/get_transcript', response.status);
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new BiliVaultError('/youtubei/v1/get_transcript: 返回的不是 JSON');
    }
    return collectTranscriptSegments(payload);
  }

  /** 页内代发的响应文本 → 字幕段（正文解析仍在后台，内容脚本只负责透明转发）。 */
  private parseTranscriptText(text: string): SubtitleSegment[] {
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new BiliVaultError('页内 get_transcript 响应不是 JSON');
    }
    return collectTranscriptSegments(payload);
  }

  /**
   * 取一次转录稿：页内代发优先（同源但不保证通过门禁），SW 直连回退
   * （页面不在时的兜底）。两条路径都失败时分别报告状态，不回显会话内容。
   */
  private async fetchTranscriptBestEffort(
    context: TranscriptContext,
    pageFetch?: (context: TranscriptContext) => Promise<string>,
  ): Promise<SubtitleSegment[]> {
    let pageStatus = '未连接（请刷新视频页）';
    if (pageFetch) {
      try {
        return this.parseTranscriptText(await pageFetch(context));
      } catch (error) {
        pageStatus = error instanceof Error ? error.message.match(/HTTP \d{3}/)?.[0] ?? '不可用（请刷新视频页）' : '不可用';
        // 页内代发失败（标签页已关闭 / 内容脚本未就绪 / 门禁拒绝）→ 落回 SW 直连。
      }
    }
    try {
      return await this.fetchTranscript(context);
    } catch (error) {
      const status = error instanceof HttpFailure ? `HTTP ${error.status}` : '请求失败';
      throw new BiliVaultError(`转录稿获取失败（页内：${pageStatus}；后台：${status}）。请刷新视频页，打开「显示转录稿」，切换到另一字幕语言再切回原语言后重试；需两次独立响应一致才保存。若面板本身无法显示字幕，需先恢复页面转录稿。`);
    }
  }

  /**
   * 与 B站 相同的一致性要求：同一轨道至少独立读取 N 次且正文摘要一致，才允许落库。
   * timedtext 空响应（POT 强制）或 403 时整体切换到 get_transcript 路径，而不是重试同一路径。
   */
  async resolveSubtitle(
    video: { videoId: string; duration?: number },
    options: ResolveOptions = {},
  ): Promise<SubtitleResult> {
    const consensusReads = Math.max(2, options.consensusReads ?? 2);
    // 网络路径优先：可用时给出带语言元数据、两次一致的原生轨道；页面捕获（面板 / CC 响应）
    // 是被 YouTube 风控时的回退——它就是用户在屏幕上看到的字幕，单次即采信（见 resolveCapturedTranscripts）。
    // 捕获正文不重放；每个 requestId 只计数一次，独立网络响应才可形成共识。
    const captures = (options.panelTranscripts ?? []).map(sanitizePanelTranscript)
      .filter((item): item is PanelTranscript => Boolean(item && item.videoId === video.videoId));
    try {
      return await this.resolveNetworkSubtitle(video, options);
    } catch (networkError) {
      if (captures.length) {
        try { return await this.resolveCapturedTranscripts(captures, video); }
        catch { /* 捕获全部不可解析 → 保留网络错误，它带有路径诊断 */ }
      }
      // 没有任何可用页面捕获 + 网络被拒：给出「为什么」和「怎么办」的完整说明，保留路径诊断。
      if (networkError instanceof BiliVaultError && /HTTP 400|PO Token/.test(networkError.message)) {
        throw new BiliVaultError(
          '这个视频的字幕被 YouTube 风控：扩展直接发起的字幕请求（timedtext / get_transcript）都被拒绝，' +
            '只有页面自己加载的字幕能拿到。请在视频页做以下任一操作后重试：\n' +
            '· 打开简介区的「显示转录稿／内容转文字」面板，扩展会捕获页面自己取得的字幕（打开一次即可）；\n' +
            '· 或开启播放器的 CC 字幕，扩展会捕获播放器加载的字幕数据。\n' +
            `（页面捕获的字幕标注为「转录稿（页面捕获）」。诊断：${networkError.message}）`,
        );
      }
      throw networkError;
    }
  }

  private async resolveNetworkSubtitle(video: { videoId: string; duration?: number }, options: ResolveOptions): Promise<SubtitleResult> {
    const consensusReads = Math.max(2, options.consensusReads ?? 2);
    const maxAttempts = Math.max(consensusReads, options.maxAttempts ?? 4);
    const sleep = options.sleep ?? defaultSleep;
    let tracks = options.pageTracks?.length ? options.pageTracks : [];
    let defaultTrackId = options.defaultTrackId ?? '';
    const transcript = options.transcript;
    if (!tracks.length) {
      const fetched = await this.player(video.videoId);
      tracks = fetched.tracks;
      defaultTrackId = defaultTrackId || fetched.defaultTrackId;
    }

    if (tracks.length) {
      let chosen: Track;
      try {
        chosen = chooseYouTubeTrack(tracks, { language: options.preferredLanguage, trackId: options.trackId, defaultTrackId });
      } catch (error) {
        // 指定语言没有轨道时，转录稿回退（面板默认语言）仍可能给出正文。
        if (error instanceof TrackUnavailable && transcript) return this.resolveViaTranscript(transcript, video, { consensusReads, history: [], pageFetch: options.pageFetch });
        throw error;
      }
      const observations = new Map<string, { count: number; segments: SubtitleSegment[] }>();
      const history: string[] = [];
      let timedtextBlocked = false;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        let segments: SubtitleSegment[] = [];
        try {
          segments = await this.fetchTimedtext(chosen.url);
        } catch (error) {
          // POT 强制（空体不计错误，见 fetchTimedtext）与 403 都换 get_transcript；其余错误照抛。
          if (error instanceof HttpFailure && error.status === 403) timedtextBlocked = true;
          else throw error;
        }
        if (segments.length) {
          const { segments: clamped, warnings } = clampSegments(segments, video.duration);
          const digest = await digestSegments(clamped);
          history.push(digest.slice(0, 12));
          const record = observations.get(digest);
          if (!record) {
            observations.set(digest, { count: 1, segments: clamped });
          } else {
            record.count += 1;
            if (record.count >= consensusReads) {
              return {
                track: { id: chosen.id, language: chosen.language, label: chosen.label, source: 'youtube' },
                availableTracks: tracks.map(({ id, language, label, source }) => ({ id, language, label, source })),
                segments: clamped,
                plainText: segmentsToText(clamped),
                digest,
                fetchedAt: Date.now(),
                observations: record.count,
                warnings,
              };
            }
          }
        } else {
          timedtextBlocked = true;
        }
        if (timedtextBlocked) break;
        if (attempt < maxAttempts) await sleep(300 * attempt);
      }
      if (transcript) {
        return this.resolveViaTranscript(transcript, video, { consensusReads, history, pageFetch: options.pageFetch });
      }
      if (history.length && !timedtextBlocked) {
        throw new UnstableSubtitle(
          `连续 ${maxAttempts} 次读取未取得一致的字幕正文（摘要：${history.join(', ')}）。本次不写入，稍后重试。`,
        );
      }
      throw new NoSubtitles(
        '字幕轨道的 timedtext 地址被 YouTube 拒绝（可能要求 PO Token），且页面未提供转录稿回退；请刷新 YouTube 页面后重试',
      );
    }

    if (transcript) return this.resolveViaTranscript(transcript, video, { consensusReads, history: [], pageFetch: options.pageFetch });
    throw new NoSubtitles('播放器未返回任何字幕轨：该视频可能没有字幕（也未开启自动识别）');
  }

  /**
   * 页面捕获的响应**单次即可采信**：转录稿面板 / CC 字幕展示的就是用户此刻在屏幕上看到的内容，
   * 它的权威性高于「两次 CDN 读取一致」（B站 那条要求防的是 CDN 缓存错乱，这里不存在这个威胁）。
   * 多条捕获并存时取共识最高的一条（同正文出现两次就报 observations: 2），requestId 去重保证
   * 桥的重放不会把一次响应伪装成多次。
   */
  private async resolveCapturedTranscripts(captures: PanelTranscript[], video: { duration?: number }): Promise<SubtitleResult> {
    const seen = new Set<string>();
    const parsed = new Map<string, { count: number; segments: SubtitleSegment[]; warnings: string[]; order: number }>();
    let order = 0;
    for (const capture of captures) {
      if (seen.has(capture.requestId)) continue;
      seen.add(capture.requestId);
      let segments: SubtitleSegment[];
      try {
        segments = capture.kind === 'timedtext' ? parseJson3(JSON.parse(capture.body)) : this.parseTranscriptText(capture.body);
      } catch { continue; }
      const { segments: clamped, warnings } = clampSegments(segments, video.duration);
      if (!clamped.length) continue;
      const digest = await digestSegments(clamped);
      const existing = parsed.get(digest);
      if (existing) existing.count += 1;
      else parsed.set(digest, { count: 1, segments: clamped, warnings, order: order++ });
    }
    const best = [...parsed.entries()].sort((a, b) => b[1].count - a[1].count || b[1].order - a[1].order)[0];
    if (best) {
      const [, entry] = best;
      return {
        track: { id: 'transcript', language: '', label: '转录稿（页面捕获）', source: 'youtube' },
        availableTracks: [], segments: entry.segments, plainText: segmentsToText(entry.segments),
        digest: best[0], fetchedAt: Date.now(), observations: entry.count, warnings: entry.warnings,
      };
    }
    // 有捕获但全部不可解析：内容脚本收到的大概率不是字幕数据（页面结构变化或伪造消息）。
    throw new UnstableSubtitle(
      `捕获到 ${captures.length} 条页面字幕响应，但没有一条能解析出有效字幕；请刷新视频页后重新打开「显示转录稿」面板再试。本次不写入。`,
    );
  }

  private async resolveViaTranscript(
    context: TranscriptContext,
    video: { videoId: string; duration?: number },
    limits: { consensusReads: number; history: string[]; pageFetch?: (context: TranscriptContext) => Promise<string> },
  ): Promise<SubtitleResult> {
    const observations = new Map<string, { count: number; segments: SubtitleSegment[] }>();
    const history = [...limits.history];
    const maxAttempts = Math.max(limits.consensusReads, 2);
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const segments = await this.fetchTranscriptBestEffort(context, limits.pageFetch);
      const { segments: clamped, warnings } = clampSegments(segments, video.duration);
      const digest = await digestSegments(clamped);
      history.push(digest.slice(0, 12));
      const record = observations.get(digest);
      if (record) record.count += 1;
      else observations.set(digest, { count: 1, segments: clamped });
      if ((record?.count ?? 1) >= limits.consensusReads) {
        return {
          // 面板转录稿拿不到轨道元数据，语言置空并在 label 里注明来源。
          track: { id: 'transcript', language: '', label: '转录稿（面板）', source: 'youtube' },
          availableTracks: [],
          segments: clamped,
          plainText: segmentsToText(clamped),
          digest,
          fetchedAt: Date.now(),
          observations: record?.count ?? 1,
          warnings,
        };
      }
      if (attempt < maxAttempts) await defaultSleep(300 * attempt);
    }
    throw new UnstableSubtitle(
      `get_transcript 连续 ${maxAttempts} 次读取未取得一致正文（摘要：${history.join(', ')}）。本次不写入，稍后重试。`,
    );
  }
}

/** 封面只认 ytimg.com 自家域（Notion 服务端抓图，主机也要能访问）。 */
export function isUsableYouTubeCover(url: string): boolean {
  if (!url || !/^https:\/\//.test(url)) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'ytimg.com' || host.endsWith('.ytimg.com');
  } catch {
    return false;
  }
}

/**
 * 频道主页 URL。history 列表给的是站内路径（`/@handle` 或 `/channel/UC…`），player 给的是
 * 绝对地址；统一规范化成 https + youtube.com 自家域的绝对地址，其它主机一律拒绝。
 */
export function normalizeOwnerUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const candidate = raw.startsWith('/') ? `https://www.youtube.com${raw}` : raw;
  if (!/^https?:\/\//.test(candidate)) return undefined;
  try {
    const parsed = new URL(candidate);
    parsed.protocol = 'https:';
    const host = parsed.hostname.toLowerCase();
    if (host !== 'youtube.com' && host !== 'www.youtube.com' && host !== 'm.youtube.com') return undefined;
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/** `6:34` / `1:02:03` → 秒；解析不了返回 0。 */
export function parseDurationText(text: string): number {
  const parts = text.trim().split(':').map((part) => Number(part));
  if (!parts.length || parts.some((part) => !Number.isFinite(part))) return 0;
  return parts.reduce((total, part) => total * 60 + part, 0);
}

/**
 * 「Watched 3 days ago」/「3 天前看过」→ 近似时间戳。YouTube 历史只给相对时间，
 * 单位表意（月按 30 天、年按 365 天）误差远小于「导入时刻」，但拿不到就返回 undefined，
 * 让归档回退到「第一次看到它的时间」，不编造精确值。
 */
export function parseWatchedAgo(text: string | undefined, now = Date.now()): number | undefined {
  if (!text) return undefined;
  const day = 86_400_000;
  if (/今天|today/i.test(text)) return now;
  if (/昨天|yesterday/i.test(text)) return now - day;
  const match = text.match(/(\d+)\s*(分鐘|分钟|minute|小時|小时|hour|天|day|周|週|week|个月|個月|month|年|year)/i);
  if (!match) return undefined;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const unitMs: Record<string, number> = {
    分钟: 60_000, 分鐘: 60_000, minute: 60_000,
    小时: 3_600_000, 小時: 3_600_000, hour: 3_600_000,
    天: day, day,
    周: 7 * day, 週: 7 * day, week: 7 * day,
    个月: 30 * day, 個月: 30 * day, month: 30 * day,
    年: 365 * day, year: 365 * day,
  };
  const ms = unitMs[unit];
  return ms && amount > 0 ? now - amount * ms : undefined;
}

/**
 * 从 feed/history 的 ytInitialData（或 browse 续页响应）里取视频条目。响应层级随版本漂移，
 * 按 key 递归找 `videoRenderer` 最稳；广告、频道推荐等没有 videoId 的节点天然被跳过。
 */
export function extractHistoryItems(data: unknown, now = Date.now()): YouTubeHistoryVideo[] {
  const items: YouTubeHistoryVideo[] = [];
  const seen = new Set<string>();
  const textOf = (node: any): string => {
    if (!node || typeof node !== 'object') return '';
    if (typeof node.simpleText === 'string') return node.simpleText;
    if (Array.isArray(node.runs)) return node.runs.map((run: any) => String(run?.text ?? '')).join('');
    return '';
  };
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const record = node as Record<string, any>;
    const renderer = record.videoRenderer;
    if (renderer && typeof renderer === 'object' && typeof renderer.videoId === 'string' && VIDEO_ID_RE.test(renderer.videoId) && !seen.has(renderer.videoId)) {
      // 真实页面的署名随版位在 ownerText / shortBylineText / longBylineText 之间变化，逐个兜底。
      const byline = [renderer.ownerText, renderer.shortBylineText, renderer.longBylineText]
        .find((node) => Array.isArray(node?.runs) && node.runs.length);
      const ownerRun = byline?.runs[0];
      const canonical = typeof ownerRun?.navigationEndpoint?.browseEndpoint?.canonicalBaseUrl === 'string'
        ? ownerRun.navigationEndpoint.browseEndpoint.canonicalBaseUrl
        : undefined;
      // 「看过」的相对时间随版本在几个字段间移动，把候选都扫一遍，认得出哪个是观看时间就用它。
      const agoCandidates = [
        textOf(renderer.viewCountText),
        textOf(renderer.publishedTimeText),
        textOf(renderer.videoInfo),
      ];
      const watchedAt = agoCandidates.map((text) => parseWatchedAgo(text, now)).find(Boolean);
      seen.add(renderer.videoId);
      items.push({
        videoId: renderer.videoId,
        title: textOf(renderer.title),
        owner: String(ownerRun?.text ?? '') || textOf(renderer.longBylineText) || '',
        ownerUrl: normalizeOwnerUrl(canonical),
        cover: (() => {
          const thumbnails = Array.isArray(renderer.thumbnail?.thumbnails) ? renderer.thumbnail.thumbnails : [];
          return thumbnails.length ? String(thumbnails[thumbnails.length - 1]?.url ?? '') : '';
        })(),
        duration: parseDurationText(textOf(renderer.lengthText)),
        watchedAt: watchedAt || undefined,
      });
    }
    Object.values(record).forEach(visit);
  };
  visit(data);
  return items;
}

/** 续页令牌：feed/history 的第一页尾部带 continuationItemRenderer，后续用 browse 端点取。 */
export function extractHistoryContinuation(data: unknown): string {
  let token = '';
  const visit = (node: unknown): void => {
    if (token || Array.isArray(node) || !node || typeof node !== 'object') {
      if (Array.isArray(node)) node.forEach(visit);
      return;
    }
    const continuation = (node as Record<string, any>).continuationItemRenderer;
    const next = continuation?.continuationEndpoint?.continuationCommand?.token;
    if (typeof next === 'string' && next) {
      token = next;
      return;
    }
    Object.values(node as Record<string, unknown>).forEach(visit);
  };
  visit(data);
  return token;
}

/** 从 feed/history HTML 里抠出内联的 ytInitialData（页面渲染历史数据就在这里）。 */
export function extractInitialData(html: string): unknown | null {
  const marker = html.indexOf('ytInitialData');
  if (marker === -1) return null;
  const start = html.indexOf('{', marker);
  if (start === -1) return null;
  // 大括号配平：ytInitialData 后面紧跟 `;</script>`，字符串里可能出现大括号，必须逐字符扫描。
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < html.length; index++) {
    const char = html[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, index + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
