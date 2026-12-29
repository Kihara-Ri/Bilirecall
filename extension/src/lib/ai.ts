import { isOpenCodeGo } from './ai-connection';
import { BiliVaultError } from './errors';
import { clockLabel } from './outline';
import type { AnalysisResult, Settings, SubtitleSegment, VideoRecord } from './types';

import { browserFetch, type FetchLike } from './http';

const MAX_TRANSCRIPT_CHARS = 24000;

/**
 * 外部 AI 端点的超时。没有它时一个挂住的端点会让 `summarize` 永远不返回，
 * 而流水线整条跑在按记录锁里 —— 同一视频的笔记保存、互动刷新都会跟着卡死。
 */
export const PING_TIMEOUT_MS = 15_000;
export const SUMMARY_TIMEOUT_MS = 60_000;

/** TimeoutError 的文案对用户没有意义，统一换成能看懂、能行动的说法。 */
function readableFailure(error: unknown, timeoutMs: number): Error {
  if (error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return new BiliVaultError(`AI 端点 ${Math.round(timeoutMs / 1000)} 秒内没有响应，已放弃本次请求`);
  }
  return error instanceof Error ? error : new BiliVaultError(String(error));
}

/** Evenly samples the transcript when it is too long, keeping beginning and end. */
export function condenseTranscript(text: string, limit = MAX_TRANSCRIPT_CHARS): string {
  if (text.length <= limit) return text;
  const head = text.slice(0, Math.floor(limit * 0.6));
  const tail = text.slice(-Math.floor(limit * 0.35));
  return `${head}\n\n...[中间省略 ${text.length - head.length - tail.length} 字]...\n\n${tail}`;
}

/** Timed lines, so the model can cite `[mm:ss-mm:ss]` ranges in the outline. */
export function timedTranscript(segments: readonly SubtitleSegment[]): string {
  return segments.map((segment) => `[${clockLabel(segment.from)}] ${segment.content}`).join('\n');
}

export function buildMessages(record: VideoRecord, settings: Settings): Array<{ role: string; content: string }> {
  const prompt = settings.ai.prompt.replace('{{language}}', settings.ai.language);
  const subtitle = record.subtitle;
  const transcript = subtitle
    ? condenseTranscript(subtitle.segments.length ? timedTranscript(subtitle.segments) : subtitle.plainText)
    : '（无字幕，请仅根据标题与简介给出谨慎的概述）';
  const user = [
    `标题：${record.title}`,
    `UP主：${record.owner}`,
    `分区：${record.category || '未知'}`,
    `简介：${(record.description ?? '').slice(0, 2000) || '（无）'}`,
    record.userNotes.highlights.length ? `用户印象深刻：${record.userNotes.highlights.join('；')}` : '',
    record.userNotes.questions.length ? `用户想进一步思考：${record.userNotes.questions.join('；')}` : '',
    `\n字幕正文（每行开头的 [分:秒] 是时间标记，写提纲时引用它）：\n${transcript}`,
  ]
    .filter(Boolean)
    .join('\n');
  return [
    { role: 'system', content: prompt },
    { role: 'user', content: user },
  ];
}

/** Known OpenAI-compatible endpoints, so the panel can show whose API is being used. */
const PROVIDERS: Array<[RegExp, string]> = [
  [/openai\.com/i, 'OpenAI'],
  [/deepseek/i, 'DeepSeek'],
  [/moonshot|kimi/i, 'Moonshot'],
  [/bigmodel|zhipu/i, '智谱'],
  [/dashscope|aliyuncs/i, '通义千问'],
  [/openrouter/i, 'OpenRouter'],
  [/opencode\.ai/i, 'OpenCode Go'],
  [/siliconflow/i, 'SiliconFlow'],
  [/groq/i, 'Groq'],
  [/anthropic/i, 'Anthropic'],
  [/localhost|127\.0\.0\.1|0\.0\.0\.0|:\d{4,5}$/i, '本地模型'],
];

export function providerLabel(baseUrl: string): string {
  let host = '';
  try {
    host = new URL(baseUrl).host;
  } catch {
    return '自定义端点';
  }
  for (const [pattern, label] of PROVIDERS) if (pattern.test(host)) return label;
  return host.replace(/^api\./, '') || '自定义端点';
}

export function parseAnalysis(content: string, provider: string, model: string): AnalysisResult {
  const match = content.match(/\{[\s\S]*\}/);
  let parsed: any = null;
  if (match) {
    try {
      parsed = JSON.parse(match[0]);
    } catch {
      parsed = null;
    }
  }
  const asArray = (value: unknown): string[] =>
    Array.isArray(value) ? value.map((v) => String(v)).filter(Boolean) : typeof value === 'string' && value ? [value] : [];
  return {
    summary: typeof parsed?.summary === 'string' ? parsed.summary : content.trim().slice(0, 1200),
    outline: asArray(parsed?.outline),
    keyPoints: asArray(parsed?.keyPoints ?? parsed?.key_points),
    provider,
    model,
    createdAt: Date.now(),
  };
}

/** 常见状态码换成用户能行动的话；保留状态码和原文片段，方便排查。 */
function httpFailure(status: number, text: string): BiliVaultError {
  const tip =
    status === 401
      ? '请核对 API Key'
      : status === 402
        ? '账户余额不足'
        : status === 403
          ? '请检查此 Key 对所选模型的访问权限'
          : status === 404
            ? '服务地址或模型 ID 不对'
            : status === 429
              ? '请求太频繁或额度已用完'
              : '';
  return new BiliVaultError(`AI 服务 HTTP ${status}：${tip ? `${tip}。` : ''}${text.slice(0, 200)}`);
}

/** 发一次对话请求并取回正文。连接测试和生成摘要走同一条路，测试通过就代表摘要能用。 */
async function chat(
  settings: Settings,
  messages: Array<{ role: string; content: string }>,
  options: Record<string, number>,
  timeoutMs: number,
  http: FetchLike,
): Promise<unknown> {
  const base = settings.ai.baseUrl.replace(/\/+$/, '');
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Authorization: `Bearer ${settings.ai.apiKey}` };
  // OpenCode Go 要求每次会话带一个标识；随机生成，不含用户信息。
  if (isOpenCodeGo(base)) headers['x-opencode-session'] = `recall_${crypto.randomUUID()}`;
  const signal = AbortSignal.timeout(timeoutMs);
  const send = (extra: Record<string, number>) =>
    http(`${base}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: settings.ai.model, messages, ...extra }),
      credentials: 'omit',
      // 跟随跳转会把 Key 带到用户没填过的地址。
      redirect: 'error',
      cache: 'no-store',
      signal,
    });
  let status: number;
  let text: string;
  try {
    let response = await send(options);
    status = response.status;
    text = await response.text();
    // 推理类模型不接受 temperature / max_tokens，报错里会点名；去掉这些可选参数再试一次。
    if (status === 400 && Object.keys(options).some((name) => text.includes(name))) {
      response = await send({});
      status = response.status;
      text = await response.text();
    }
  } catch (error) {
    throw readableFailure(error, timeoutMs);
  }
  if (status >= 300) throw httpFailure(status, text);
  let payload: any;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new BiliVaultError('AI 服务返回的不是 JSON');
  }
  if (!Array.isArray(payload?.choices) || !payload.choices.length) throw new BiliVaultError('AI 服务没有返回有效的模型回复');
  return payload.choices[0]?.message?.content;
}

export async function pingAi(settings: Settings, http: FetchLike = browserFetch): Promise<string> {
  // 只看有没有回复，不看内容：推理模型可能把很短的额度全用在思考上，正文是空的。
  await chat(settings, [{ role: 'user', content: 'Reply OK.' }], { max_tokens: 1 }, PING_TIMEOUT_MS, http);
  return settings.ai.model;
}

export async function summarize(
  record: VideoRecord,
  settings: Settings,
  http: FetchLike = browserFetch,
): Promise<AnalysisResult> {
  if (!settings.ai.enabled || !settings.ai.apiKey) throw new BiliVaultError('未启用 AI 摘要或未填写 API Key');
  const content = await chat(settings, buildMessages(record, settings), { temperature: 0.3 }, SUMMARY_TIMEOUT_MS, http);
  if (typeof content !== 'string' || !content.trim()) throw new BiliVaultError('AI 服务未返回内容');
  return parseAnalysis(content, settings.ai.baseUrl.replace(/\/+$/, ''), settings.ai.model);
}
