/**
 * 真实链路：MCP 服务 → 本机 socket → Chrome 启动的桥接进程 → 扩展后台。
 * 全部放在临时目录和临时浏览器配置里，不碰本机 Chrome。
 * 无头浏览器点不了权限弹窗，所以测试副本把 nativeMessaging 写成必需权限；正式版仍是可选。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { install, unpackedId } from '../mcp/install.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Unix socket 路径不能超过约 100 个字符，os.tmpdir() 在 macOS 上太长。
const work = await mkdtemp('/tmp/recall-mcp-');
process.env.RECALL_MCP_DIR = path.join(work, 'data');
const profile = path.join(work, 'profile');
const dist = path.join(await (await import('node:fs/promises')).realpath(work), 'dist');
await cp(path.join(root, 'dist'), dist, { recursive: true });
const manifestFile = path.join(dist, 'manifest.json');
const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
assert.deepEqual(manifest.optional_permissions, ['nativeMessaging']);
assert.ok(!manifest.permissions.includes('nativeMessaging'));
manifest.permissions.push('nativeMessaging');
delete manifest.optional_permissions;
await writeFile(manifestFile, JSON.stringify(manifest));

const pass = (name) => console.log(`PASS ${name}`);
const until = async (what, check) => {
  for (let i = 0; i < 60; i += 1) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`超时：${what}`);
};
function client() {
  const child = spawn(process.execPath, [path.join(root, 'mcp/server.mjs')], { stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map();
  let rest = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop();
    for (const line of lines) { const reply = JSON.parse(line); waiting.get(reply.id)?.(reply); }
  });
  let id = 0;
  const ask = (method, params) => new Promise((resolve) => {
    waiting.set(++id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const call = async (name, args = {}) => {
    const { result } = await ask('tools/call', { name, arguments: args });
    const { text } = result.content[0];
    return result.isError ? { error: text } : JSON.parse(text);
  };
  return { ask, call, child };
}

const mcp = client();
let context;
try {
  const hello = await mcp.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(hello.result.protocolVersion, '2025-06-18');
  assert.equal((await mcp.ask('tools/list')).result.tools.length, 8);
  assert.equal((await mcp.ask('nope')).error.code, -32601);
  pass('handshake and tool list work without Chrome');
  assert.match((await mcp.call('search_videos')).error, /连不上 Recall/);
  pass('a closed Chrome is reported, not shown as an empty result');

  context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: true, args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
  });
  await context.route('https://**/*', (route) => route.abort());
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  const id = new URL(worker.url()).host;
  assert.equal(unpackedId(dist), id);
  pass('installer computes the ID Chrome uses');

  const page = await context.newPage();
  await page.goto(`chrome-extension://${id}/popup.html`);
  const send = (request) => page.evaluate((value) => chrome.runtime.sendMessage(value), request);
  // 与设置页一致：重连一次，再等这一次有结果；边等边重连会永远停在 connecting。
  const state = async () => {
    await send({ type: 'agent-connect' });
    return until('连接有结果', async () => { const { data } = await send({ type: 'agent-status' }); return data.state !== 'connecting' && data; });
  };
  assert.equal((await state()).state, 'off');
  assert.match((await mcp.call('search_videos')).error, /连不上 Recall/);
  pass('nothing is readable while the switch is off');

  await send({ type: 'save-settings', patch: { agent: { enabled: true }, ai: { apiKey: 'sk-private' } } });
  assert.equal((await until('缺少连接程序', async () => { const now = await state(); return now.missing && now; })).state, 'failed');
  pass('a missing host program is recognised');

  const { launcher, manifest: hostFile } = install({ ids: [id], manifests: path.join(profile, 'NativeMessagingHosts') });
  assert.deepEqual(JSON.parse(await readFile(hostFile, 'utf8')).allowed_origins, [`chrome-extension://${id}/`]);
  await until('连上', async () => (await state()).state === 'connected');
  const socket = path.join(process.env.RECALL_MCP_DIR, 'recall.sock');
  assert.equal((await stat(socket)).mode & 0o777, 0o600);
  assert.equal((await stat(launcher)).mode & 0o777, 0o700);
  assert.equal((await stat(process.env.RECALL_MCP_DIR)).mode & 0o777, 0o700);
  pass('connects after install; only this user can reach the socket');

  // 真实规模：一万条历史，外加一条 2 MB 字幕（超过桥接到 Chrome 方向的 1 MB 上限，反方向应当没问题）。
  await worker.evaluate(async () => {
    const segments = Array.from({ length: 20000 }, (_, i) => ({ from: i * 2, to: i * 2 + 2, content: `第${i}句 ${'字幕内容'.repeat(8)}` }));
    const record = {
      key: 'BV1xx411c7mD:2', site: 'bilibili', bvid: 'BV1xx411c7mD', aid: 1, cid: 2, page: 1, title: '超长讲座', owner: 'UP', url: '', tags: [],
      library: { saved: true }, createdAt: 1, updatedAt: 1,
      subtitle: { track: { id: '1', language: 'zh', label: '中文', source: 'page' }, availableTracks: [], segments, plainText: segments.map((s) => s.content).join('\n'), digest: 'abcdef0123456789', fetchedAt: 1, observations: 2, warnings: [] },
    };
    await chrome.storage.local.set({ 'record-index': [record.key], [`rec:${record.key}`]: record });
    const db = await new Promise((resolve, reject) => { const open = indexedDB.open('recall-history'); open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error); });
    const tx = db.transaction('items', 'readwrite');
    for (let i = 0; i < 10000; i += 1)
      tx.objectStore('items').put({ id: i, business: 'archive', bvid: `BV${String(i).padStart(10, '0')}`, cid: i, title: `历史 ${i}`, tag_name: '', cover: '', view_at: 1700000000 + i, uri: '', author_name: 'UP', author_mid: 1, progress: 5, duration: 10, is_fav: false, content_key: `archive:${i}` });
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
  });
  const found = await mcp.call('search_videos', { query: '第19999句' });
  assert.ok(found.videos?.length, JSON.stringify(found));
  assert.equal(found.videos[0].matches[0].in, '字幕');
  const video = await mcp.call('get_video', { id: found.videos[0].id });
  assert.ok(video.transcript.pages > 50 && video.transcript.text.length < 9000);
  const began = Date.now();
  const history = await mcp.call('search_history', { query: '历史 9999' });
  assert.equal(history.entries[0].title, '历史 9999');
  assert.ok(Date.now() - began < 5000);
  pass(`reads a long transcript and 10,000 history items (${Date.now() - began} ms)`);

  const many = await Promise.all(Array.from({ length: 12 }, (_, i) => mcp.call('search_history', { query: `历史 ${5000 + i}` })));
  many.forEach((result, i) => assert.equal(result.entries[0].title, `历史 ${5000 + i}`));
  pass('concurrent calls get their own answers');
  assert.match((await mcp.call('search_history', { from: '昨天' })).error, /日期/);
  assert.ok(!JSON.stringify([await mcp.call('list_pending'), video]).includes('sk-private'));
  pass('bad arguments are explained; keys never leave');

  const target = found.videos[0].id;
  assert.match((await mcp.call('add_note', { id: target, text: 'x' })).error, /没有允许/);
  await send({ type: 'save-settings', patch: { agent: { write: true } } });
  const noted = await mcp.call('add_note', { id: target, text: '链路测试笔记' });
  assert.equal(noted.added, true, JSON.stringify(noted));
  const version = (await mcp.call('get_video', { id: target })).subtitle_version;
  assert.equal((await mcp.call('save_summary', { id: target, subtitle_version: version, summary: '链路摘要', model: 'test' })).saved, true);
  const after = await mcp.call('get_video', { id: target });
  assert.equal(after.summary.text, '链路摘要');
  assert.match(after.notes.freeform, /链路测试笔记/);
  // 用打开编辑框时的旧内容保存，追加的笔记要保住。
  await send({ type: 'save-notes', key: target, base: '', notes: { highlights: [], questions: [], freeform: '用户自己写的' } });
  assert.match((await mcp.call('get_video', { id: target })).notes.freeform, /用户自己写的[\s\S]*链路测试笔记/);
  const collected = await mcp.call('collect', { id: 'BV0000009999' });
  assert.equal(collected.collected, true, JSON.stringify(collected));
  assert.equal((await mcp.call('get_video', { id: 'BV0000009999' })).in_library, true);
  assert.match((await mcp.call('write_notion', { id: target })).error, /Notion/);
  pass('writes reach the extension only with the second switch');

  await send({ type: 'save-settings', patch: { agent: { enabled: false } } });
  await until('关闭后断开', async () => (await mcp.call('search_videos')).error);
  await until('socket 清理', () => stat(socket).then(() => false, () => true));
  pass('switching off cuts access at once');
  await send({ type: 'save-settings', patch: { agent: { enabled: true } } });
  await until('重新连上', async () => (await state()).state === 'connected');
  await until('重新可查', async () => !(await mcp.call('search_videos')).error);
  pass('switching on again reconnects');

  await context.close();
  context = undefined;
  await until('浏览器关闭后清理', () => stat(socket).then(() => false, () => true));
  assert.match((await mcp.call('search_videos')).error, /连不上 Recall/);
  pass('closing the browser leaves nothing behind');

  // 正式版清单：可选权限能被 Chrome 接受，并且没授权时不可用。
  const plain = path.join(root, 'dist');
  context = await chromium.launchPersistentContext(path.join(work, 'profile2'), {
    channel: 'chromium', headless: true, args: [`--disable-extensions-except=${plain}`, `--load-extension=${plain}`],
  });
  const real = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  const optional = await real.evaluate(async () => ({
    declared: chrome.runtime.getManifest().optional_permissions,
    granted: await chrome.permissions.contains({ permissions: ['nativeMessaging'] }),
    api: typeof chrome.runtime.connectNative,
    // 不能设为可选的权限在这里会报 "not listed as optional" 之类；缺少点击手势则说明已走到弹窗这一步。
    request: await chrome.permissions.request({ permissions: ['nativeMessaging'] }).then(String, (error) => error.message),
  }));
  assert.deepEqual(optional.declared, ['nativeMessaging']);
  assert.equal(optional.granted, false);
  assert.match(optional.request, /user gesture/);
  pass(`the shipped build asks only when needed (${JSON.stringify(optional)})`);
  console.log('all mcp checks passed');
} finally {
  mcp.child.kill();
  await context?.close();
  await rm(work, { recursive: true, force: true });
}
