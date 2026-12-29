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
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '知识库' }).click();
  check('only explicit collection enters library', (await page.locator('.library-list > li').count()) === 1);
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '历史记录' }).click();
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
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '知识库' }).click();
  check('history removal does not delete knowledge', (await page.locator('.library-list > li').count()) === 1);
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '设置' }).click();
  check('page is kept in the address', (await page.evaluate(() => location.hash)) === '#settings');
  check('single settings page has seven main sections', (await page.locator('.settings-section h2').count()) === 7);
  check('history backup actions are available', (await page.getByRole('button', { name: /^(导出完整历史|导入历史)$/ }).count()) === 2);
  check('advanced settings initially collapsed', (await page.locator('details.advanced[open]').count()) === 0);
  const groups = page.getByRole('navigation', { name: '设置分组' }).getByRole('button');
  check('settings groups are listed once each', (await groups.count()) === 8);
  await groups.filter({ hasText: 'Notion' }).click();
  await page.waitForFunction(() => document.querySelector('.settings-bar nav button.selected')?.textContent === 'Notion');
  // 平滑滚动要一会儿才到位。
  await page.waitForFunction(() => window.scrollY > 0);
  check('jumping to a group highlights it', true);
  await page.evaluate(() => window.scrollTo(0, 0));
  const agent = page.getByRole('switch', { name: /允许本机 AI 访问/ });
  const agentSaved = () => page.evaluate(() => Boolean(window.__seed.settings.agent?.enabled));
  check('agent access is off by default', !(await agent.isChecked()) && (await page.locator('.agent-status').count()) === 0);
  await page.evaluate(() => {
    window.__denyPermission = true;
  });
  await agent.click();
  await page.getByText('未打开').waitFor();
  check('refusing the permission leaves agent access off', !(await agent.isChecked()) && !(await agentSaved()));
  await page.evaluate(() => {
    window.__denyPermission = false;
  });
  await agent.click();
  await page.getByText('npm run mcp:install').waitFor();
  check('missing host program says what to run', await agentSaved());
  await page.evaluate(() => {
    window.__agent = { state: 'connected' };
  });
  await page.getByRole('button', { name: '重新连接' }).click();
  await page.getByText('已就绪').waitFor();
  const writeSwitch = page.getByRole('switch', { name: /允许 AI 修改/ });
  check('agent writing stays off until switched on separately', !(await writeSwitch.isChecked()));
  await writeSwitch.click();
  await page.waitForFunction(() => window.__seed.settings.agent.write === true);
  await agent.click();
  await page.waitForFunction(() => window.__permRemoved);
  check('turning agent access off gives the permission back', !(await agentSaved()));
  check('turning access off also turns writing off', await page.evaluate(() => window.__seed.settings.agent.write === false));
  const ai = page.getByRole('switch', { name: /自动生成摘要/ });
  await ai.uncheck();
  check('disabled AI hides the connection', (await page.locator('.model-section, .connection-card').count()) === 0);
  const textModel = { input_modalities: ['text'], output_modalities: ['text'] };
  let listFails = true;
  const listKeys = [];
  await page.route(/\/models$/, (route) => {
    listKeys.push(route.request().headers().authorization);
    const headers = { 'access-control-allow-origin': '*' };
    if (route.request().url().includes('opencode')) {
      if (listFails) return route.fulfill({ status: 503, json: {}, headers });
      return route.fulfill({ json: { data: [{ id: 'glm-9', type: 'chat', name: 'GLM 9' }, { id: 'glm-r', type: 'responses' }] }, headers });
    }
    const data = [
      ...Array.from({ length: 70 }, (_, i) => ({ id: `qwen/q-${i}`, name: `Qwen: Q ${i}`, architecture: textModel })),
      ...Array.from({ length: 14 }, (_, i) => ({ id: `lab${i}/m`, name: `Lab ${i}: M`, architecture: textModel })),
      { id: 'deepseek/v4', name: 'DeepSeek: V4', architecture: textModel },
    ];
    return route.fulfill({ json: { data }, headers });
  });
  await ai.check();
  const card = page.locator('.model-section');
  const saved = () => page.evaluate(() => window.__seed.settings.ai);
  const vendors = card.locator('.vendor-bubbles .bubble');
  const models = card.locator('.model-bubbles .bubble');
  const feedback = (text) => page.waitForFunction((value) => document.querySelector('.settings-feedback')?.textContent.includes(value), text);
  check('current connection is spelled out with a masked key', /gpt-4o-mini[\s\S]*OpenAI 模型 · 经 自定义 API[\s\S]*••••/.test(await page.locator('.connection-card').innerText()));
  check('the full key is never on the page', !(await page.locator('.workspace').innerHTML()).includes('sk-demo'));
  check('an address saved before the upgrade opens as custom', (await page.getByLabel('API 基础地址').inputValue()) === 'https://api.openai.com/v1' && (await page.getByLabel('模型 ID').inputValue()) === 'gpt-4o-mini');
  const keyBox = page.getByLabel('API Key', { exact: true });
  check('a saved key can be kept', /已保存 .*留空则沿用/.test(await keyBox.getAttribute('placeholder')));
  await page.getByLabel('API 基础地址').fill('https://other.example/v1');
  check('another address does not inherit the key', /输入所选服务商/.test(await keyBox.getAttribute('placeholder')));
  await page.getByRole('radio', { name: 'OpenCode Go' }).check();
  await card.getByRole('button', { name: '重试加载' }).waitFor();
  check('a failed list explains itself', /HTTP 503/.test(await card.locator('.catalog-status').innerText()));
  listFails = false;
  await card.getByRole('button', { name: '重试加载' }).click();
  await models.first().waitFor();
  check('a one-company list opens without a click', (await models.count()) === 1 && (await card.getByRole('searchbox').count()) === 0);
  await page.getByRole('radio', { name: 'OpenRouter' }).check();
  await vendors.first().waitFor();
  check('model lists load without a key', listKeys.every((value) => !value));
  check('common companies come first, the rest are folded', (await vendors.allInnerTexts()).join() === 'DeepSeek,Qwen');
  await card.getByRole('button', { name: '更多 14 家' }).click();
  check('all companies can be shown', (await vendors.count()) === 16);
  await card.getByRole('button', { name: '收起' }).click();
  check('the key is asked for only after a model is chosen', (await keyBox.count()) === 0);
  await page.getByRole('radio', { name: 'Qwen', exact: true }).check();
  check('a long company list is capped', (await models.count()) === 60 && /还有 10 个/.test(await card.innerText()));
  await card.getByRole('searchbox').fill('v4');
  check('search spans companies', (await models.allInnerTexts()).join() === 'DeepSeek: V4' && (await vendors.count()) === 0);
  await page.getByRole('radio', { name: 'DeepSeek: V4' }).check();
  await card.getByRole('searchbox').fill('');
  check('choosing from search opens that company', await page.getByRole('radio', { name: 'DeepSeek', exact: true }).isChecked());
  await page.getByRole('button', { name: '保存并测试', exact: true }).click();
  await feedback('请填写所选服务商的 API Key');
  await keyBox.fill('bad');
  await page.getByRole('button', { name: '保存并测试', exact: true }).click();
  await feedback('401');
  check('a failed test keeps the working connection', (await saved()).model === 'gpt-4o-mini' && (await saved()).apiKey === 'sk-demo');
  await page.screenshot({ path: path.join(root, '.tmp/shots/workspace-ai-form.png'), fullPage: true });
  await page.evaluate(() => {
    window.__failSave = true;
  });
  await keyBox.fill('good-key-0123456789');
  await page.getByRole('button', { name: '保存并测试', exact: true }).click();
  await feedback('无法保存 API 配置');
  check('failed save does not claim success', /保存失败/.test(await page.locator('.save-status').textContent()));
  await page.evaluate(() => {
    window.__failSave = false;
  });
  await page.getByRole('button', { name: '重试保存', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.save-status')?.textContent.includes('已保存'));
  check(
    'retry persists the edited value',
    JSON.stringify([(await saved()).baseUrl, (await saved()).apiKey, (await saved()).model]) === JSON.stringify(['https://openrouter.ai/api/v1', 'good-key-0123456789', 'deepseek/v4']),
  );
  await page.getByRole('button', { name: '保存并测试', exact: true }).click();
  await feedback('连接测试通过，已保存 deepseek/v4');
  check('the card follows the saved connection', /deepseek\/v4[\s\S]*经 OpenRouter[\s\S]*good••••6789/.test(await page.locator('.connection-card').innerText()));
  await page.getByRole('button', { name: '清除 API Key', exact: true }).click();
  await feedback('API Key 已清除');
  check('clearing removes only the key', (await saved()).apiKey === '' && (await saved()).model === 'deepseek/v4' && /待配置/.test(await page.locator('.saved-connection').innerText()));
  await page.screenshot({ path: path.join(root, '.tmp/shots/workspace-settings.png'), fullPage: true });
  for (const width of [1280, 768, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const name of ['历史记录', '知识库', '设置']) {
      await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name }).click();
      check(
        `${name} has no horizontal overflow at ${width}px`,
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      );
    }
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '历史记录' }).click();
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
