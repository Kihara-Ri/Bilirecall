/** 本机连接程序在 Chrome 里登记的名字，与 mcp/install.mjs 写入的清单一致。 */
export const AGENT_HOST = 'com.recall.mcp';

export interface AgentStatus {
  state: 'off' | 'connecting' | 'connected' | 'failed';
  error?: string;
  /** Chrome 找不到连接程序：要先安装，重试没有用。 */
  missing?: boolean;
  /** 这个后台进程里没有原生消息接口：授权是在它启动之后给的。 */
  stale?: boolean;
}
type Answer = (tool: unknown, args: unknown) => Promise<unknown>;

/**
 * 与本机连接程序的一条原生消息通道。连接程序由 Chrome 启动，断开即退出；
 * 通道开着时 Chrome 会让后台保持运行，所以只在用户打开「允许本机 AI 访问」后才连。
 */
export class AgentLink {
  private port: chrome.runtime.Port | null = null;
  private current: AgentStatus = { state: 'off' };

  constructor(private readonly answer: Answer) {}

  status(): AgentStatus {
    return this.current;
  }

  /** 让连接与开关一致；已连着时什么也不做，所以可以放心反复调用。 */
  sync(enabled: boolean): void {
    if (!enabled) {
      const port = this.port;
      this.port = null;
      this.current = { state: 'off' };
      port?.disconnect();
      return;
    }
    if (this.port) return;
    // 没授权时这个方法不存在；后台启动之后才授权的，Chrome 也不会补上。
    if (typeof chrome.runtime.connectNative !== 'function') {
      this.current = { state: 'failed', error: 'Chrome 还没有授予权限，请关掉再打开一次开关', stale: true };
      return;
    }
    let port: chrome.runtime.Port;
    try {
      port = chrome.runtime.connectNative(AGENT_HOST);
    } catch (error) {
      this.current = { state: 'failed', error: String(error) };
      return;
    }
    this.port = port;
    this.current = { state: 'connecting' };
    port.onMessage.addListener((message: unknown) => void this.receive(port, message));
    port.onDisconnect.addListener(() => {
      const reason = chrome.runtime.lastError?.message ?? '连接程序已退出';
      if (this.port !== port) return;
      this.port = null;
      this.current = { state: 'failed', error: reason, missing: /not found|forbidden/i.test(reason) };
    });
  }

  private async receive(port: chrome.runtime.Port, message: unknown): Promise<void> {
    if (typeof message !== 'object' || message === null) return;
    const { hello, id, tool, args } = message as Record<string, unknown>;
    // connectNative 总是立刻返回；收到问候才说明连接程序真的跑起来了。
    if (hello) {
      if (this.port === port) this.current = { state: 'connected' };
      return;
    }
    if (typeof id !== 'number') return;
    let reply: Record<string, unknown>;
    try {
      reply = { id, ok: true, data: await this.answer(tool, args) };
    } catch (error) {
      reply = { id, ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    // 查询期间开关可能已经关掉：那就不再把结果交出去。
    if (this.port === port) port.postMessage(reply);
  }
}
