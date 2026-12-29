export type WorkspaceTab = 'history' | 'library' | 'settings';

/** 地址栏里的 #library 对应哪个页面；认不出的一律回到历史记录。 */
export function tabFromHash(hash: string): WorkspaceTab {
  const value = hash.replace(/^#/, '');
  return value === 'library' || value === 'settings' ? value : 'history';
}

/** 打开管理页的指定页面；已经开着就切过去，不再多开一个标签页。 */
export async function openWorkspace(tab: WorkspaceTab): Promise<void> {
  const base = chrome.runtime.getURL('options.html');
  const url = `${base}#${tab}`;
  try {
    // getContexts 只返回扩展自己的页面，不需要 tabs 权限。
    const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.TAB] });
    const open = contexts.find((context) => context.documentUrl?.split('#')[0] === base && context.tabId >= 0);
    if (open) {
      await chrome.tabs.update(open.tabId, { active: true, url });
      await chrome.windows.update(open.windowId, { focused: true });
      return;
    }
  } catch {
    // 查不到就当没开着，走新标签页。
  }
  await chrome.tabs.create({ url });
}
