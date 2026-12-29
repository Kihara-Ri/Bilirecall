import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const browser = await chromium.launch({ channel: 'chromium', headless: true });
const checks = [];
function check(name, value) {
  assert.ok(value, name);
  checks.push(name);
}
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(pathToFileURL(path.join(root, '.tmp/shots/harness-options.html')).href);
  await page.waitForSelector('.history-row');
  check('three navigation entries', (await page.locator('.workspace-nav nav button').count()) === 3);
  check('no global statistics', (await page.locator('.stat-grid').count()) === 0);
  for (const [name, field] of [
    ['点赞过', 'like'],
    ['投币过', 'coin'],
    ['收藏过', 'favorite'],
  ]) {
    await page.getByRole('button', { name, exact: true }).click();
    const count = await page.evaluate(
      (field) => window.__seed.records.filter((record) => Boolean(record.actions[field])).length,
      field,
    );
    check(`${name} filters records`, (await page.locator('.history-row').count()) === count);
  }
  await page.getByRole('button', { name: '全部', exact: true }).click();
  await page.getByRole('searchbox', { name: '搜索历史' }).fill('不存在的标题');
  check('search empty state', await page.getByText('没有找到相关记录', { exact: true }).isVisible());
  await page.getByRole('searchbox', { name: '搜索历史' }).fill('');
  // 大数据夹具：历史导入未收录，且精确观看位置可继续播放。
  await page.evaluate(() => {
    const base = window.__seed.records[0];
    window.__seed.records = Array.from({ length: 85 }, (_, i) => ({
      ...structuredClone(base),
      key: `BVfixture${i}:${i}`,
      bvid: `BVfixture${i}`,
      cid: i,
      title: `历史视频 ${i}`,
      library: { saved: false },
      history: { watchedAt: Date.now() - i * 60000, position: 30, finished: false },
      watched: { ...base.watched, visits: 0, maxProgressRatio: 0 },
      subtitle: undefined,
      analysis: undefined,
    }));
    // 直接改夹具也要通知界面：真实后台每次写入都会推进归档版本号。
    window.__touch();
  });
  await page.waitForFunction(() => document.querySelector('.video-title')?.textContent === '历史视频 0');
  check('first render bounded to 40 records', (await page.locator('.history-row').count()) === 40);
  check(
    'resume link uses exact current position',
    (await page.locator('.video-cover').first().getAttribute('href')).includes('t=30'),
  );
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForFunction(() => document.querySelectorAll('.history-row').length === 80);
  checks.push('scrolling near the end loads the next batch');
  check('toolbar stays reachable while scrolling', (await page.locator('.history-toolbar').boundingBox()).y === 0);
  await page.evaluate(() => window.scrollTo(0, 800));
  const scroll = await page.evaluate(() => window.scrollY);
  await page.evaluate(() => {
    window.__syncStatus = { state: 'running', phase: 'history', count: 120, lastCompletedAt: 0, warnings: [] };
  });
  await page.waitForFunction(() => document.querySelector('.history-status')?.textContent.includes('120'));
  check('background update preserves scroll', Math.abs((await page.evaluate(() => window.scrollY)) - scroll) < 2);
  check('background update preserves rendered rows', (await page.locator('.history-row').count()) === 80);
  await page.evaluate(() => {
    window.__syncStatus = {
      state: 'error',
      phase: 'history',
      count: 120,
      lastCompletedAt: 0,
      warnings: [],
      error: '请先登录 B站，再重试',
    };
  });
  await page.waitForSelector('a:has-text("去登录")');
  check('login failure retains local records', (await page.locator('.history-row').count()) === 80);
  await page.evaluate(() => {
    window.__syncStatus = { state: 'done', phase: 'done', count: 120, lastCompletedAt: Date.now(), warnings: [] };
    window.scrollTo(0, 0);
  });
  await page.locator('.row-menu summary').first().click();
  await page.locator('.row-menu summary').nth(1).click();
  check('opening a menu closes the previous one', (await page.locator('.row-menu[open]').count()) === 1);
  // details 的 toggle 事件是异步派发的，监听器随后才挂上。
  await page.waitForTimeout(50);
  await page.keyboard.press('Escape');
  check('Escape closes the menu', (await page.locator('.row-menu[open]').count()) === 0);
  await page.keyboard.press('/');
  check('slash focuses search', await page.evaluate(() => document.activeElement?.getAttribute('aria-label') === '搜索历史'));
  await page.keyboard.type('历史视频 0');
  await page.waitForFunction(() => document.querySelectorAll('.history-row').length === 1);
  await page.getByRole('button', { name: '收录到知识库', exact: true }).first().click();
  await page.waitForSelector('.row-action.saved');
  await page.getByRole('button', { name: '知识库', exact: true }).click();
  check('only explicit collection enters library', (await page.locator('.library-list > li').count()) === 1);
  await page.getByRole('button', { name: '历史记录', exact: true }).click();
  check('filters survive switching pages', (await page.getByRole('searchbox', { name: '搜索历史' }).inputValue()) === '历史视频 0');
  await page.getByRole('button', { name: '清除筛选', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.history-row').length === 40);
  await page.locator('.row-menu summary').first().click();
  await page.getByRole('button', { name: '从本地历史移除', exact: true }).first().click();
  await page.keyboard.press('Escape');
  await page.waitForSelector('.confirm-dialog', { state: 'detached' });
  check('cancel removal preserves history', (await page.locator('.history-row').count()) === 40);
  await page.locator('.row-menu summary').first().click();
  await page.getByRole('button', { name: '从本地历史移除', exact: true }).first().click();
  check('destructive dialog focuses cancel', await page.evaluate(() => document.activeElement?.textContent === '取消'));
  await page.locator('.confirm-dialog').getByRole('button', { name: '移除', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.video-title')?.textContent === '历史视频 1');
  await page.getByRole('button', { name: '知识库', exact: true }).click();
  check('history removal does not delete knowledge', (await page.locator('.library-list > li').count()) === 1);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  check('page is kept in the address', (await page.evaluate(() => location.hash)) === '#settings');
  check('single settings page has five main sections', (await page.locator('.settings-section h2').count()) === 5);
  check('history backup actions are available', (await page.getByRole('button', { name: /^(导出完整历史|导入历史)$/ }).count()) === 2);
  check('advanced settings initially collapsed', (await page.locator('details.advanced[open]').count()) === 0);
  const ai = page.getByRole('switch', { name: /自动生成摘要/ });
  await ai.uncheck();
  check('disabled AI hides the connection', (await page.locator('.ai-connection').count()) === 0);
  await ai.check();
  // 已配置时只显示一行；密钥不回显。
  check('configured AI is one line', /OpenAI/.test(await page.locator('.ai-current').innerText()) && (await page.locator('.provider-choice').count()) === 0);
  const modelList = (count, prefix) => ({ data: Array.from({ length: count }, (_, i) => ({ id: `${prefix}-${i + 1}`, name: `${prefix} ${i + 1}` })) });
  const listKeys = [];
  await page.route(/\/models$/, (route) => {
    listKeys.push(route.request().headers().authorization ?? '');
    const url = route.request().url();
    const list = url.includes('openrouter') ? modelList(30, 'router') : modelList(3, 'seek');
    return route.fulfill({ json: list, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' } });
  });
  await page.getByRole('button', { name: '更换', exact: true }).click();
  const keyBox = page.getByLabel('API 密钥', { exact: true });
  const saved = () => page.evaluate(() => window.__seed.settings.ai);
  check('saved key is never shown', (await keyBox.inputValue()) === '' && /已保存/.test(await keyBox.getAttribute('placeholder')));
  await page.locator('.provider-choice', { hasText: 'OpenRouter' }).click();
  await page.waitForFunction(() => document.querySelectorAll('#ai-model option').length === 31);
  check('public model list loads without a key', listKeys.at(-1) === '');
  await page.getByLabel('搜索模型', { exact: true }).fill('router 30');
  check('model search narrows the list', (await page.locator('#ai-model option').count()) === 2);
  await page.locator('#ai-model').selectOption('router-30');
  await page.getByRole('button', { name: '测试并保存', exact: true }).click();
  check('a new provider needs its own key', /请填写 API 密钥/.test(await page.locator('.ai-connection .inline-error').innerText()));
  await page.locator('.provider-choice', { hasText: 'DeepSeek' }).click();
  check('switching provider clears the model', (await page.locator('#ai-model').inputValue()) === '');
  await keyBox.fill('bad');
  await keyBox.blur();
  await page.waitForFunction(() => document.querySelectorAll('#ai-model option').length === 4);
  check('keyed list loads after the key is entered', listKeys.at(-1) === 'Bearer bad');
  await page.locator('#ai-model').selectOption('seek-2');
  await page.screenshot({ path: path.join(root, '.tmp/shots/workspace-ai-form.png'), fullPage: true });
  await page.getByRole('button', { name: '测试并保存', exact: true }).click();
  await page.waitForFunction(() => /401/.test(document.querySelector('.ai-connection .inline-error')?.textContent ?? ''));
  check('a failed test keeps the working connection', (await saved()).model === 'gpt-4o-mini' && (await saved()).apiKey === 'sk-demo');
  await page.evaluate(() => {
    window.__failSave = true;
  });
  await keyBox.fill('good');
  await page.getByRole('button', { name: '测试并保存', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.save-status')?.textContent.includes('保存失败'));
  check('failed save does not claim success', !(await page.locator('.save-status').textContent()).includes('已保存'));
  await page.evaluate(() => {
    window.__failSave = false;
  });
  await page.getByRole('button', { name: '重试保存', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.save-status')?.textContent.includes('已保存'));
  check(
    'retry persists the edited value',
    JSON.stringify([(await saved()).baseUrl, (await saved()).apiKey, (await saved()).model]) === JSON.stringify(['https://api.deepseek.com/v1', 'good', 'seek-2']),
  );
  await page.screenshot({ path: path.join(root, '.tmp/shots/workspace-settings.png'), fullPage: true });
  for (const width of [1280, 768, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const name of ['历史记录', '知识库', '设置']) {
      await page.getByRole('button', { name, exact: true }).click();
      check(
        `${name} has no horizontal overflow at ${width}px`,
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      );
    }
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole('button', { name: '历史记录', exact: true }).click();
  await page.screenshot({ path: path.join(root, '.tmp/shots/workspace-history.png') });
  await page.getByLabel('时间范围', { exact: true }).selectOption('custom');
  check('custom range reveals two dates', (await page.locator('.history-dates input[type=date]').count()) === 2);
  await page.locator('.row-menu summary').first().click();
  await page.screenshot({ path: path.join(root, '.tmp/shots/workspace-menu.png') });
  await page.getByRole('button', { name: '从本地历史移除', exact: true }).first().click();
  await page.screenshot({ path: path.join(root, '.tmp/shots/workspace-confirm.png') });
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: path.join(root, '.tmp/shots/workspace-mobile.png') });
  // 阅读页：摘要在字幕之前，笔记可以直接改，时间戳回到原视频。
  await page.setViewportSize({ width: 1000, height: 900 });
  const viewer = await browser.newPage({ viewport: { width: 1000, height: 900 } });
  viewer.on('pageerror', (error) => errors.push(error.message));
  await viewer.goto(pathToFileURL(path.join(root, '.tmp/shots/harness-viewer.html')).href + '?key=BV139bD6gEa8%3A40960721402');
  await viewer.waitForSelector('.cues li');
  check('summary and notes come before subtitles', (await viewer.locator('.viewer-section').evaluateAll((nodes) => nodes.map((node) => node.id).join())) === 'analysis,notes,subtitle');
  check('cue timestamps link into the video', /[?&]t=4$/.test(await viewer.locator('a.cue-ts').nth(1).getAttribute('href')));
  await viewer.locator('.viewer-search').fill('工具');
  check('subtitle search highlights matches', (await viewer.locator('.cues mark').count()) > 0);
  await viewer.getByRole('button', { name: '编辑', exact: true }).click();
  await viewer.getByLabel('随笔', { exact: true }).fill('第一行\n第二行');
  await viewer.getByRole('button', { name: '保存笔记', exact: true }).click();
  await viewer.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('笔记已保存'));
  check('notes are saved and shown', JSON.parse(await viewer.evaluate(() => window.__noteSaved)).freeform === '第一行\n第二行' && (await viewer.locator('#notes .viewer-summary').textContent()) === '第一行\n第二行');
  check('no browser runtime errors', errors.length === 0);
  console.log(JSON.stringify({ passed: checks.length, checks }, null, 2));
} finally {
  await browser.close();
}
