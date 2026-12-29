/**
 * 完整历史的真实浏览器验收：导入备份 → 浏览 / 筛选 / 删除 / 收录 → 导出 → 与原文件逐条比对。
 *
 *   node scripts/history-backup-test.mjs                    用合成的 3000 条数据
 *   HISTORY_FILE=/path/backup.json node scripts/history-backup-test.mjs   用真实备份（只读，不外发）
 *
 * 所有外部请求都被拦截，不会碰到真实账号。
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const shots = path.join(root, '.tmp/shots');
await mkdir(shots, { recursive: true });
const work = await mkdtemp(path.join(os.tmpdir(), 'recall-history-'));

function synthetic() {
  const start = 1_798_000_000;
  const kinds = ['archive', 'archive', 'archive', 'live', 'article', 'pgc', 'cheese'];
  const history = Array.from({ length: 3000 }, (_, i) => {
    const business = kinds[i % kinds.length];
    return {
      id: 1000 + i, business, bvid: business === 'archive' ? `BVfixture${i}` : '', cid: business === 'archive' ? i + 1 : 0,
      title: `${business} 条目 ${i}`, tag_name: '日常', cover: '', view_at: start - i * 3600, uri: '',
      author_name: `UP${i % 50}`, author_mid: 1 + (i % 50), progress: i % 5 ? 30 : -1, duration: 600, is_fav: false,
    };
  });
  // 第一条看过三次：前两次相隔 10 分钟（算一次），第三次在一天前。
  const events = [history[0], { ...history[0], view_at: start - 600 }, { ...history[0], view_at: start - 86_400 }];
  return { formatVersion: 2, history, historyEvents: events, historyTombstones: [] };
}

let file = process.env.HISTORY_FILE;
if (!file) {
  file = path.join(work, 'fixture.json');
  await writeFile(file, JSON.stringify(synthetic()));
}
const source = JSON.parse(await readFile(file, 'utf8'));
const eventId = (item) => `${item.business}:${item.id}:${item.view_at}`;
const expected = new Set([...source.history, ...source.historyEvents].map(eventId));
const contents = new Set([...source.history, ...source.historyEvents].map((item) => `${item.business}:${item.id}`));

const context = await chromium.launchPersistentContext(path.join(work, 'profile'), {
  channel: 'chromium', headless: true, acceptDownloads: true, viewport: { width: 1280, height: 900 }, timeout: 20_000,
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
});
const checks = [];
const check = (name, value) => { assert.ok(value, name); checks.push(name); };
try {
  await context.route('https://**/*', (route) => route.abort());
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`chrome-extension://${new URL(worker.url()).host}/options.html`);
  const nav = (name) => page.locator('.workspace-nav').getByRole('button', { name, exact: true }).click();
  const note = page.locator('.backup-note');
  const total = async () => Number((await page.locator('.history-total').textContent()).replace(/\D/g, ''));
  const waitTotal = (value) => page.waitForFunction((value) => Number(document.querySelector('.history-total')?.textContent.replace(/\D/g, '')) === value, value);

  await nav('设置');
  const importFile = async () => {
    const started = Date.now();
    await page.locator('input[type=file]').setInputFiles(file);
    await page.waitForFunction(() => document.querySelector('.backup-note')?.textContent.includes('导入完成'), null, { timeout: 60_000 });
    return { text: (await note.textContent()).trim(), ms: Date.now() - started };
  };
  const first = await importFile();
  console.log('import', first.ms, 'ms', first.text);
  await page.screenshot({ path: path.join(shots, 'history-settings.png') });
  const second = await importFile();
  check('importing twice adds nothing', second.text.includes('新增 0 个内容、0 条观看记录'));

  await page.getByRole('button', { name: '导出完整历史', exact: true }).scrollIntoViewIfNeeded();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: '导出完整历史', exact: true }).click()]);
  check('export is named by date', /^recall-history-\d{4}-\d\d-\d\d\.json$/.test(download.suggestedFilename()));
  const saved = path.join(work, 'export.json');
  await download.saveAs(saved);
  const exported = JSON.parse(await readFile(saved, 'utf8'));
  const got = new Set(exported.historyEvents.map(eventId));
  console.log('contents', contents.size, '→', exported.history.length, '| viewings', expected.size, '→', got.size);
  check('no content is lost', exported.history.length === contents.size);
  check('no viewing is lost', got.size === expected.size && [...expected].every((id) => got.has(id)));
  const latest = new Map();
  for (const item of [...source.historyEvents, ...source.history]) {
    const key = `${item.business}:${item.id}`;
    if (!latest.has(key) || item.view_at >= latest.get(key).view_at) latest.set(key, item);
  }
  const fields = ['title', 'bvid', 'cid', 'view_at', 'author_name', 'author_mid', 'progress', 'duration', 'tag_name'];
  const differs = exported.history.flatMap((item) => {
    const old = latest.get(`${item.business}:${item.id}`);
    // 原数据为空、而更早一次观看里有值时，导入会补上；只有改动已有的值才算差异。
    return fields.filter((field) => old[field] && String(old[field]) !== String(item[field])).map((field) => `${item.business}:${item.id} ${field}`);
  });
  console.log('field differences', differs.length, differs.slice(0, 5));
  check('fields survive the round trip', differs.length === 0);

  const opened = Date.now();
  await nav('历史记录');
  await waitTotal(contents.size);
  console.log('history visible after', Date.now() - opened, 'ms');
  check('first render stays bounded', (await page.locator('.history-row').count()) === 40);
  await page.screenshot({ path: path.join(shots, 'history-full.png') });
  await page.getByLabel('类型', { exact: true }).selectOption('live');
  await waitTotal(source.history.filter((item) => item.business === 'live').length);
  check('live rooms are listed', (await page.locator('.kind-tag').first().textContent()) === '直播');
  await page.screenshot({ path: path.join(shots, 'history-live.png') });
  await page.getByLabel('类型', { exact: true }).selectOption('all');

  await page.getByLabel('显示方式').selectOption('viewing');
  await page.waitForFunction((n) => Number(document.querySelector('.history-total')?.textContent.replace(/\D/g, '')) > 0, contents.size);
  await page.waitForFunction((n) => Number(document.querySelector('.history-total')?.textContent.replace(/\D/g, '')) >= n, contents.size);
  const viewings = await total();
  console.log('viewings shown', viewings);
  await page.screenshot({ path: path.join(shots, 'history-viewings.png') });
  check('re-watches add rows, progress refreshes do not', viewings >= contents.size && viewings <= expected.size);
  await page.locator('.row-menu summary').first().click();
  await page.getByRole('button', { name: '删除这次观看', exact: true }).first().click();
  await page.locator('.confirm-dialog').getByRole('button', { name: '删除', exact: true }).click();
  await waitTotal(viewings - 1);
  checks.push('one viewing can be deleted');

  await page.getByLabel('显示方式').selectOption('content');
  await page.getByLabel('类型', { exact: true }).selectOption('video');
  await page.waitForFunction(() => !document.querySelector('.kind-tag'));
  const row = page.locator('.history-row').filter({ has: page.locator('.video-title') }).nth(1);
  const title = await row.locator('.video-title').textContent();
  await row.getByRole('button', { name: '收录到知识库', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.workspace-toast')?.textContent.includes('已收录'));
  await nav('知识库');
  check('an imported video can be collected', (await page.locator('.library-list > li .video-title').textContent()).trim() === title.trim());
  await nav('历史记录');
  // 切换页面会保留筛选，先清掉「视频」类型。
  await page.getByRole('button', { name: '清除筛选', exact: true }).click();
  // 前面删掉的那次观看可能是该内容唯一的一次，这时内容数也会少 1。
  await page.waitForFunction((n) => Number(document.querySelector('.history-total')?.textContent.replace(/\D/g, '')) >= n - 1, contents.size);
  const base = await total();
  const doomed = (await page.locator('.history-row .video-title').nth(2).textContent()).trim();
  await page.locator('.row-menu summary').nth(2).click();
  await page.locator('.history-row').nth(2).getByRole('button', { name: '从本地历史移除', exact: true }).click();
  await page.locator('.confirm-dialog').getByRole('button', { name: '移除', exact: true }).click();
  await waitTotal(base - 1);
  await nav('设置');
  check('deleted content is not resurrected by an old backup', /因为你删除过而跳过/.test((await importFile()).text));
  await nav('历史记录');
  await waitTotal(base - 1);
  checks.push(`stays deleted: ${Boolean(doomed)}`);
  for (const width of [1280, 768, 390]) {
    await page.setViewportSize({ width, height: 900 });
    check(`no horizontal overflow at ${width}px`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  }
  check('no page errors', errors.length === 0);
  console.log(JSON.stringify({ passed: checks.length, checks }, null, 1));
} finally {
  await context.close();
  await rm(work, { recursive: true, force: true });
}
