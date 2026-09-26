import type { ActionState, WatchStats } from './types';

export type ActionKind = 'like' | 'unlike' | 'coin' | 'favorite' | 'unfavorite' | 'share' | 'dislike';

export interface ActionSignal {
  kind: ActionKind;
  endpoint: string;
  at: number;
  bvid?: string;
  videoId?: string;
  active?: boolean;
  multiply?: number;
}

const ROUTES: Array<{ path: string; match: (url: URL, body: URLSearchParams) => ActionSignal | null }> = [
  {
    path: '/x/web-interface/archive/like',
    match: (_url, body) => {
      const like = body.get('like');
      if (like !== '0' && like !== '1') return null;
      return { kind: like === '1' ? 'like' : 'unlike', endpoint: 'like', at: Date.now(), active: like === '1' };
    },
  },
  {
    path: '/x/web-interface/coin/add',
    match: (_url, body) => {
      const multiply = Number(body.get('multiply') ?? '1');
      if (!Number.isFinite(multiply) || multiply <= 0) return null;
      return { kind: 'coin', endpoint: 'coin', at: Date.now(), multiply, active: true };
    },
  },
  {
    path: '/x/web-interface/share/add',
    match: () => ({ kind: 'share', endpoint: 'share', at: Date.now(), active: true }),
  },
  {
    path: '/x/v3/fav/resource/deal',
    match: (_url, body) => {
      const add = body.get('add_media_ids');
      const del = body.get('del_media_ids');
      const active = Boolean(add && add.length);
      if (!active && !del) return null;
      return { kind: active ? 'favorite' : 'unfavorite', endpoint: 'favorite', at: Date.now(), active };
    },
  },
];

/**
 * YouTube 的互动端点（InnerTube）。body 是 JSON：`{"context":…, "target":{"videoId":"…"}}`。
 * removelike 不说明移除的是赞还是踩，applyAction 里把两者都清掉，等下一次页面状态读取纠正。
 */
const YOUTUBE_ROUTES: Array<{ path: string; kind: ActionKind }> = [
  { path: '/youtubei/v1/like/like', kind: 'like' },
  { path: '/youtubei/v1/like/dislike', kind: 'dislike' },
  { path: '/youtubei/v1/like/removelike', kind: 'unlike' },
];

function classifyYouTube(rawUrl: string, rawBody: string | undefined): ActionSignal | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (!/(^|\.)youtube\.com$/i.test(url.hostname)) return null;
  const route = YOUTUBE_ROUTES.find((r) => url.pathname === r.path);
  if (!route) return null;
  let videoId = '';
  try {
    const body = JSON.parse(rawBody ?? '{}') as { target?: { videoId?: unknown } };
    if (typeof body.target?.videoId === 'string') videoId = body.target.videoId;
  } catch {
    /* 没有 body 或不是 JSON：仍然算一次对当前视频的操作（后台按当前页匹配） */
  }
  const signal: ActionSignal = { kind: route.kind, endpoint: route.kind, at: Date.now(), active: true };
  if (videoId) signal.videoId = videoId;
  return signal;
}

export function classifyAction(rawUrl: string, rawBody?: string): ActionSignal | null {
  const youtube = classifyYouTube(rawUrl, rawBody);
  if (youtube) return youtube;
  let url: URL;
  try {
    url = new URL(rawUrl, 'https://api.bilibili.com');
  } catch {
    return null;
  }
  // 只看 path 的话，任何域名的同名路径都会被当成“用户点了赞”。桥接消息可以被同源脚本伪造，
  // 所以这里连主机一起卡住：只有 B站 自己的接口才算数。
  if (!/(^|\.)bilibili\.com$/i.test(url.hostname)) return null;
  const route = ROUTES.find((r) => url.pathname === r.path);
  if (!route) return null;
  const body = new URLSearchParams(rawBody ?? '');
  const signal = route.match(url, body);
  if (!signal) return null;
  const bvid = body.get('bvid') ?? url.searchParams.get('bvid') ?? undefined;
  if (bvid) signal.bvid = bvid;
  return signal;
}

/** Only successful responses count; a failed like must not mark the video as liked. */
export function actionSucceeded(payload: unknown): boolean {
  return Boolean(payload && typeof payload === 'object' && (payload as { code?: number }).code === 0);
}

export function emptyActions(): ActionState {
  return { like: false, coin: 0, favorite: false, share: false, disliked: false };
}

export function emptyWatch(now = Date.now()): WatchStats {
  return { firstAt: now, lastAt: now, visits: 0, secondsWatched: 0, maxProgressRatio: 0, completed: false };
}

/** Local echo of an observed request. The API read that follows is the source of truth. */
export function applyAction(actions: ActionState, signal: ActionSignal): ActionState {
  const next: ActionState = { ...actions };
  switch (signal.kind) {
    case 'like':
      // 点「赞」会取消「踩」——YouTube 的按钮是互斥的；对 B站 记录 disliked 恒为 false，无影响。
      next.like = true;
      next.disliked = false;
      break;
    case 'unlike':
      // YouTube 的 removelike 不区分移除的是哪个；两个都清，等页面状态读取纠正。
      next.like = false;
      next.disliked = false;
      break;
    case 'dislike':
      next.disliked = true;
      next.like = false;
      break;
    case 'coin':
      // B站 allows at most 2 coins per video.
      next.coin = Math.min(2, Math.max(next.coin, signal.multiply ?? 1));
      break;
    case 'favorite':
      next.favorite = true;
      break;
    case 'unfavorite':
      next.favorite = false;
      break;
    case 'share':
      next.share = true;
      break;
  }
  return next;
}

/** True once the user acted on the video at least once (this is the capture trigger). */
export function hasAnyAction(actions: ActionState | undefined): boolean {
  if (!actions) return false;
  return actions.like || actions.coin > 0 || actions.favorite || actions.share || Boolean(actions.disliked);
}

export function describeActions(actions: ActionState): string[] {
  const parts: string[] = [];
  if (actions.like) parts.push('点赞');
  if (actions.disliked) parts.push('不喜欢');
  if (actions.coin) parts.push(`投币×${actions.coin}`);
  if (actions.favorite) parts.push('收藏');
  if (actions.share) parts.push('分享');
  return parts;
}

export function mergeWatch(current: WatchStats | undefined, update: Partial<WatchStats>): WatchStats {
  const base = current ?? emptyWatch(update.firstAt ?? update.lastAt ?? Date.now());
  return {
    firstAt: Math.min(base.firstAt, update.firstAt ?? base.firstAt),
    lastAt: Math.max(base.lastAt, update.lastAt ?? base.lastAt),
    visits: base.visits + (update.visits ?? 0),
    secondsWatched: Math.max(base.secondsWatched, update.secondsWatched ?? 0),
    maxProgressRatio: Math.max(base.maxProgressRatio, update.maxProgressRatio ?? 0),
    completed: base.completed || Boolean(update.completed),
  };
}
