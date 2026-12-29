import { describe, expect, it } from 'vitest';
import { fetchModels, parseBaseUrl, parseConnection, parseModels, providerFor } from '../src/lib/ai-connection';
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
  it('recognises providers from saved addresses, including older spellings', () => {
    expect(providerFor('https://api.openai.com/v1/').id).toBe('openai');
    expect(providerFor('https://api.deepseek.com').id).toBe('deepseek');
    expect(providerFor('https://opencode.ai/zen/go/v1').id).toBe('opencode-go');
    expect(providerFor('https://ai.example.com/v1').id).toBe('custom');
    expect(providerFor('').id).toBe('custom');
  });

  it('normalises an address and refuses ones Chrome could never grant', () => {
    expect(parseBaseUrl(' https://a.com/v1/chat/completions/ ')).toBe('https://a.com/v1');
    expect(parseBaseUrl('http://127.0.0.1:11434/v1')).toBe('http://127.0.0.1:11434/v1');
    for (const bad of ['', 'a.com', 'http://a.com/v1', 'ftp://a.com', 'https://u:p@a.com/v1', 'https://a.com/v1?key=1'])
      expect(() => parseBaseUrl(bad), bad).toThrow();
  });

  it('needs a key except for a local service', () => {
    expect(() => parseConnection({ baseUrl: 'https://a.com/v1', apiKey: ' ', model: 'm' })).toThrow(/密钥/);
    expect(() => parseConnection({ baseUrl: 'https://a.com/v1', apiKey: 'k', model: '' })).toThrow(/模型/);
    expect(parseConnection({ baseUrl: 'http://localhost:11434/v1', apiKey: '', model: ' m ' })).toEqual({
      baseUrl: 'http://localhost:11434/v1',
      apiKey: 'local',
      model: 'm',
    });
  });
});

describe('model lists', () => {
  it('keeps text models only, sorted by name', () => {
    const models = parseModels({
      data: [
        { id: 'z-chat', name: 'Zed' },
        { id: 'gpt-x' },
        { id: 'text-embedding-3' },
        { id: 'go-responses', type: 'responses' },
        { id: 'draw', architecture: { output_modalities: ['image'] } },
        { id: 'see-image-chat', name: 'Alpha', architecture: { output_modalities: ['text'] } },
        { id: 'bad id' },
        null,
      ],
    });
    expect(models.map((model) => model.id)).toEqual(['see-image-chat', 'gpt-x', 'z-chat']);
    expect(() => parseModels({ error: 'x' })).toThrow(/格式/);
    expect(() => parseModels({ data: [] })).toThrow(/没有/);
  });

  it('sends the key only where the list needs it', async () => {
    const { http, calls } = recorder(reply(200, { data: [{ id: 'a' }] }), reply(200, { data: [{ id: 'b', type: 'chat' }] }), reply(401, {}));
    await fetchModels('https://api.deepseek.com/v1', 'secret', http);
    await fetchModels('https://opencode.ai/inference/go/openai/v1', 'secret', http);
    expect(calls[0]).toMatchObject({ url: 'https://api.deepseek.com/v1/models', headers: { Authorization: 'Bearer secret' } });
    expect(calls[1]).toMatchObject({ url: 'https://opencode.ai/inference/go/v1/models', headers: {} });
    expect(calls[1].headers.Authorization).toBeUndefined();
    await expect(fetchModels('https://api.openai.com/v1', 'wrong', http)).rejects.toThrow(/密钥无效/);
  });
});

describe('chat requests', () => {
  const ok = () => reply(200, { choices: [{ message: { content: '{"summary":"好"}' } }] });

  it('drops an optional parameter the model refuses, for tests and summaries alike', async () => {
    const refusal = (name: string) => reply(400, { error: { message: `Unsupported parameter: '${name}'` } });
    const ping = recorder(refusal('max_tokens'), ok());
    await pingAi(settings(), ping.http);
    expect(ping.calls.map((call) => call.body.max_tokens)).toEqual([5, undefined]);
    const summary = recorder(refusal('temperature'), ok());
    const record = newRecord({ bvid: 'BV1xx411c7mD', aid: 1, cid: 2, title: 'T', owner: 'U', url: '' });
    expect((await summarize(record, settings(), summary.http)).summary).toBe('好');
    expect(summary.calls.map((call) => call.body.temperature)).toEqual([0.3, undefined]);
  });

  it('does not repeat other failures, and explains them', async () => {
    const { http, calls } = recorder(reply(401, { error: { message: 'bad key' } }));
    await expect(pingAi(settings(), http)).rejects.toThrow(/401.*密钥无效/);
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
