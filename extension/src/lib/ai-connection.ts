import { BiliVaultError } from './errors';
import { REQUEST_TIMEOUT_MS, browserFetch, type FetchLike } from './http';

/** 模型连接的三要素；三项一起测试、一起保存，不会出现新地址配旧密钥。 */
export interface AiConnection {
  baseUrl: string;
  apiKey: string;
  model: string;
}
export interface AiModel {
  id: string;
  name: string;
}
export type AiProviderId = 'openai' | 'deepseek' | 'openrouter' | 'opencode-go' | 'custom';
export interface AiProvider {
  id: AiProviderId;
  name: string;
  baseUrl: string;
  /** 同一服务的其他写法，用来认出以前手填的地址。 */
  aliases?: string[];
  /** 模型列表地址；不填就是 baseUrl + /models。 */
  modelsUrl?: string;
  /** 模型列表不需要密钥，选中服务商就能直接加载。 */
  publicModels?: boolean;
  note?: string;
}

export const AI_PROVIDERS: AiProvider[] = [
  { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
  { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', aliases: ['https://api.deepseek.com'] },
  { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', publicModels: true },
  {
    id: 'opencode-go',
    name: 'OpenCode Go',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    aliases: ['https://opencode.ai/zen/go/v1'],
    modelsUrl: 'https://opencode.ai/inference/go/v1/models',
    publicModels: true,
    note: 'Go 面向编程助手，用于摘要前请确认它的使用范围。',
  },
  { id: 'custom', name: '自定义', baseUrl: '' },
];

export const trimBase = (value: string): string => value.trim().replace(/\/+$/, '');

export function providerFor(baseUrl: string): AiProvider {
  const base = trimBase(baseUrl);
  return AI_PROVIDERS.find((item) => item.baseUrl === base || item.aliases?.includes(base)) ?? AI_PROVIDERS[AI_PROVIDERS.length - 1];
}

const isLocal = (url: URL): boolean => url.hostname === 'localhost' || url.hostname === '127.0.0.1';

/** 校验并规整服务地址。范围与 manifest 的可选主机权限一致，超出的地址 Chrome 根本不会让授权。 */
export function parseBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(trimBase(value));
  } catch {
    throw new BiliVaultError('服务地址不是合法网址');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocal(url)))
    throw new BiliVaultError('服务地址要以 https:// 开头；本机服务可以用 http://localhost 或 http://127.0.0.1');
  if (url.username || url.password || url.search || url.hash) throw new BiliVaultError('服务地址不能带账号、参数或 #');
  // 直接粘贴完整接口地址很常见，去掉多余的结尾。
  return trimBase(url.href).replace(/\/chat\/completions$/, '');
}

/** 检查三项是否齐全；有问题时抛出可以直接给用户看的话。 */
export function parseConnection(input: AiConnection): AiConnection {
  const baseUrl = parseBaseUrl(input.baseUrl);
  // Ollama 等本机服务不校验密钥，但流水线以「有没有密钥」判断是否配置过，所以给一个占位值。
  const apiKey = input.apiKey.trim() || (isLocal(new URL(baseUrl)) ? 'local' : '');
  if (!apiKey) throw new BiliVaultError('请填写 API 密钥');
  if (/\s/.test(apiKey)) throw new BiliVaultError('API 密钥里有空格或换行，请重新复制');
  const model = input.model.trim();
  if (!model) throw new BiliVaultError('请选择模型');
  if (/\s/.test(model)) throw new BiliVaultError('模型 ID 不能有空格');
  return { baseUrl, apiKey, model };
}

/** 列表里混有画图、语音、向量模型；能确定不是文本对话的去掉，拿不准的保留。 */
function isTextModel(item: any): boolean {
  if (item.type && item.type !== 'chat' && item.type !== 'model') return false;
  const output = item.architecture?.output_modalities;
  if (Array.isArray(output)) return output.includes('text');
  return !/embed|whisper|tts|dall-e|image|audio|realtime|transcribe|moderation|sora|davinci|babbage|rerank/i.test(String(item.id));
}

export function parseModels(payload: unknown): AiModel[] {
  const data = (payload as any)?.data;
  if (!Array.isArray(data)) throw new BiliVaultError('服务返回的模型列表格式不对');
  const models = new Map<string, AiModel>();
  for (const item of data) {
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    if (!id || id.length > 200 || /\s/.test(id) || !isTextModel(item)) continue;
    const name = typeof item.name === 'string' ? item.name.trim().slice(0, 160) : '';
    models.set(id, { id, name: name || id });
  }
  if (!models.size) throw new BiliVaultError('服务没有返回可用的文本模型');
  return [...models.values()].sort((a, b) => a.name.localeCompare(b.name, 'en'));
}

/** 读取服务商的模型列表。不会产生模型调用，也就不会计费。 */
export async function fetchModels(baseUrl: string, apiKey: string, http: FetchLike = browserFetch): Promise<AiModel[]> {
  const provider = providerFor(baseUrl);
  const url = provider.modelsUrl ?? `${parseBaseUrl(baseUrl)}/models`;
  let response: Response;
  try {
    response = await http(url, {
      // 公开列表不带密钥：没必要就不发。
      headers: !provider.publicModels && apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      credentials: 'omit',
      cache: 'no-store',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new BiliVaultError('连不上服务，模型列表没有加载');
  }
  if (response.status === 401 || response.status === 403) throw new BiliVaultError('密钥无效或没有权限，模型列表没有加载');
  if (!response.ok) throw new BiliVaultError(`模型列表没有加载（HTTP ${response.status}）`);
  return parseModels(await response.json().catch(() => null));
}
