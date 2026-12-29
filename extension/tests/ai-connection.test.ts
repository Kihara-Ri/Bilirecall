import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { fetchModels, maskKey, parseBaseUrl, parseConnection, providerFor } from '../src/lib/ai-connection';
import { COMMON_VENDORS, groupByVendor, shortModelName } from '../src/lib/model-vendors';
import { pingAi, summarize } from '../src/lib/ai';
import type { FetchLike } from '../src/lib/http';
import { newRecord } from '../src/lib/store';
import { DEFAULT_SETTINGS, type Settings } from '../src/lib/types';

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const settings = (over: Partial<Settings['ai']> = {}): Settings => ({
  ...DEFAULT_SETTINGS,
  ai: { ...DEFAULT_SETTINGS.ai, enabled: true, apiKey: 'k', baseUrl: 'https://ai.example.com/v1', model: 'm', ...over },
});
function recorder(...responses: Response[]) {
  const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
  const http: FetchLike = async (url, init) => {
    calls.push({ url, headers: init?.headers as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return responses.shift()!;
  };
  return { http, calls };
}

describe('connection form input', () => {
  it('recognises the two presets; everything else is custom', () => {
    expect(providerFor('https://openrouter.ai/api/v1/')).toBe('openrouter');
    expect(providerFor('https://opencode.ai/inference/go/openai/v1')).toBe('opencode-go');
    // 升级前保存的 OpenAI、DeepSeek 等地址归到自定义，原样可用。
    expect(providerFor('https://api.openai.com/v1')).toBe('custom');
    expect(providerFor('')).toBeUndefined();
  });

  it('normalises an address and refuses ones Chrome could never grant', () => {
    expect(parseBaseUrl(' https://a.com/v1/ ')).toBe('https://a.com/v1');
    expect(parseBaseUrl('http://127.0.0.1:11434/v1')).toBe('http://127.0.0.1:11434/v1');
    for (const bad of ['', 'a.com', 'http://a.com/v1', 'ftp://a.com', 'https://u:p@a.com/v1', 'https://a.com/v1?key=1'])
      expect(() => parseBaseUrl(bad), bad).toThrow();
  });

  it('needs all three values', () => {
    const base = 'https://a.com/v1';
    expect(() => parseConnection({ baseUrl: base, apiKey: ' ', model: 'm' })).toThrow(/API Key/);
    expect(() => parseConnection({ baseUrl: base, apiKey: 'a b', model: 'm' })).toThrow(/空白/);
    expect(() => parseConnection({ baseUrl: base, apiKey: 'k', model: '' })).toThrow(/模型 ID/);
    expect(parseConnection({ baseUrl: `${base}/`, apiKey: ' k ', model: ' m ' })).toEqual({ baseUrl: base, apiKey: 'k', model: 'm' });
  });

  it('masks a key without revealing a usable one', () => {
    expect(maskKey('sk-demo-0123456789abcd')).toBe('sk-d••••abcd');
    expect(maskKey('0123456789')).toBe('••••6789');
    expect(maskKey('short')).toBe('••••');
  });
});

describe('model lists', () => {
  const text = { input_modalities: ['text'], output_modalities: ['text'] };
  const load = (provider: 'openrouter' | 'opencode-go', response: Response) => {
    const { http, calls } = recorder(response);
    return { calls, models: fetchModels(provider, new AbortController().signal, http) };
  };

  it('keeps text models, sorted by name, without sending a key', async () => {
    const { calls, models } = load('openrouter', reply(200, {
      data: [
        { id: 'z/z', name: 'Zed', architecture: text },
        { id: 'a/draw', name: 'Draw', architecture: { ...text, output_modalities: ['image'] } },
        { id: 'a/a', name: 'Alpha', architecture: text },
        { id: 'bad id', architecture: text },
        null,
      ],
    }));
    expect((await models).map((model) => model.id)).toEqual(['a/a', 'z/z']);
    expect(calls[0].url).toBe('https://openrouter.ai/api/v1/models');
    expect(calls[0].headers).toBeUndefined();
    const go = load('opencode-go', reply(200, { data: [{ id: 'x', type: 'chat' }, { id: 'y', type: 'responses' }] }));
    expect(await go.models).toEqual([{ id: 'x', name: 'x' }]);
  });

  it('says why a list could not be used', async () => {
    await expect(load('openrouter', reply(503, {})).models).rejects.toThrow(/503/);
    await expect(load('openrouter', reply(200, { error: 'x' })).models).rejects.toThrow(/格式无效/);
    await expect(load('openrouter', reply(200, { data: [] })).models).rejects.toThrow(/没有返回/);
  });
});

describe('model vendors', () => {
  it('groups by company, common ones first', () => {
    const groups = groupByVendor([
      { id: 'acme/one', name: 'Acme Labs: One' },
      { id: 'kimi-k3', name: 'Kimi K3' },
      { id: '~deepseek/latest', name: 'DeepSeek: Latest' },
      { id: 'deepseek/v4', name: 'DeepSeek: V4' },
    ]);
    expect(groups.map((group) => [group.name, group.models.length])).toEqual([['DeepSeek', 2], ['Moonshot', 1], ['Acme Labs', 1]]);
    expect(shortModelName({ id: 'deepseek/v4', name: 'DeepSeek: V4' })).toBe('V4');
  });

  it('ships a logo for every common company', () => {
    for (const key of COMMON_VENDORS) expect(existsSync(`public/providers/vendor-${key}.svg`), key).toBe(true);
  });
});

describe('chat requests', () => {
  const ok = () => reply(200, { choices: [{ message: { content: '{"summary":"好"}' } }] });

  it('drops an optional parameter the model refuses, for tests and summaries alike', async () => {
    const refusal = (name: string) => reply(400, { error: { message: `Unsupported parameter: '${name}'` } });
    const ping = recorder(refusal('max_tokens'), ok());
    await pingAi(settings(), ping.http);
    expect(ping.calls.map((call) => call.body.max_tokens)).toEqual([1, undefined]);
    const summary = recorder(refusal('temperature'), ok());
    const record = newRecord({ bvid: 'BV1xx411c7mD', aid: 1, cid: 2, title: 'T', owner: 'U', url: '' });
    expect((await summarize(record, settings(), summary.http)).summary).toBe('好');
    expect(summary.calls.map((call) => call.body.temperature)).toEqual([0.3, undefined]);
  });

  it('does not repeat other failures, and explains them', async () => {
    const { http, calls } = recorder(reply(401, { error: { message: 'bad key' } }));
    await expect(pingAi(settings(), http)).rejects.toThrow(/401.*核对 API Key/);
    expect(calls).toHaveLength(1);
  });

  it('accepts an empty reply in a test but not a response without choices', async () => {
    await expect(pingAi(settings(), recorder(reply(200, { choices: [{ message: { content: null } }] })).http)).resolves.toBe('m');
    await expect(pingAi(settings(), recorder(reply(200, { error: 'x' })).http)).rejects.toThrow(/有效/);
  });

  it('labels OpenCode Go sessions and nobody else', async () => {
    const go = recorder(ok());
    await pingAi(settings({ baseUrl: 'https://opencode.ai/inference/go/openai/v1' }), go.http);
    expect(go.calls[0].headers['x-opencode-session']).toMatch(/^recall_/);
    const other = recorder(ok());
    await pingAi(settings(), other.http);
    expect(other.calls[0].headers['x-opencode-session']).toBeUndefined();
  });
});
