import type { AiModel } from './ai-connection';

/** 按研发公司给模型分组；移植自 Subtext 的 model-vendors。 */
export interface Vendor {
  key: string;
  name: string;
}
export type VendorGroup = Vendor & { models: AiModel[] };

/** 模型 ID 没有「公司/」前缀时，按开头判断是哪一家。 */
const FAMILIES: ReadonlyArray<[RegExp, string, string]> = [
  [/^deepseek/, 'deepseek', 'DeepSeek'],
  [/^(gpt|o\d|openai)/, 'openai', 'OpenAI'],
  [/^(claude|anthropic)/, 'anthropic', 'Anthropic'],
  [/^(gemini|gemma|google)/, 'google', 'Google'],
  [/^qwen/, 'qwen', 'Qwen'],
  [/^(kimi|moonshot)/, 'moonshotai', 'Moonshot'],
  [/^(glm|z-ai|zhipu)/, 'z-ai', 'Z.ai'],
  [/^minimax/, 'minimax', 'MiniMax'],
  [/^(mimo|xiaomi)/, 'xiaomi', 'Xiaomi'],
  [/^(mistral|mixtral)/, 'mistralai', 'Mistral'],
  [/^(llama|meta)/, 'meta-llama', 'Meta'],
  [/^(grok|x-ai)/, 'x-ai', 'xAI'],
];

/** 公司很多时先显示这些，其余收在「更多」里；它们也都带有标志（public/providers/vendor-<key>.svg）。 */
export const COMMON_VENDORS: readonly string[] = FAMILIES.map(([, key]) => key);

export function vendorOf(model: AiModel): Vendor {
  const slash = model.id.indexOf('/');
  // OpenRouter 的别名以「~」开头。
  const head = (slash > 0 ? model.id.slice(0, slash) : model.id).toLowerCase().replace(/^~/, '');
  const family = FAMILIES.find(([pattern]) => pattern.test(head));
  if (family) return { key: family[1], name: family[2] };
  const key = slash > 0 ? head : head.split(/[-_.:]/)[0];
  const named = /^([^:]{2,24}): /.exec(model.name)?.[1];
  return { key, name: named ?? key.charAt(0).toUpperCase() + key.slice(1) };
}

/** 模型已经列在所属公司下面，去掉名字里重复的公司前缀。 */
export const shortModelName = (model: AiModel): string => model.name.replace(/^[^:]{2,24}: /, '');

export function groupByVendor(models: readonly AiModel[]): VendorGroup[] {
  const groups = new Map<string, VendorGroup>();
  for (const model of models) {
    const vendor = vendorOf(model);
    const group = groups.get(vendor.key) ?? { ...vendor, models: [] };
    group.models.push(model);
    groups.set(vendor.key, group);
  }
  const rank = (key: string) => COMMON_VENDORS.indexOf(key) + 1 || COMMON_VENDORS.length + 1;
  return [...groups.values()].sort((a, b) => rank(a.key) - rank(b.key) || a.name.localeCompare(b.name, 'en'));
}
