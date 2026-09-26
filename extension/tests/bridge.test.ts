import { describe, expect, it } from 'vitest';
import {
  MAX_TRACKS,
  MAX_TRANSCRIPT_BODY,
  sanitizePanelTranscript,
  actionFromBridge,
  identityKeyOf,
  positiveInt,
  sanitizeActionSignal,
  sanitizePageActions,
  sanitizeSnapshot,
  sanitizeTracks,
  sanitizeTranscript,
  sanitizeVideo,
  sanitizeWatch,
  validIdentity,
} from '../src/lib/bridge';

/**
 * 「同源任意脚本都能伪造 window.postMessage」的防线。
 * 这些用例就是攻击面清单：伪造身份、伪造动作、灌爆文本、刷观看次数都必须被挡下。
 */
const identity = { bvid: 'BV1xx411c7mD', aid: 123456, cid: 789, page: 1 };

describe('bridge identity validation', () => {
  it('accepts a well-formed identity and tags it bilibili', () => {
    expect(validIdentity(identity)).toEqual({ ...identity, site: 'bilibili' });
  });

  it('rejects anything that is not a real BV id', () => {
    for (const bvid of ['', 'BV', 'bv1xx411c7mD', 'BV1xx411c7m', 'AV123', 'BV1xx411c7mD;rm -rf /']) {
      expect(validIdentity({ ...identity, bvid })).toBeNull();
    }
    expect(validIdentity({ ...identity, bvid: 'BV1xx411c7mD' })).not.toBeNull();
  });

  it('requires positive integer aid/cid and never coerces strings', () => {
    expect(validIdentity({ ...identity, aid: 0 })).toBeNull();
    expect(validIdentity({ ...identity, cid: -1 })).toBeNull();
    expect(validIdentity({ ...identity, cid: 1.5 })).toBeNull();
    expect(validIdentity({ ...identity, aid: '123' })).toBeNull();
    expect(validIdentity({ ...identity, aid: Number.NaN })).toBeNull();
    expect(positiveInt(5, 10)).toBe(5);
    expect(positiveInt(11, 10)).toBeNull();
  });

  it('drops PGC pages that have no BV id instead of creating a keyless record', () => {
    // 以前会写成 key=`:cid` 的记录：列表匹配不上、Notion 视频ID 是空的。
    expect(validIdentity({ bvid: '', aid: 1, cid: 2 })).toBeNull();
    expect(sanitizeSnapshot({ identity: { bvid: '', aid: 1, cid: 2 }, tracks: [], at: 1 })).toBeNull();
    expect(sanitizeVideo({ identity: { bvid: '', aid: 1, cid: 2 }, title: 'T', owner: 'U' })).toBeNull();
    expect(sanitizeWatch({ identity: { bvid: '', aid: 1, cid: 2 }, secondsWatched: 1 })).toBeNull();
  });

  it('accepts the int53 aid/cid that B站 issues since 2025', () => {
    // 回归：上限曾是 int32(2147483647)，所有新视频的 identity 都被静默拒掉，
    // 页面捕获一条也落不了库（表现为“还没有捕获到视频”）。
    const modern = { bvid: 'BV1jWhD6mEwH', aid: 117335100756434, cid: 41799715754, page: 1 };
    const validated = { ...modern, site: 'bilibili' as const };
    expect(validIdentity(modern)).toEqual(validated);
    expect(sanitizeSnapshot({ identity: modern, tracks: [], at: 1 })?.identity).toEqual(validated);
    expect(sanitizeVideo({ identity: modern, title: 'T', owner: 'U' })?.identity).toEqual(validated);
    expect(sanitizeWatch({ identity: modern, secondsWatched: 1 })?.identity).toEqual(validated);
  });

  it('rejects integers beyond the safe range instead of storing a corrupted id', () => {
    expect(validIdentity({ ...identity, aid: Number.MAX_SAFE_INTEGER + 1 })).toBeNull();
    expect(validIdentity({ ...identity, cid: 1e16 })).toBeNull();
  });

  it('survives junk in place of the payload', () => {
    for (const junk of [null, undefined, 0, 'snapshot', [], { identity: null }]) {
      expect(sanitizeSnapshot(junk)).toBeNull();
      expect(sanitizeVideo(junk)).toBeNull();
      expect(sanitizeWatch(junk)).toBeNull();
    }
  });
});

describe('bridge youtube identity', () => {
  const videoId = 'dQw4w9WgXcQ';

  it('accepts an 11-char videoId and normalizes the shape', () => {
    expect(validIdentity({ site: 'youtube', videoId })).toEqual({ site: 'youtube', videoId });
    // 消息里其它字段一律丢弃：youtube 身份只有 videoId。
    expect(validIdentity({ site: 'youtube', videoId, aid: 1, cid: 2 })).toEqual({ site: 'youtube', videoId });
    expect(identityKeyOf({ site: 'youtube', videoId })).toBe(`yt:${videoId}`);
  });

  it('rejects malformed videoIds', () => {
    for (const bad of ['', 'short', 'way-too-long-video-id', 'has space-----', null, 42]) {
      expect(validIdentity({ site: 'youtube', videoId: bad as unknown as string })).toBeNull();
    }
    // 没有合法 videoId 的 youtube 身份绝不落库。
    expect(sanitizeSnapshot({ identity: { site: 'youtube', videoId: 'nope' }, tracks: [], at: 1 })).toBeNull();
    expect(sanitizeVideo({ identity: { site: 'youtube', videoId: 'nope' }, title: 'T', owner: 'U' })).toBeNull();
    expect(sanitizeWatch({ identity: { site: 'youtube', videoId: 'nope' }, secondsWatched: 1 })).toBeNull();
  });

  it('treats a missing site as bilibili (old inject script shape stays readable)', () => {
    expect(validIdentity({ bvid: 'BV1xx411c7mD', aid: 1, cid: 2 })).toEqual({ site: 'bilibili', bvid: 'BV1xx411c7mD', aid: 1, cid: 2, page: 1 });
    expect(identityKeyOf({ bvid: 'BV1xx411c7mD', aid: 1, cid: 2 })).toBe('BV1xx411c7mD:2');
  });

  it('accepts youtube caption tracks and keeps the source tag', () => {
    const tracks = sanitizeTracks([
      { id: 'a.en', language: 'en', label: 'English (auto)', url: 'https://www.youtube.com/api/timedtext?v=x', endpoint: '/youtubei/v1/player', source: 'youtube', isAI: true },
    ]);
    expect(tracks).toHaveLength(1);
    expect(tracks[0]).toMatchObject({ id: 'a.en', source: 'youtube', isAI: true });
  });

  it('validates the transcript continuation token payload', () => {
    expect(sanitizeTranscript({ videoId: 'dQw4w9WgXcQ', params: 'P'.repeat(300), visitorData: 'V', clientVersion: '2.x', at: 1 })).toEqual({
      videoId: 'dQw4w9WgXcQ',
      params: 'P'.repeat(300),
      visitorData: 'V',
      clientVersion: '2.x',
      at: 1,
    });
    expect(sanitizeTranscript({ videoId: 'dQw4w9WgXcQ', params: 'x'.repeat(2000) })?.params).toHaveLength(1024);
    for (const bad of [null, {}, { videoId: 'nope', params: 'P' }, { videoId: 'dQw4w9WgXcQ' }, { videoId: 'dQw4w9WgXcQ', params: '' }]) {
      expect(sanitizeTranscript(bad)).toBeNull();
    }
  });

  it('accepts only the three likeStatus enums for page actions', () => {
    expect(sanitizePageActions({ videoId: 'dQw4w9WgXcQ', likeStatus: 'LIKE', at: 1 })).toEqual({ videoId: 'dQw4w9WgXcQ', likeStatus: 'LIKE', at: 1 });
    expect(sanitizePageActions({ videoId: 'dQw4w9WgXcQ', likeStatus: 'INDIFFERENT' })?.likeStatus).toBe('INDIFFERENT');
    for (const bad of [
      { videoId: 'dQw4w9WgXcQ', likeStatus: 'LOVE' },
      { videoId: 'dQw4w9WgXcQ' },
      { videoId: 'nope', likeStatus: 'LIKE' },
      null,
      'LIKE',
    ]) {
      expect(sanitizePageActions(bad)).toBeNull();
    }
  });

  it('passes through the native-language default track id on snapshots', () => {
    const snapshot = sanitizeSnapshot({
      identity: { site: 'youtube', videoId: 'dQw4w9WgXcQ' },
      tracks: [],
      defaultTrackId: 'a.es',
      at: 1,
    });
    expect(snapshot?.defaultTrackId).toBe('a.es');
    // 过长的伪造值被截断而不是照收。
    expect(sanitizeSnapshot({ identity, tracks: [], defaultTrackId: 'x'.repeat(500), at: 1 })?.defaultTrackId).toHaveLength(64);
  });
});

describe('bridge payload limits', () => {
  it('caps the track list and its fields', () => {
    const many = Array.from({ length: 99 }, (_, i) => ({
      id: 'i' + i,
      language: 'ai-zh',
      label: 'L'.repeat(5000),
      url: 'https://aisubtitle.hdslb.com/x.json',
      endpoint: 'e',
      source: 'page',
      isAI: true,
    }));
    const tracks = sanitizeTracks(many);
    expect(tracks).toHaveLength(MAX_TRACKS);
    expect(tracks[0].label.length).toBe(300);
    // 缺字段的轨道直接丢掉，不给 chooseTrack 送半成品。
    expect(sanitizeTracks([{ id: '1', language: 'zh' }])).toEqual([]);
    expect(sanitizeTracks('not-an-array')).toEqual([]);
  });

  it('truncates forged text instead of storing it whole', () => {
    const video = sanitizeVideo({ identity, title: 'T'.repeat(9000), owner: 'U', description: 'D'.repeat(9000), category: 'C' });
    expect(video?.title.length).toBe(300);
    expect(video?.description?.length).toBe(5000);
    expect(video?.category).toBe('C');
    // 标题与 UP主 都没有的“视频”没有信息量，不建记录。
    expect(sanitizeVideo({ identity, title: '', owner: '' })).toBeNull();
  });

  it('clamps playback numbers and visit counts', () => {
    const watch = sanitizeWatch({
      identity,
      secondsWatched: 9e9,
      progressRatio: 42,
      position: -5,
      completed: 1,
      visits: 999,
      at: 1,
      url: 'https://www.bilibili.com/video/BV1xx411c7mD/',
    });
    expect(watch).toMatchObject({ secondsWatched: 172_800, progressRatio: 1, completed: true, visits: 1 });
    expect(watch?.position).toBeUndefined();
    expect(sanitizeWatch({ identity, secondsWatched: Number.NaN, progressRatio: Number.NaN })?.secondsWatched).toBe(0);
  });
});

describe('bridge action filter', () => {
  it('accepts the four known endpoints only', () => {
    const like = actionFromBridge({ url: 'https://api.bilibili.com/x/web-interface/archive/like', body: 'bvid=BV1xx411c7mD&like=1' });
    expect(like).toMatchObject({ kind: 'like', active: true, bvid: 'BV1xx411c7mD' });
    expect(actionFromBridge({ url: 'https://api.bilibili.com/x/web-interface/archive/like', body: 'bvid=BV1xx411c7mD&like=2' })).toBeNull();
    expect(actionFromBridge({ url: 'https://evil.example.com/x/web-interface/archive/like', body: 'like=1' })).toBeNull();
    expect(actionFromBridge({ url: 'https://api.bilibili.com/x/web-interface/archive/like' })).toBeNull();
    expect(actionFromBridge('like')).toBeNull();
  });

  it('drops a forged bvid instead of letting it match another record', () => {
    const signal = actionFromBridge({ url: 'https://api.bilibili.com/x/web-interface/share/add', body: 'bvid=x' });
    expect(signal?.kind).toBe('share');
    expect(signal?.bvid).toBeUndefined();
  });

  it('re-validates what the content script sends to the worker', () => {
    expect(sanitizeActionSignal({ kind: 'coin', endpoint: 'coin', at: 1, multiply: 9, bvid: 'nope' })).toEqual({
      kind: 'coin',
      endpoint: 'coin',
      at: 1,
      active: false,
      multiply: 2,
    });
    expect(sanitizeActionSignal({ kind: 'drop-table' })).toBeNull();
    expect(sanitizeActionSignal(null)).toBeNull();
  });
});


describe('panel transcript boundary', () => {
  const payload = { videoId: 'dQw4w9WgXcQ', requestId: 'one', body: '{"actions":[]}' };
  it('accepts bounded captures, drops extra fields and defaults kind to transcript', () => {
    expect(sanitizePanelTranscript({ ...payload, cookie: 'never forwarded' })).toEqual({ ...payload, kind: 'transcript' });
    expect(sanitizePanelTranscript({ ...payload, kind: 'timedtext' })?.kind).toBe('timedtext');
    // 伪造的 kind 归一为 transcript，不让任意字符串进入解析分支。
    expect(sanitizePanelTranscript({ ...payload, kind: 'eval()' })?.kind).toBe('transcript');
  });
  it('rejects invalid identities, missing request IDs and oversized bodies without truncating', () => {
    expect(sanitizePanelTranscript({ ...payload, videoId: 'invalid' })).toBeNull();
    expect(sanitizePanelTranscript({ ...payload, requestId: '' })).toBeNull();
    expect(sanitizePanelTranscript({ ...payload, body: 'x'.repeat(MAX_TRANSCRIPT_BODY + 1) })).toBeNull();
  });
});
