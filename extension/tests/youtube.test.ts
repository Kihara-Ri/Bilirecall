import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CLIENT_VERSION,
  YouTubeClient,
  chooseYouTubeTrack,
  collectTranscriptSegments,
  extractDefaultTrackId,
  extractHistoryContinuation,
  extractHistoryItems,
  extractInitialData,
  extractYouTubeTracks,
  isUsableYouTubeUrl,
  normalizeOwnerUrl,
  parseDurationText,
  parseJson3,
  parseWatchedAgo,
  transcriptParamsFromNext,
  type TranscriptContext,
} from '../src/lib/youtube';
import { NoSubtitles, TrackUnavailable, UnstableSubtitle } from '../src/lib/errors';
import { jsonResponse, mockFetch } from './helpers';
import type { Track } from '../src/lib/subtitle';

const noopSleep = async () => undefined;

function playerResponse(overrides: Record<string, unknown> = {}) {
  return {
    playabilityStatus: { status: 'OK' },
    videoDetails: {
      videoId: 'dQw4w9WgXcQ',
      title: 'Never Gonna Give You Up',
      author: 'Rick Astley',
      channelId: 'UCuAXFkgsw1L7xaCfnd5JJOw',
      lengthSeconds: '213',
      shortDescription: 'desc',
      thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/default.jpg', width: 120 }, { url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg', width: 1280 }] },
    },
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [
          {
            vssId: 'a.en',
            languageCode: 'en',
            kind: 'asr',
            baseUrl: 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&kind=asr',
            name: { simpleText: 'English (auto-generated)' },
          },
          {
            vssId: 'zh-Hans',
            languageCode: 'zh-Hans',
            baseUrl: 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=zh-Hans',
            name: { simpleText: '中文（简体）' },
          },
        ],
      },
    },
    ...overrides,
  };
}

const json3Body = () => ({
  events: [
    { tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: 'hello' }] },
    { tStartMs: 2000, dDurationMs: 2000, segs: [{ utf8: 'world' }] },
  ],
});

function timedtextResponse(body: unknown, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
}

function transcriptResponse(): unknown {
  return {
    actions: [
      {
        updateEngagementPanelAction: {
          content: {
            transcriptRenderer: {
              content: {
                transcriptSearchPanelRenderer: {
                  body: {
                    transcriptSegmentListRenderer: {
                      initialSegments: [
                        {
                          transcriptSegmentRenderer: {
                            startMs: '1000',
                            endMs: '3000',
                            snippet: { runs: [{ text: 'panel line one' }] },
                            startTimeText: '0:01',
                          },
                        },
                        {
                          transcriptSegmentRenderer: {
                            startMs: '3000',
                            endMs: '',
                            snippet: { runs: [{ text: 'panel line two' }] },
                            startTimeText: '0:03',
                          },
                        },
                      ],
                    },
                  },
                },
              },
            },
          },
        },
      },
    ],
  };
}

const track = (overrides: Partial<Track> = {}): Track => ({
  id: 'en',
  language: 'en',
  label: 'English',
  url: 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en',
  endpoint: '/youtubei/v1/player',
  source: 'youtube',
  isAI: false,
  ...overrides,
});

describe('youtube track extraction', () => {
  it('maps captionTracks to the shared Track shape', () => {
    const tracks = extractYouTubeTracks(playerResponse(), '/youtubei/v1/player');
    expect(tracks).toHaveLength(2);
    expect(tracks[0]).toMatchObject({ id: 'a.en', language: 'en', isAI: true, source: 'youtube' });
    expect(tracks[1]).toMatchObject({ id: 'zh-Hans', language: 'zh-Hans', isAI: false, label: '中文（简体）' });
  });

  it('drops tracks whose URL leaves youtube.com (hook messages are untrusted input)', () => {
    const hostile = playerResponse();
    hostile.captions.playerCaptionsTracklistRenderer.captionTracks[0].baseUrl = 'https://evil.example.com/api/timedtext?v=x';
    expect(extractYouTubeTracks(hostile, '/youtubei/v1/player')).toHaveLength(1);
  });

  it('returns nothing without a captions block', () => {
    expect(extractYouTubeTracks({ videoDetails: {} }, '/youtubei/v1/player')).toEqual([]);
  });
});

describe('youtube track selection', () => {
  it('prefers human captions over ASR within the same language', () => {
    const chosen = chooseYouTubeTrack([track({ id: 'a.en', isAI: true }), track({ id: 'en', isAI: false })], {});
    expect(chosen.id).toBe('en');
  });

  it('prefers the native-language default track for auto (the audio language, not a translation)', () => {
    // 视频原声是西语；en 是人工翻译轨，es 是 ASR 原生轨——auto 必须抓原生语言。
    const tracks = [track({ id: 'a.es', language: 'es', isAI: true }), track({ id: 'en', language: 'en' })];
    expect(chooseYouTubeTrack(tracks, { defaultTrackId: 'a.es' }).id).toBe('a.es');
    // 默认轨被语言过滤掉时，仍按 人工 > ASR 的顺序回退。
    expect(chooseYouTubeTrack(tracks, { language: 'en', defaultTrackId: 'a.es' }).id).toBe('en');
  });

  it('extracts the default caption track from audioTracks', () => {
    const response = {
      captions: {
        playerCaptionsTracklistRenderer: {
          audioTracks: [{ defaultCaptionTrackId: 'a.es' }, { defaultCaptionTrackId: '' }],
          captionTracks: [],
        },
      },
    };
    expect(extractDefaultTrackId(response)).toBe('a.es');
    expect(extractDefaultTrackId({})).toBe('');
  });

  it('filters by language and tolerates a bare prefix match', () => {
    expect(chooseYouTubeTrack([track({ language: 'en' }), track({ id: 'zh-Hans', language: 'zh-Hans' })], { language: 'zh' }).id).toBe('zh-Hans');
    expect(() => chooseYouTubeTrack([track({ language: 'en' })], { language: 'ko' })).toThrow(TrackUnavailable);
  });

  it('rejects unusable URLs before making a request', () => {
    expect(isUsableYouTubeUrl('//www.youtube.com/api/timedtext?v=x')).toBe(true);
    expect(isUsableYouTubeUrl('https://evil.example.com/timedtext')).toBe(false);
    expect(isUsableYouTubeUrl('')).toBe(false);
  });
});

describe('json3 parsing', () => {
  it('converts ms timings to seconds and merges rolling aAppend events', () => {
    const segments = parseJson3({
      events: [
        { tStartMs: 1000, dDurationMs: 2000, segs: [{ utf8: 'first ' }, { utf8: 'line' }] },
        { tStartMs: 1000, aAppend: 1, segs: [{ utf8: ' roll' }] },
        { tStartMs: 4000, segs: [{ utf8: 'second' }] },
        { tStartMs: 5000, wWinId: 1 },
      ],
    });
    expect(segments).toEqual([
      { from: 1, to: 3, content: 'first line roll' },
      { from: 4, to: 6, content: 'second' },
    ]);
  });

  it('defaults to a 2s cue when dDurationMs is missing', () => {
    const [only] = parseJson3({ events: [{ tStartMs: 2000, segs: [{ utf8: 'x' }] }] });
    expect(only.to - only.from).toBe(2);
  });

  it('refuses non-json3 payloads instead of returning half a transcript', () => {
    expect(() => parseJson3({ body: [] })).toThrow();
    expect(() => parseJson3({ events: [] })).toThrow();
  });
});

describe('watch history (feed/history)', () => {
  const historyRenderer = (videoId: string, title: string, watchedText: string) => ({
    videoRenderer: {
      videoId,
      title: { runs: [{ text: title }] },
      ownerText: {
        runs: [{ text: 'E2E Channel', navigationEndpoint: { browseEndpoint: { canonicalBaseUrl: '/@e2e' } } }],
      },
      lengthText: { simpleText: '6:34' },
      thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/x/default.jpg', width: 120 }, { url: 'https://i.ytimg.com/vi/x/hq720.jpg', width: 720 }] },
      viewCountText: { simpleText: watchedText },
    },
  });

  const historyData = (withContinuation: boolean) => ({
    contents: [
      { sectionListRenderer: { contents: [{ itemSectionRenderer: { contents: [historyRenderer('dQw4w9WgXcQ', '较早的视频', 'Watched 3 days ago'), historyRenderer('AbCdEfGhIjK', '刚看的视频', 'Watched 2 hours ago')] } }] } },
      ...(withContinuation
        ? [{ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: 'HISTORY-CONT' } } } }]
        : []),
    ],
  });

  it('walks ytInitialData for videoRenderer entries and parses timings', () => {
    const now = Date.parse('2026-09-26T12:00:00Z');
    const items = extractHistoryItems(historyData(false), now);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      videoId: 'dQw4w9WgXcQ',
      title: '较早的视频',
      owner: 'E2E Channel',
      ownerUrl: 'https://www.youtube.com/@e2e',
      duration: 394,
      cover: 'https://i.ytimg.com/vi/x/hq720.jpg',
    });
    // 相对时间近似：「3 days ago」→ now - 3 天。
    expect(Math.abs((items[0].watchedAt ?? 0) - (now - 3 * 86_400_000))).toBeLessThan(1000);
    expect(Math.abs((items[1].watchedAt ?? 0) - (now - 2 * 3_600_000))).toBeLessThan(1000);
  });

  it('falls back to shortBylineText when ownerText is absent (real history pages vary)', () => {
    const data = {
      contents: [
        {
          sectionListRenderer: {
            contents: [
              {
                itemSectionRenderer: {
                  contents: [
                    {
                      videoRenderer: {
                        videoId: 'dQw4w9WgXcQ',
                        title: { runs: [{ text: 't' }] },
                        shortBylineText: {
                          runs: [{ text: '频道名', navigationEndpoint: { browseEndpoint: { canonicalBaseUrl: '/@via-short' } } }],
                        },
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      ],
    };
    const [item] = extractHistoryItems(data);
    expect(item.owner).toBe('频道名');
    expect(item.ownerUrl).toBe('https://www.youtube.com/@via-short');
  });

  it('collects the continuation token for pagination', () => {
    expect(extractHistoryContinuation(historyData(true))).toBe('HISTORY-CONT');
    expect(extractHistoryContinuation(historyData(false))).toBe('');
  });

  it('extracts the inline ytInitialData from the feed HTML with brace balancing', () => {
    const payload = JSON.stringify(historyData(false));
    const html = `<html><script>var ytInitialData = ${payload};</script><script>var ytcfg={"a":"}"};</script></html>`;
    const data = extractInitialData(html);
    expect(data).toBeTruthy();
    expect(extractHistoryItems(data)).toHaveLength(2);
    expect(extractInitialData('<html>no data</html>')).toBeNull();
  });

  it('fetches the feed page and continuation pages through the client', async () => {
    const requests: Array<{ url: string; body?: unknown }> = [];
    const http = mockFetch((url, init) => {
      requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url === 'https://www.youtube.com/feed/history') {
        return new Response(`<html><script>var ytInitialData = ${JSON.stringify(historyData(true))};</script></html>`, { status: 200 });
      }
      if (url.includes('/youtubei/v1/browse')) {
        return jsonResponse({ appendContinuationItemsAction: { continuationItems: [historyRenderer('zzzzzzzzzzz', '第二页', 'Watched 1 week ago')] } });
      }
      return undefined;
    });
    const client = new YouTubeClient(http);
    const first = await client.historyPage();
    expect(first.items).toHaveLength(2);
    expect(first.more).toBe(true);
    expect(first.continuation).toBe('HISTORY-CONT');
    const second = await client.historyPage(first.continuation);
    expect(second.items.map((item) => item.videoId)).toEqual(['zzzzzzzzzzz']);
    expect(second.more).toBe(false);
    expect(requests[1].body).toMatchObject({ continuation: 'HISTORY-CONT' });
  });

  it('rejects host-spoofed owner URLs', () => {
    expect(normalizeOwnerUrl('/@handle')).toBe('https://www.youtube.com/@handle');
    expect(normalizeOwnerUrl('http://www.youtube.com/channel/UCx')).toBe('https://www.youtube.com/channel/UCx');
    expect(normalizeOwnerUrl('https://evil.example.com/@handle')).toBeUndefined();
    expect(normalizeOwnerUrl('javascript:alert(1)')).toBeUndefined();
  });

  it('parses durations and watched-ago text tolerantly', () => {
    expect(parseDurationText('6:34')).toBe(394);
    expect(parseDurationText('1:02:03')).toBe(3723);
    expect(parseDurationText('')).toBe(0);
    const now = Date.parse('2026-09-26T12:00:00Z');
    expect(parseWatchedAgo('今天', now)).toBe(now);
    expect(parseWatchedAgo('3 天前看过', now)).toBe(now - 3 * 86_400_000);
    expect(parseWatchedAgo('2 hours ago', now)).toBe(now - 2 * 3_600_000);
    expect(parseWatchedAgo('1,234 views')).toBeUndefined();
  });
});

describe('get_transcript response parsing', () => {
  it('walks the response tree for transcriptSegmentRenderer and fills missing endMs', () => {
    const segments = collectTranscriptSegments(transcriptResponse());
    expect(segments).toEqual([
      { from: 1, to: 3, content: 'panel line one' },
      // endMs 为空串（面板对收尾段常见）按 2 秒兜底，后续再用视频时长裁剪。
      { from: 3, to: 5, content: 'panel line two' },
    ]);
  });

  it('throws when the response has no segments', () => {
    expect(() => collectTranscriptSegments({ actions: [] })).toThrow();
  });

  it('finds the ready-made continuation token in the next response', () => {
    const params = 'CgtkUXc0dzlXZ1hjURIOQ2dBU0FtVnVHZ0ElM0QYASo';
    const next = {
      engagementPanels: [
        {
          engagementPanelSectionListRenderer: {
            panelIdentifier: 'engagement-panel-searchable-transcript',
            content: {
              continuationItemRenderer: {
                continuationEndpoint: {
                  commandMetadata: { webCommandMetadata: { apiUrl: '/youtubei/v1/get_transcript' } },
                  getTranscriptEndpoint: { params },
                },
              },
            },
          },
        },
      ],
    };
    expect(transcriptParamsFromNext(next)).toBe(params);
    expect(transcriptParamsFromNext({})).toBe('');
  });
});

describe('YouTubeClient.resolveSubtitle', () => {
  it('requires independent reads to agree on the timedtext body', async () => {
    const requested: string[] = [];
    let reads = 0;
    const http = mockFetch((url) => {
      requested.push(url);
      if (url.includes('/api/timedtext')) {
        reads += 1;
        return timedtextResponse(json3Body());
      }
      return undefined;
    });
    const result = await new YouTubeClient(http).resolveSubtitle(
      { videoId: 'dQw4w9WgXcQ', duration: 213 },
      { pageTracks: [track()], consensusReads: 2, sleep: noopSleep },
    );
    expect(reads).toBe(2);
    expect(result.observations).toBe(2);
    expect(result.plainText).toBe('hello\nworld');
    expect(result.track).toMatchObject({ id: 'en', language: 'en', source: 'youtube' });
    expect(result.availableTracks).toHaveLength(1);
    // json3 是追加参数，不是替换整个地址。
    expect(requested[0]).toContain('fmt=json3');
    expect(requested[0]).toContain('lang=en');
  });

  it('falls back to get_transcript when timedtext is POT-enforced (200 + empty body)', async () => {
    const calls: Array<{ url: string; body?: unknown }> = [];
    const http = mockFetch((url, init) => {
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.includes('/api/timedtext')) return timedtextResponse('');
      if (url.includes('get_transcript')) return jsonResponse(transcriptResponse());
      return undefined;
    });
    const transcript: TranscriptContext = { params: 'PANEL-PARAMS', visitorData: 'VIS', clientVersion: '2.20250910.01.00' };
    const result = await new YouTubeClient(http).resolveSubtitle(
      { videoId: 'dQw4w9WgXcQ', duration: 213 },
      { pageTracks: [track()], transcript, sleep: noopSleep },
    );
    expect(result.track.label).toBe('转录稿（面板）');
    expect(result.plainText).toBe('panel line one\npanel line two');
    // 回放请求必须带上页面捕获的上下文，与面板自身请求同一会话。
    const transcriptCall = calls.find((call) => call.url.includes('get_transcript'));
    expect(transcriptCall?.body).toMatchObject({ params: 'PANEL-PARAMS', context: { client: { visitorData: 'VIS', clientVersion: '2.20250910.01.00' } } });
    // 转录稿也要独立读取两次。
    expect(calls.filter((call) => call.url.includes('get_transcript'))).toHaveLength(2);
  });

  it('falls back to get_transcript when timedtext returns 403', async () => {
    const http = mockFetch((url) => {
      if (url.includes('/api/timedtext')) return timedtextResponse('', 403);
      if (url.includes('get_transcript')) return jsonResponse(transcriptResponse());
      return undefined;
    });
    const result = await new YouTubeClient(http).resolveSubtitle(
      { videoId: 'dQw4w9WgXcQ' },
      { pageTracks: [track()], transcript: { params: 'P' }, sleep: noopSleep },
    );
    expect(result.plainText).toContain('panel line one');
  });

  it('prefers the in-page fetch channel and only falls back to the SW when it fails', async () => {
    const swCalls: string[] = [];
    const http = mockFetch((url) => {
      swCalls.push(url);
      if (url.includes('/api/timedtext')) return timedtextResponse('');
      return undefined;
    });
    const pageCalls: string[] = [];
    const result = await new YouTubeClient(http).resolveSubtitle(
      { videoId: 'dQw4w9WgXcQ' },
      {
        pageTracks: [track()],
        transcript: { params: 'TOKEN', visitorData: 'LONG-VISITOR', clientVersion: '2.20260925.01.00', hl: 'ja', gl: 'JP' },
        pageFetch: async (context) => {
          pageCalls.push(context.params);
          return JSON.stringify(transcriptResponse());
        },
        sleep: noopSleep,
      },
    );
    // 页内通道成功：SW 一次都没发 get_transcript，且令牌原样透传。
    expect(result.plainText).toContain('panel line one');
    expect(pageCalls).toEqual(['TOKEN', 'TOKEN']); // 两次一致读取
    expect(swCalls.every((url) => !url.includes('get_transcript'))).toBe(true);

    // 页内通道失败：自动落回 SW 直连，两条路径凑齐一致读取。
    const http2 = mockFetch((url) => {
      if (url.includes('/api/timedtext')) return timedtextResponse('');
      if (url.includes('get_transcript')) return jsonResponse(transcriptResponse());
      return undefined;
    });
    const result2 = await new YouTubeClient(http2).resolveSubtitle(
      { videoId: 'dQw4w9WgXcQ' },
      {
        pageTracks: [track()],
        transcript: { params: 'P' },
        pageFetch: async () => {
          throw new Error('tab closed');
        },
        sleep: noopSleep,
      },
    );
    expect(result2.plainText).toContain('panel line one');
  });

  it('sends the panel headers on the SW-direct transcript request', async () => {
    const captured: Array<{ url: string; init?: RequestInit }> = [];
    const http = mockFetch((url, init) => {
      captured.push({ url, init });
      if (url.includes('/api/timedtext')) return timedtextResponse('');
      if (url.includes('get_transcript')) return jsonResponse(transcriptResponse());
      return undefined;
    });
    await new YouTubeClient(http).resolveSubtitle(
      { videoId: 'dQw4w9WgXcQ' },
      {
        pageTracks: [track()],
        transcript: { params: 'P', visitorData: 'LONG-VISITOR', clientVersion: '2.20260925.01.00', hl: 'ja', gl: 'JP' },
        sleep: noopSleep,
      },
    );
    const transcriptCall = captured.find((call) => call.url.includes('get_transcript'));
    const headers = (transcriptCall?.init?.headers ?? {}) as Record<string, string>;
    expect(headers['x-goog-visitor-id']).toBe('LONG-VISITOR');
    expect(headers['x-youtube-client-name']).toBe('1');
    expect(headers['x-youtube-client-version']).toBe('2.20260925.01.00');
    expect(headers['x-youtube-bootstrap-logged-in']).toBe('false');
    const body = JSON.parse(String(transcriptCall?.init?.body));
    expect(body.context.client).toMatchObject({ clientVersion: '2.20260925.01.00', hl: 'ja', gl: 'JP', visitorData: 'LONG-VISITOR' });
  });

  it('explains the environment gate when both transcript paths get a 400', async () => {
    const http = mockFetch((url) => {
      if (url.includes('/api/timedtext')) return timedtextResponse('');
      if (url.includes('get_transcript')) return jsonResponse({ error: { code: 400, message: 'Precondition check failed.' } }, 400);
      return undefined;
    });
    await expect(
      new YouTubeClient(http).resolveSubtitle(
        { videoId: 'dQw4w9WgXcQ' },
        { pageTracks: [track()], transcript: { params: 'P' }, sleep: noopSleep },
      ),
    ).rejects.toThrow('显示转录稿');
  });

  it('uses the InnerTube player as the track source when the page hook missed', async () => {
    let timedtextReads = 0;
    const http = mockFetch((url) => {
      if (url.includes('/youtubei/v1/player')) return jsonResponse(playerResponse());
      if (url.includes('/api/timedtext')) {
        timedtextReads += 1;
        return timedtextResponse(json3Body());
      }
      return undefined;
    });
    const result = await new YouTubeClient(http).resolveSubtitle({ videoId: 'dQw4w9WgXcQ' }, { sleep: noopSleep });
    // auto 时人工字幕（zh-Hans）优先于 ASR（a.en），与字幕质量一致。
    expect(result.track.id).toBe('zh-Hans');
    expect(timedtextReads).toBe(2);
  });

  it('refuses to trust unstable timedtext bodies when no transcript fallback exists', async () => {
    let reads = 0;
    const http = mockFetch((url) => {
      if (url.includes('/api/timedtext')) {
        reads += 1;
        return timedtextResponse({ events: [{ tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: `v${reads}` }] }] });
      }
      return undefined;
    });
    await expect(
      new YouTubeClient(http).resolveSubtitle({ videoId: 'dQw4w9WgXcQ' }, { pageTracks: [track()], sleep: noopSleep }),
    ).rejects.toBeInstanceOf(UnstableSubtitle);
  });

  it('reports a video without captions instead of hammering the API', async () => {
    const http = mockFetch((url) => jsonResponse(playerResponse({ captions: undefined })));
    await expect(new YouTubeClient(http).resolveSubtitle({ videoId: 'dQw4w9WgXcQ' }, { sleep: noopSleep })).rejects.toBeInstanceOf(NoSubtitles);
  });

  it('maps videoDetails to video info with the largest cover and https cover host checks', async () => {
    const client = new YouTubeClient(
      mockFetch((url) => (url.includes('/youtubei/v1/player') ? jsonResponse(playerResponse()) : undefined)),
    );
    const { info } = await client.player('dQw4w9WgXcQ');
    expect(info).toMatchObject({
      videoId: 'dQw4w9WgXcQ',
      title: 'Never Gonna Give You Up',
      owner: 'Rick Astley',
      duration: 213,
      cover: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg',
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    });
  });

  it('rejects a player response that bot-checks the session instead of returning empty tracks', async () => {
    const client = new YouTubeClient(
      mockFetch((url) =>
        jsonResponse(playerResponse({ playabilityStatus: { status: 'UNPLAYABLE', reason: 'Video unavailable' } })),
      ),
    );
    await expect(client.player('dQw4w9WgXcQ')).rejects.toThrow('UNPLAYABLE');
  });

  it('keeps the default InnerTube client version when the page did not provide one', () => {
    expect(DEFAULT_CLIENT_VERSION).toMatch(/^\d+\./);
  });
});


describe('native panel transcript capture', () => {
  const videoId = 'dQw4w9WgXcQ';
  const capture = (requestId: string, body = JSON.stringify(transcriptResponse()), id = videoId) => ({ videoId: id, requestId, body });
  const client = () => new YouTubeClient(mockFetch(() => jsonResponse({}, 400)));

  it('uses two independent panel responses without replaying the rejected API', async () => {
    const result = await client().resolveSubtitle({ videoId }, { panelTranscripts: [capture('one'), capture('two')] });
    expect(result.observations).toBe(2);
    expect(result.track.label).toBe('转录稿（页面捕获）');
    expect(result.segments).toEqual(collectTranscriptSegments(transcriptResponse()));
  });

  it('accepts a single page capture — it is exactly what the user sees on screen', async () => {
    const result = await client().resolveSubtitle({ videoId }, { panelTranscripts: [capture('one')] });
    expect(result.observations).toBe(1);
    expect(result.track.label).toBe('转录稿（页面捕获）');
  });

  it('keeps working timedtext preferred over a page capture (native track + language metadata)', async () => {
    const http = mockFetch(() => timedtextResponse(json3Body()));
    const result = await new YouTubeClient(http).resolveSubtitle({ videoId }, {
      panelTranscripts: [capture('one')], pageTracks: [track()], sleep: noopSleep,
    });
    expect(result.track.id).toBe(track().id);
    expect(result.observations).toBe(2);
  });

  it('does not count bridge replays as independent reads', async () => {
    // 同一 requestId 重放两次：去重后只有一次读取，采信单次但不得虚报 observations。
    const result = await client().resolveSubtitle({ videoId }, { panelTranscripts: [capture('one'), capture('one')] });
    expect(result.observations).toBe(1);
  });

  it('never fakes consensus across different videos or different transcript bodies', async () => {
    // 其它视频的捕获在进入客户端前已被 videoId 过滤；两份不同正文各自只有 1 次读取。
    const mixed = await client().resolveSubtitle({ videoId }, { panelTranscripts: [capture('one'), capture('two', undefined, 'abcXYZ12345')] });
    expect(mixed.observations).toBe(1);
    const divergent = await client().resolveSubtitle(
      { videoId },
      { panelTranscripts: [capture('one'), capture('two', JSON.stringify(transcriptResponse()).replace('panel line one', 'different body'))] },
    );
    expect(divergent.observations).toBe(1);
  });

  it('parses CC (timedtext) captures with the json3 parser', async () => {
    const result = await client().resolveSubtitle({ videoId }, {
      panelTranscripts: [{ videoId, requestId: 'cc-1', body: JSON.stringify(json3Body()), kind: 'timedtext' }],
    });
    expect(result.plainText).toBe('hello\nworld');
    expect(result.track.label).toBe('转录稿（页面捕获）');
  });

  it('reports page and SW failures separately without echoing sensitive errors', async () => {
    // 最终错误 = 风控指引 + 路径诊断（页内/后台各自的状态），但不回显端点原文里的敏感 token。
    await expect(new YouTubeClient(mockFetch((url) => url.includes('timedtext') ? timedtextResponse('') : jsonResponse({}, 400))).resolveSubtitle({ videoId }, {
      pageTracks: [track()], transcript: { params: 'P' },
      pageFetch: async () => { throw new Error('HTTP 400 secret-token'); },
    })).rejects.toThrow(/显示转录稿.*页内：HTTP 400；后台：HTTP 400/s);
    // pageFetch 的异常原文不进入错误（只取其状态语义），避免把页面上下文里的敏感串带出来。
    await expect(new YouTubeClient(mockFetch((url) => url.includes('timedtext') ? timedtextResponse('') : jsonResponse({}, 400))).resolveSubtitle({ videoId }, {
      pageTracks: [track()], transcript: { params: 'P' },
      pageFetch: async () => { throw new Error('HTTP 400 secret-token'); },
    })).rejects.not.toThrow('secret-token');
  });
});
