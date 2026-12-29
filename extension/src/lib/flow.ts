import { analysisFresh, notionFresh } from './pipeline';
import type { PipelineStep } from './messages';
import type { VideoRecord } from './types';

export type FlowState = 'done' | 'running' | 'error' | 'todo';
export interface FlowStep {
  step: PipelineStep;
  label: string;
  state: FlowState;
}
export interface Flow {
  /** 只列出当前真正启用的步骤；没开的功能不占位置。 */
  steps: FlowStep[];
  state: FlowState;
  /** 一句话说清现在怎么样。 */
  headline: string;
  /** 失败时的原因，以及失败的是哪一步（重试从它开始）。 */
  error?: { step: PipelineStep; text: string };
}

const LABELS: Record<PipelineStep, string> = { subtitle: '字幕', analysis: '摘要', notion: 'Notion' };
const RUNNING: Record<PipelineStep, string> = { subtitle: '正在抓取字幕…', analysis: '正在生成摘要…', notion: '正在写入 Notion…' };
const FAILED: Record<PipelineStep, string> = { subtitle: '字幕没抓到', analysis: '摘要生成失败', notion: '写入 Notion 失败' };

/**
 * 把三步流水线压成弹窗要的一句话。判断「完成」用的是后台同一套规则（analysisFresh / notionFresh），
 * 界面说好了，后台就不会再觉得还有事要做。
 */
export function describeFlow(record: VideoRecord, enabled: { ai: boolean; notion: boolean }): Flow {
  const done: Record<PipelineStep, boolean> = {
    subtitle: Boolean(record.subtitle),
    analysis: analysisFresh(record),
    notion: notionFresh(record),
  };
  const active = (['subtitle', 'analysis', 'notion'] as const).filter(
    (step) => step === 'subtitle' || (step === 'analysis' ? enabled.ai || done.analysis : enabled.notion),
  );
  const steps = active.map((step): FlowStep => {
    const state = record.steps?.[step]?.state;
    // 重抓失败但旧字幕还在时仍算完成：手里的内容是好的。
    const resolved: FlowState =
      state === 'running' ? 'running' : step === 'subtitle' && done.subtitle ? 'done' : state === 'error' ? 'error' : done[step] ? 'done' : 'todo';
    return { step, label: LABELS[step], state: resolved };
  });
  const running = steps.find((item) => item.state === 'running');
  if (running) return { steps, state: 'running', headline: RUNNING[running.step] };
  const failed = steps.find((item) => item.state === 'error');
  if (failed) {
    const text = record.steps[failed.step].error ?? '没有返回原因';
    return { steps, state: 'error', headline: FAILED[failed.step], error: { step: failed.step, text } };
  }
  const todo = steps.filter((item) => item.state === 'todo');
  if (!todo.length) return { steps, state: 'done', headline: '已整理好' };
  const headline = todo.length === steps.length ? '还没整理' : `还差${todo.map((item) => item.label).join('、')}`;
  return { steps, state: 'todo', headline };
}
