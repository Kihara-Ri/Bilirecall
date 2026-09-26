import { buildSync } from 'esbuild';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const code = buildSync({ entryPoints: ['src/content/yt-inject.ts'], bundle: true, write: false, format: 'iife', platform: 'browser' }).outputFiles[0].text;
const endpoint = 'https://www.youtube.com/youtubei/v1/get_transcript';
const videoId = 'dQw4w9WgXcQ';

function setup() {
  const messages: { type: string; payload: { requestId: string; body: string } }[] = [];
  const windowListeners = new Map<string, (event: unknown) => void>();
  const documentListeners = new Map<string, () => void>();
  let complete!: (response: Response) => void;
  class XHR {
    open() {}
    send() {}
  }
  const window = {
    fetch: (_input?: string) => new Promise<Response>((resolve) => { complete = resolve; }),
    postMessage: (message: (typeof messages)[number]) => messages.push(message),
    addEventListener: (name: string, fn: (event: unknown) => void) => windowListeners.set(name, fn),
  };
  const location = { pathname: '/watch', search: `?v=${videoId}`, href: `https://www.youtube.com/watch?v=${videoId}`, origin: 'https://www.youtube.com' };
  runInNewContext(code, { window, location, document: { addEventListener: (name: string, fn: () => void) => documentListeners.set(name, fn) }, XMLHttpRequest: XHR, URL, URLSearchParams, crypto, setTimeout: () => 0 });
  return {
    window, messages, location,
    complete: (status = 200) => complete(new Response('{"fixture":true}', { status })),
    navigate: () => documentListeners.get('yt-navigate-start')?.(),
    replay: () => windowListeners.get('message')?.({ source: window, data: { source: 'bilivault-bridge', type: 'replay' } }),
    flush: async () => { await new Promise((resolve) => setTimeout(resolve, 10)); },
  };
}

describe('YouTube native response hook', () => {
  it('captures a successful response and preserves its ID on bridge replay', async () => {
    const env = setup();
    const pending = env.window.fetch.call(null, endpoint);
    env.complete();
    await pending;
    await env.flush();
    env.replay();
    expect(env.messages).toHaveLength(2);
    expect(env.messages[0].type).toBe('page-transcript-body');
    expect(env.messages[1].payload.requestId).toBe(env.messages[0].payload.requestId);
  });

  it('rejects errors and off-origin lookalikes', async () => {
    for (const [url, status] of [[endpoint, 400], ['https://example.com/youtubei/v1/get_transcript', 200]] as const) {
      const env = setup();
      const pending = env.window.fetch.call(null, url);
      env.complete(status);
      await pending;
      await env.flush();
      expect(env.messages).toHaveLength(0);
    }
  });

  it('discards in-flight responses after navigation, including returning to the same video', async () => {
    const env = setup();
    const pending = env.window.fetch.call(null, endpoint);
    env.navigate();
    env.complete();
    await pending;
    await env.flush();
    env.replay();
    expect(env.messages).toHaveLength(0);
  });
});
