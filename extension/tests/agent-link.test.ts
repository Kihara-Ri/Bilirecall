import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentLink } from '../src/lib/agent-link';

function fakePort() {
  const heard: Array<(message: unknown) => void> = [];
  const closed: Array<() => void> = [];
  return {
    sent: [] as any[],
    onMessage: { addListener: (fn: (message: unknown) => void) => heard.push(fn) },
    onDisconnect: { addListener: (fn: () => void) => closed.push(fn) },
    postMessage(message: unknown) { this.sent.push(message); },
    disconnect: vi.fn(),
    say: (message: unknown) => heard.forEach((fn) => fn(message)),
    close: () => closed.forEach((fn) => fn()),
  };
}
function setup(answer = async (tool: unknown): Promise<unknown> => ({ tool })) {
  const ports: Array<ReturnType<typeof fakePort>> = [];
  const runtime: any = { connectNative: vi.fn(() => { const port = fakePort(); ports.push(port); return port; }) };
  vi.stubGlobal('chrome', { runtime });
  return { link: new AgentLink(answer), ports, runtime };
}
const settle = () => new Promise((resolve) => setTimeout(resolve));

describe('AgentLink', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('stays closed until enabled, then connects once', () => {
    const { link, ports } = setup();
    link.sync(false);
    expect(ports).toHaveLength(0);
    link.sync(true);
    link.sync(true);
    expect(ports).toHaveLength(1);
    expect(link.status().state).toBe('connecting');
    ports[0].say({ hello: true });
    expect(link.status().state).toBe('connected');
  });

  it('answers requests and passes failures on', async () => {
    const { link, ports } = setup(async (tool) => { if (tool === 'bad') throw new Error('不行'); return 1; });
    link.sync(true);
    ports[0].say({ id: 1, tool: 'good' });
    ports[0].say({ id: 2, tool: 'bad' });
    await settle();
    expect(ports[0].sent).toEqual([{ id: 1, ok: true, data: 1 }, { id: 2, ok: false, error: '不行' }]);
  });

  it('sends nothing once switched off, even for a query already running', async () => {
    let finish = (_: unknown) => {};
    const { link, ports } = setup(() => new Promise((resolve) => { finish = resolve; }));
    link.sync(true);
    ports[0].say({ id: 1, tool: 'slow' });
    link.sync(false);
    finish('private');
    await settle();
    expect(ports[0].disconnect).toHaveBeenCalled();
    expect(ports[0].sent).toEqual([]);
    expect(link.status().state).toBe('off');
  });

  it('says when the host is not installed, and can reconnect', () => {
    const { link, ports, runtime } = setup();
    link.sync(true);
    runtime.lastError = { message: 'Specified native messaging host not found.' };
    ports[0].close();
    expect(link.status()).toMatchObject({ state: 'failed', missing: true });
    link.sync(true);
    expect(ports).toHaveLength(2);
  });

  it('explains a missing permission', () => {
    const { link, runtime } = setup();
    delete runtime.connectNative;
    link.sync(true);
    expect(link.status()).toMatchObject({ state: 'failed', stale: true });
    expect(link.status().error).toMatch(/权限/);
  });
});
