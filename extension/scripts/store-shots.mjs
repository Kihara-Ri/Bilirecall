import { execFileSync } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';

/**
 * 生成 Chrome Web Store 商店页截图（必须是 1280×800 或 640×400）。
 *
 * 先跑 scripts/shots.mjs 重新生成 .tmp/shots/ 里的 UI harness（固定种子数据，
 * 无需真实 B站 登录态），再以 1280×800 视口截取：管理页三个标签、阅读页，
 * 以及一张把 396px 弹窗居中摆在品牌色渐变背景上的合成图。
 *
 * Run: npm run store-shots（产物在 extension/assets/store/）
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const harnessDir = path.join(root, '.tmp/shots');
const outDir = path.join(root, 'assets/store');
await mkdir(outDir, { recursive: true });

console.log('✓ 生成 UI harness（scripts/shots.mjs）');
execFileSync('node', [path.join(root, 'scripts/shots.mjs')], { stdio: 'inherit' });

const browser = await chromium.launch({ channel: 'chromium', headless: true });
const W = 1280;
const H = 800;

const harness = (file, query = '') => pathToFileURL(path.join(harnessDir, file)).href + query;

async function shot(name, url, { setup } = {}) {
  const page = await browser.newPage({ viewport: { width: W, height: H } });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForTimeout(400);
  if (setup) await setup(page);
  await page.screenshot({ path: path.join(outDir, `${name}.png`) });
  console.log(`saved assets/store/${name}.png`);
  await page.close();
}

// 管理页：历史记录（默认标签）、知识库、设置。
const tab = (label) => async (page) => {
  await page.evaluate((name) => {
    const buttons = Array.from(document.querySelectorAll('.workspace-nav nav button'));
    const index = { library: 1, settings: 2 }[name];
    buttons[index]?.click();
  }, label);
  await page.waitForTimeout(250);
};

await shot('store-history', harness('harness-options.html'));
await shot('store-library', harness('harness-options.html'), { setup: tab('library') });
await shot('store-settings', harness('harness-options.html'), { setup: tab('settings') });

// 阅读页：字幕全文 + 摘要 + 笔记。
await shot('store-viewer', harness('harness-viewer.html', '?key=BV139bD6gEa8%3A40960721402'));

// 弹窗：396px 的 .popup 居中放到品牌色渐变画布上（商店截图必须 1280×800）。
await shot('store-popup', harness('harness-popup.html'), {
  setup: async (page) => {
    await page.addStyleTag({
      content: `
        body {
          min-height: 100vh;
          margin: 0;
          display: flex;
          justify-content: center;
          align-items: center;
          background: linear-gradient(150deg, #fb7299 0%, #f08bb1 38%, #3d6fe0 100%);
        }
        #app { display: flex; }
        .popup { border-radius: 14px; box-shadow: 0 24px 60px rgba(0, 0, 0, 0.35); }
      `,
    });
    await page.waitForTimeout(150);
  },
});

await browser.close();

// 小型宣传图 440×280（可选资产）：品牌渐变 + 图标 + 一句话，不带圆角与描边（商店要求）。
{
  // setContent 的页面没有 file: 源，加载不了本地图片，图标需要以 data URL 内嵌。
  const icon = await readFile(path.join(root, 'dist/icons/icon128.png'));
  const iconUrl = `data:image/png;base64,${icon.toString('base64')}`;
  const browser = await chromium.launch({ channel: 'chromium', headless: true });
  const page = await browser.newPage({ viewport: { width: 440, height: 280 } });
  await page.setContent(`<!doctype html><html><body style="margin:0">
    <div style="width:440px;height:280px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;
      background:linear-gradient(150deg,#fb7299 0%,#f08bb1 45%,#3d6fe0 100%);font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;">
      <div style="display:flex;align-items:center;gap:10px">
        <img src="${iconUrl}" width="72" height="72" alt="" />
        <div style="font-size:34px;font-weight:700;color:#fff">Recall</div>
      </div>
      <div style="font-size:17px;color:rgba(255,255,255,.92)">把看过的 B站视频沉淀成可检索的知识库</div>
    </div>
  </body></html>`);
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(outDir, 'promo-440x280.png') });
  console.log('saved assets/store/promo-440x280.png');
  await browser.close();
}

console.log(`✓ 商店截图完成：5 张 1280×800 PNG + 1 张 440×280 宣传图，在 extension/assets/store/`);
