import { BiliVaultError } from './errors';
import { browserFetch, type FetchLike } from './http';

/** 模型连接的三要素；三项一起测试、一起保存，不会出现新地址配旧 Key。 */
export interface AiConnection {
  baseUrl: string;
  apiKey: string;
  model: string;
}
export interface AiModel {
  id: string;
  name: string;
}

// 服务商、模型筛选与校验规则移植自用户的另一个扩展 Subtext（provider-catalog / api-config），两边行为保持一致。
const PRESETS = {
  'opencode-go': {
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    modelsUrl: 'https://opencode.ai/inference/go/v1/models',
  },
  openrouter: {
    baseUrl: 'https://openrouter.ai/api/v1',
    modelsUrl: 'https://openrouter.ai/api/v1/models',
  },
} as const;

export type PresetProvider = keyof typeof PRESETS;
export type AiProviderId = PresetProvider | 'custom';

export const PROVIDER_NAMES: Record<AiProviderId, string> = {
  'opencode-go': 'OpenCode Go',
  openrouter: 'OpenRouter',
  custom: '自定义 API',
};
export const MODEL_LIST_TIMEOUT_MS = 12_000;

export const presetBaseUrl = (provider: PresetProvider): string => PRESETS[provider].baseUrl;

const trimBase = (value: string): string => value.trim().replace(/\/+$/, '');

export function providerFor(baseUrl: string): AiProviderId | undefined {
  const base = trimBase(baseUrl);
  if (!base) return undefined;
  if (base === PRESETS['opencode-go'].baseUrl) return 'opencode-go';
  if (base === PRESETS.openrouter.baseUrl) return 'openrouter';
  return 'custom';
}

export function isOpenCodeGo(baseUrl: string): boolean {
  const base = trimBase(baseUrl);
  return base === PRESETS['opencode-go'].baseUrl || base === 'https://opencode.ai/zen/go/v1';
}

/** 校验并规整 API 地址。范围与 manifest 的可选主机权限一致，超出的地址 Chrome 根本不会让授权。 */
export function parseBaseUrl(value: string): string {
  const raw = value.trim();
  if (!raw) throw new BiliVaultError('模型 API 地址不能为空');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BiliVaultError('模型 API 地址不是合法 URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new BiliVaultError('模型 API 地址只接受 https://，或本机的 http://');
  if (url.protocol === 'http:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1')
    throw new BiliVaultError('http:// 只允许 127.0.0.1 或 localhost 回环地址');
  if (url.username || url.password) throw new BiliVaultError('模型 API 地址不能包含用户名或密码');
  if (url.search || url.hash) throw new BiliVaultError('模型 API 地址不能包含查询参数或片段');
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
}

function modelProblem(model: string): string | null {
  if (!model) return '模型 ID 不能为空；请填写服务商实际提供的 ID';
  if (model.length > 200) return '模型 ID 不能超过 200 个字符';
  return /\s/.test(model) ? '模型 ID 不能包含空白字符' : null;
}

/** 检查三项是否齐全；有问题时抛出可以直接给用户看的话。 */
export function parseConnection(input: AiConnection): AiConnection {
  const baseUrl = parseBaseUrl(input.baseUrl);
  const model = input.model.trim();
  const problem = modelProblem(model);
  if (problem) throw new BiliVaultError(problem);
  const apiKey = input.apiKey.trim();
  if (!apiKey) throw new BiliVaultError('请填写所选服务商的 API Key。');
  if (/\s/.test(apiKey)) throw new BiliVaultError('API Key 不能包含空白字符');
  return { baseUrl, apiKey, model };
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

function supportsTextChat(provider: PresetProvider, item: Record<string, unknown>): boolean {
  // OpenCode 的统一接口会替 chat 类模型转换协议，其他类型走不通。
  if (provider === 'opencode-go') return item.type === 'chat';
  const { input_modalities: input, output_modalities: output } = record(item.architecture);
  return Array.isArray(input) && input.includes('text') && Array.isArray(output) && output.includes('text');
}

/** 读取服务商公开的模型列表：不需要 Key，也就不发送 Key。 */
export async function fetchModels(
  provider: PresetProvider,
  signal: AbortSignal,
  http: FetchLike = browserFetch,
): Promise<AiModel[]> {
  const response = await http(PRESETS[provider].modelsUrl, {
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    signal,
  });
  if (!response.ok) throw new BiliVaultError(`模型列表加载失败（HTTP ${response.status}）。`);
  const data = record(await response.json().catch(() => undefined)).data;
  if (!Array.isArray(data)) throw new BiliVaultError('服务商返回的模型列表格式无效。');
  const models = new Map<string, AiModel>();
  for (const entry of data) {
    const item = record(entry);
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!supportsTextChat(provider, item) || modelProblem(id) || models.has(id)) continue;
    const name = typeof item.name === 'string' ? item.name.trim().slice(0, 160) : '';
    models.set(id, { id, name: name || id });
  }
  if (!models.size) throw new BiliVaultError('服务商当前没有返回可用的文本模型。');
  return [...models.values()].sort((a, b) => a.name.localeCompare(b.name, 'en'));
}

/** 够用来分辨是哪一把 Key，又不会把能用的 Key 放到屏幕上。 */
export function maskKey(key: string): string {
  if (key.length >= 16) return `${key.slice(0, 4)}••••${key.slice(-4)}`;
  return key.length >= 10 ? `••••${key.slice(-4)}` : '••••';
}
