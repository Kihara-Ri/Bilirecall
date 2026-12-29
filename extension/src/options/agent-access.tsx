import { useEffect, useState } from 'preact/hooks';
import type { AgentStatus } from '../lib/agent-link';
import { sendToBackground } from '../lib/messages';

const PERMISSION = { permissions: ['nativeMessaging' as const] };

/** 允许本机 AI 访问：权限在打开开关时才申请，关掉时一并交还。 */
export function AgentAccess({
  enabled,
  save,
  notify,
}: {
  enabled: boolean;
  save: (enabled: boolean) => Promise<boolean>;
  notify: (text: string, error?: boolean) => void;
}) {
  const [status, setStatus] = useState<AgentStatus>({ state: 'off' });
  async function read(type: 'agent-status' | 'agent-connect' = 'agent-status') {
    const result = await sendToBackground<AgentStatus>({ type });
    if (result.ok && result.data) setStatus(result.data);
  }
  useEffect(() => {
    if (!enabled) return;
    void read();
    const timer = setInterval(() => void read(), 2000);
    return () => clearInterval(timer);
  }, [enabled]);

  async function toggle(next: boolean, input: HTMLInputElement) {
    // 权限弹窗必须由这次点击直接触发，所以放在保存之前。
    if (next && !(await chrome.permissions.request(PERMISSION).catch(() => false))) {
      input.checked = false;
      notify('没有获得与本机程序通信的权限，未打开', true);
      return;
    }
    await save(next);
    if (next) await read('agent-connect');
    else await chrome.permissions.remove(PERMISSION).catch(() => false);
  }

  return (
    <section class="settings-section">
      <h2>本机 AI</h2>
      <label class="setting-toggle">
        <span>
          <strong>允许本机 AI 访问</strong>
          <small>
            Claude Code、Codex 等可以查询观看历史、字幕、摘要和笔记，不能修改。查到的内容会发送给它们背后的 AI 服务。
          </small>
        </span>
        <input
          type="checkbox"
          role="switch"
          checked={enabled}
          onChange={(event) => void toggle(event.currentTarget.checked, event.currentTarget)}
        />
      </label>
      {enabled && (
        <div class="agent-status">
          <p class={status.state === 'failed' && !status.missing ? 'inline-error' : 'quiet'} role="status">
            {status.state === 'connected'
              ? '已就绪。Chrome 开着时，本机 AI 可以查询。'
              : status.missing
                ? '还差一步：在 Recall 的扩展项目目录运行 npm run mcp:install，再点「重新连接」。'
                : status.state === 'failed'
                  ? `没有连上：${status.error}`
                  : '正在连接…'}
          </p>
          {status.missing && <p class="quiet">扩展 ID：{chrome.runtime.id}</p>}
          {status.state === 'failed' && <button onClick={() => void read('agent-connect')}>重新连接</button>}
        </div>
      )}
    </section>
  );
}
