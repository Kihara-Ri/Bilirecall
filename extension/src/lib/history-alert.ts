import type { HistorySyncStatus } from './history-sync';

/** 偶发的断网会自己恢复，连续失败这么久才打扰用户。 */
export const ALERT_AFTER_MS = 60 * 60 * 1000;

/**
 * 历史更新是否已经中断到需要用户处理；返回给用户看的一句话。
 * 从没成功过的不提醒：只看 YouTube、没有 B站 账号的人不该一直看到警告。
 */
export function historyAlert(status: HistorySyncStatus, autoUpdate: boolean, now = Date.now()): string | undefined {
  if (!autoUpdate || !status.lastCompletedAt || !status.failing) return undefined;
  const { since, error } = status.failing;
  // 登录和账号问题等多久都不会自己好，立刻提醒。
  if (error.includes('登录')) return 'B站 登录已失效，历史没有在更新';
  if (error.includes('账号已切换')) return 'B站 账号已切换，历史没有在更新';
  return now - since >= ALERT_AFTER_MS ? '历史已超过 1 小时没有更新成功' : undefined;
}
