import type { PanelTranscript } from '../lib/messages';
import { MAX_TRANSCRIPT_BODY } from '../lib/bridge';

/**
 * YouTube watch/shorts 页面的 MAIN-world hook，与 bilibili 的 inject.ts 同一设计：
 * 在页面自己的请求里拿「权威数据」，后台不另起炉灶调 API。
 *
 * 捕获播放器元数据、面板令牌、会话上下文，以及原生 get_transcript 成功正文。
 * 正文按请求独立编号，最多缓冲四次；导航时清空，桥重放保留原编号。
 * 其余观察：
 *   1. `/youtubei/v1/player` 响应（含启动时页面内联的 ytInitialPlayerResponse）——
 *      videoDetails 元数据 + captions.captionTracks 轨道列表（timedtext 签名地址）；
 *   2. `/youtubei/v1/next` 响应里的 `getTranscriptEndpoint.params`——「显示转录稿」面板的
 *      现成续传令牌，作为 timedtext 被 POT 强制拒绝时的回退路径（见 lib/youtube.ts）；
 *   3. ytcfg 的客户端上下文（clientVersion / visitorData），让后台回放 get_transcript 时
 *      与页面自身请求同一会话。
 *
 * YouTube 是 SPA：站内切换视频不会重跑脚本，所以 player/next 的 fetch/XHR hook 是主来源，
 * window 上的内联变量只在 documentStart 后轮询一次且**必须与当前 URL 的 videoId 一致**
 * 才采纳（SPA 导航后旧值残留，误采会拿到上一支视频的字幕轨）。
 */
(() => {
  const SOURCE = 'bilivault-main';
  const PLAYER_PATH = '/youtubei/v1/player';
  const TRANSCRIPT_PATH = '/youtubei/v1/get_transcript';
  const NEXT_PATH = '/youtubei/v1/next';
  /** 互动写操作（点赞 / 踩 / 取消），与 B站 的 action 钩子同一套观察-回放机制。 */
  const ACTION_PATHS = ['/youtubei/v1/like/like', '/youtubei/v1/like/dislike', '/youtubei/v1/like/removelike'];

  function post(type: string, payload: unknown): void {
    try {
      window.postMessage({ source: SOURCE, type, payload }, '*');
    } catch {
      /* ignore */
    }
  }

  /**
   * ISOLATED 桥在 document_idle 才注册监听，而本脚本 document_start 就开始发首屏观察；
   * 先发的消息会没人接。桥就绪后会发 replay 请求，这里把最后一条观察重发一次。
   * 缓冲的只是「最后一次」状态，重放经桥的 sanitizer 校验，伪造 replay 最多多触发一次转发。
   */
  const lastObservations: Record<string, unknown> = {};
  let panelTranscripts: PanelTranscript[] = [];
  let navigation = 0;
  document.addEventListener('yt-navigate-start', () => {
    navigation += 1;
    panelTranscripts = [];
  });

  function inspectTranscript(body: string, videoId: string, generation: number, kind: PanelTranscript['kind'] = 'transcript'): void {
    if (!videoId || videoId !== currentUrlVideoId() || generation !== navigation) return;
    if (!body.trim() || body.length > MAX_TRANSCRIPT_BODY) return;
    const payload: PanelTranscript = { videoId, requestId: crypto.randomUUID(), body, kind };
    panelTranscripts = [...panelTranscripts.filter((item) => item.videoId === videoId), payload].slice(-8);
    post('page-transcript-body', payload);
  }

  window.addEventListener('message', (event: MessageEvent) => {
    if (event.source !== window) return;
    const data = event.data as { source?: string; type?: string };
    if (data?.source !== 'bilivault-bridge' || data.type !== 'replay') return;
    for (const payload of panelTranscripts) {
      if (payload.videoId === currentUrlVideoId()) post('page-transcript-body', payload);
    }
    for (const [type, payload] of Object.entries(lastObservations)) {
      if (payload) post(type, payload);
    }
  });

  function currentUrlVideoId(): string {
    if (location.pathname === '/watch') return new URLSearchParams(location.search).get('v') ?? '';
    const shorts = location.pathname.match(/^\/shorts\/([A-Za-z0-9_-]{11})/);
    return shorts ? shorts[1] : '';
  }

  function tracksFromPlayer(data: any): any[] {
    const list = data?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    if (!Array.isArray(list)) return [];
    return list
      .map((item: any) => {
        const name = item?.name ?? {};
        const label = String(
          name.simpleText ?? (Array.isArray(name.runs) ? name.runs.map((r: any) => String(r?.text ?? '')).join('') : ''),
        );
        return {
          id: String(item?.vssId ?? item?.languageCode ?? ''),
          language: typeof item?.languageCode === 'string' ? item.languageCode : '',
          label: label || String(item?.languageCode ?? ''),
          url: typeof item?.baseUrl === 'string' ? item.baseUrl : '',
          endpoint: PLAYER_PATH,
          source: 'youtube' as const,
          isAI: item?.kind === 'asr',
        };
      })
      .filter((t: any) => t.id && t.language && t.url);
  }

  /**
   * 播放器 audioTracks 指定的默认字幕轨 = 视频的原生语言（创作者上传或 ASR 的主语言）。
   * 「auto」抓原生语言就靠它；没有该字段时退回选轨启发式。
   */
  function defaultTrackId(data: any): string {
    const list = data?.captions?.playerCaptionsTracklistRenderer?.audioTracks;
    if (!Array.isArray(list)) return '';
    for (const track of list) {
      if (typeof track?.defaultCaptionTrackId === 'string' && track.defaultCaptionTrackId) return track.defaultCaptionTrackId;
    }
    return '';
  }

  let lastSnapshotFingerprint = '';
  let lastVideoFingerprint = '';

  /** player 响应 → snapshot（轨道）+ video（元数据）两条消息；与当前 URL 不符的响应忽略。 */
  function inspectPlayer(data: any): void {
    const videoId = String(data?.videoDetails?.videoId ?? '');
    if (!videoId || videoId !== currentUrlVideoId()) return;
    const tracks = tracksFromPlayer(data);
    const fingerprint = JSON.stringify([tracks.map((t: any) => [t.id, t.url]), defaultTrackId(data)]);
    if (fingerprint !== lastSnapshotFingerprint) {
      lastSnapshotFingerprint = fingerprint;
      const payload = {
        identity: { site: 'youtube', videoId },
        tracks,
        needLoginSubtitle: false,
        endpoint: PLAYER_PATH,
        defaultTrackId: defaultTrackId(data) || undefined,
        url: location.href,
        at: Date.now(),
      };
      lastObservations['page-snapshot'] = payload;
      post('page-snapshot', payload);
    }
    emitVideo(videoFromPlayer(data));
  }

  function videoFromPlayer(data: any): any {
    const details = data?.videoDetails;
    if (!details?.videoId) return null;
    const thumbnails = Array.isArray(details.thumbnail?.thumbnails) ? details.thumbnail.thumbnails : [];
    const microformat = data?.microformat?.playerMicroformatRenderer;
    const publishDate = typeof microformat?.publishDate === 'string' ? Date.parse(microformat.publishDate) : Number.NaN;
    return {
      identity: { site: 'youtube', videoId: details.videoId },
      title: String(details.title ?? ''),
      owner: String(details.author ?? ''),
      ownerUrl: typeof microformat?.ownerProfileUrl === 'string' && microformat.ownerProfileUrl
        ? microformat.ownerProfileUrl
        : typeof details.channelId === 'string' && details.channelId
          ? `https://www.youtube.com/channel/${details.channelId}`
          : undefined,
      cover: thumbnails.length ? String(thumbnails[thumbnails.length - 1]?.url ?? '') : '',
      duration: Number(details.lengthSeconds ?? 0) || 0,
      pubdate: Number.isFinite(publishDate) ? Math.round(publishDate / 1000) : undefined,
      description: String(details.shortDescription ?? ''),
      url: location.href,
      at: Date.now(),
    };
  }

  function emitVideo(video: any): void {
    if (!video?.identity?.videoId) return;
    const fingerprint = [video.identity.videoId, video.title, video.owner, video.cover, video.duration].join('|');
    if (fingerprint === lastVideoFingerprint) return;
    lastVideoFingerprint = fingerprint;
    lastObservations['page-video'] = video;
    post('page-video', video);
  }

  /**
   * frameworkUpdates 的 likeStatusEntity 是页面自己渲染的「当前账号对该视频的赞/踩状态」，
   * 是除点击钩子外唯一可靠的账号级互动来源（YouTube 没有对外的状态读取 API）。
   * key 形如 `entity-like-status-video-<videoId>`，targetVideoId 可能缺省，两种都认。
   */
  function likeStatusOf(data: any, videoId: string): string {
    const mutations = data?.frameworkUpdates?.entityBatchUpdate?.mutations;
    if (!Array.isArray(mutations)) return '';
    for (const mutation of mutations) {
      const entity = mutation?.payload?.likeStatusEntity;
      const status = typeof entity?.likeStatus === 'string' ? entity.likeStatus : '';
      if (!status) continue;
      const target =
        typeof entity?.targetVideoId === 'string' && entity.targetVideoId
          ? entity.targetVideoId
          : String(entity?.key ?? '').replace(/^entity-like-status-video-/, '');
      if (!target || target === videoId) return status;
    }
    return '';
  }

  /** next 响应 → 转录稿续传令牌 + ytcfg 客户端上下文 + 账号互动状态。 */
  function inspectNext(data: any): void {
    const videoId = String(data?.currentVideoEndpoint?.watchEndpoint?.videoId ?? '') || currentUrlVideoId();
    if (!videoId) return;
    const client = (window as any).ytcfg?.get?.('INNERTUBE_CONTEXT')?.client ?? {};
    const params = findTranscriptParams(data);
    if (params) {
      // visitorData 必须用 ytcfg 的长版会话令牌：next 响应 responseContext 里的是另一个
      // 短值，拿它回放 get_transcript 会被 400 拒绝（面板自身带的是长版）。
      const visitorData =
        typeof (window as any).ytcfg?.get?.('VISITOR_DATA') === 'string'
          ? (window as any).ytcfg.get('VISITOR_DATA')
          : data?.responseContext?.visitorData;
      const payload = {
        videoId,
        params,
        visitorData: typeof visitorData === 'string' ? visitorData : undefined,
        clientVersion: typeof client.clientVersion === 'string' ? client.clientVersion : undefined,
        hl: typeof client.hl === 'string' ? client.hl : undefined,
        gl: typeof client.gl === 'string' ? client.gl : undefined,
        at: Date.now(),
      };
      lastObservations['page-transcript'] = payload;
      post('page-transcript', payload);
    }
    const likeStatus = likeStatusOf(data, videoId);
    if (likeStatus === 'LIKE' || likeStatus === 'DISLIKE' || likeStatus === 'INDIFFERENT') {
      const payload = { videoId, likeStatus, at: Date.now() };
      lastObservations['page-actions'] = payload;
      post('page-actions', payload);
    }
  }

  /** 响应层级随版本漂移，按 key 递归找 getTranscriptEndpoint 最稳。 */
  function findTranscriptParams(node: unknown): string {
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = findTranscriptParams(child);
        if (found) return found;
      }
      return '';
    }
    if (!node || typeof node !== 'object') return '';
    const record = node as Record<string, any>;
    if (typeof record.getTranscriptEndpoint?.params === 'string') return record.getTranscriptEndpoint.params;
    for (const child of Object.values(record)) {
      const found = findTranscriptParams(child);
      if (found) return found;
    }
    return '';
  }

  const TIMEDTEXT_PATH = '/api/timedtext';
  /** timedtext 响应里的视频 ID 在 `v=` 参数上；缺了就当作当前页视频（同类失败会被下游 videoId 校验拦下）。 */
  function timedtextVideoId(url: string): string {
    try {
      return new URL(url, location.href).searchParams.get('v') ?? '';
    } catch {
      return '';
    }
  }

  // ---- fetch / XHR hook：与 bilibili inject 同一模式 ----
  function classify(url: string): 'player' | 'next' | 'action' | 'transcript' | 'timedtext' | null {
    try {
      const parsed = new URL(url, location.href);
      if (parsed.origin === location.origin && parsed.pathname === TRANSCRIPT_PATH) return 'transcript';
      // 播放器开着 CC 时自己会请求 timedtext：被动捕获它，用户不需要任何操作。
      if (parsed.origin === location.origin && parsed.pathname === TIMEDTEXT_PATH) return 'timedtext';
    } catch { return null; }
    if (url.includes(PLAYER_PATH)) return 'player';
    if (url.includes(NEXT_PATH)) return 'next';
    if (ACTION_PATHS.some((path) => url.includes(path))) return 'action';
    return null;
  }

  const originalFetch = window.fetch;
  if (typeof originalFetch === 'function') {
    window.fetch = function patchedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const kind = classify(url);
      const videoId = currentUrlVideoId();
      const generation = navigation;
      const result = originalFetch.call(window, input as RequestInfo, init);
      if (kind) {
        void result
          .then((response) => {
            if (kind === 'action') {
              // InnerTube 的互动写操作成功时就是 2xx；失败（4xx/5xx）不能点亮图标。
              if (!response.ok) return;
              post('action', { url, body: typeof init?.body === 'string' ? init.body : '', at: Date.now() });
              return;
            }
            if (!response.ok) return;
            void response
              .clone()
              .text()
              .then((text) => {
                if (kind === 'transcript') {
                  inspectTranscript(text, videoId, generation);
                  return;
                }
                if (kind === 'timedtext') {
                  inspectTranscript(text, timedtextVideoId(url) || videoId, generation, 'timedtext');
                  return;
                }
                let payload: any;
                try {
                  payload = JSON.parse(text);
                } catch {
                  return;
                }
                if (kind === 'player') inspectPlayer(payload);
                else inspectNext(payload);
              })
              .catch(() => undefined);
          })
          .catch(() => undefined);
      }
      return result;
    };
  }

  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function patchedOpen(this: XMLHttpRequest & { __bvUrl?: string }, method: string, url: string | URL, ...rest: any[]) {
    this.__bvUrl = typeof url === 'string' ? url : url.href;
    // @ts-expect-error forwarding the original overload
    return originalOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function patchedSend(this: XMLHttpRequest & { __bvUrl?: string; __bvRequestId?: string }, body?: Document | XMLHttpRequestBodyInit | null) {
    const kind = classify(this.__bvUrl ?? '');
    const videoId = currentUrlVideoId();
    const generation = navigation;
    const requestId = crypto.randomUUID();
    this.__bvRequestId = requestId;
    if (kind) {
      this.addEventListener('load', () => {
        if (this.__bvRequestId !== requestId) return;
        if (kind === 'action') {
          // status 在 [200, 300) 才算成功，语义与 fetch 分支一致。
          if (this.status < 200 || this.status >= 300) return;
          post('action', { url: this.__bvUrl ?? '', body: typeof body === 'string' ? body : '', at: Date.now() });
          return;
        }
        if (this.status < 200 || this.status >= 300) return;
        if (kind === 'transcript' || kind === 'timedtext') {
          const bodyText = this.responseType === 'json' ? JSON.stringify(this.response) : this.responseType === '' || this.responseType === 'text' ? this.responseText : '';
          if (kind === 'timedtext') inspectTranscript(bodyText, timedtextVideoId(this.__bvUrl ?? '') || videoId, generation, 'timedtext');
          else inspectTranscript(bodyText, videoId, generation);
          return;
        }
        const text = this.responseType === '' || this.responseType === 'text' ? this.responseText : '';
        let payload: any;
        try {
          payload = JSON.parse(text);
        } catch {
          return;
        }
        if (kind === 'player') inspectPlayer(payload);
        else inspectNext(payload);
      }, { once: true });
    }
    return originalSend.call(this, body as XMLHttpRequestBodyInit | null);
  };

  // ---- 首屏：documentStart 时页面脚本还没跑，轮询等内联数据出现 ----
  let polls = 0;
  const tick = (): void => {
    const page = (window as any);
    if (page.ytInitialPlayerResponse) inspectPlayer(page.ytInitialPlayerResponse);
    if (page.ytInitialData) inspectNext(page.ytInitialData);
    polls += 1;
    // 内联数据在首屏几百毫秒内就会出现；之后交给 fetch hook 跟进 SPA 导航，轮询尽快停。
    if (polls < 40) setTimeout(tick, 250);
  };
  tick();
})();
