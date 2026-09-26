import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, readFile, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 打包 Chrome Web Store 上传专用的 zip。
 *
 * 与 release.mjs 生成的 Recall-v*.zip（解压后「加载已解压」用，manifest 在
 * bilirecall-x.y.z/ 子目录里）不同，商店上传要求 manifest.json 位于 zip 根目录，
 * 所以这里从暂存目录内部打包，产物为 Recall-v{version}-store.zip。
 *
 * Run: npm run store-zip（建议先 npm run verify 保证 dist 是最新构建）
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(root, '..');

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

if (!existsSync(path.join(root, 'dist/manifest.json'))) fail('找不到 dist/manifest.json：先运行 npm run build');

const version = JSON.parse(await readFile(path.join(root, 'dist/manifest.json'), 'utf8')).version;
const stage = path.join(os.tmpdir(), `bilirecall-store-${version}`);
await rm(stage, { recursive: true, force: true });
await cp(path.join(root, 'dist'), stage, { recursive: true });
execFileSync('find', [stage, '-name', '.DS_Store', '-delete'], { stdio: 'inherit' });

// 顶层至少要有 manifest 与图标，否则商店上传直接报错。
for (const required of ['manifest.json', 'icons/icon128.png', 'background.js']) {
  if (!existsSync(path.join(stage, required))) fail(`打包中止：产物缺少 ${required}`);
}

const zipPath = path.join(repo, `Recall-v${version}-store.zip`);
await rm(zipPath, { force: true });
// 在暂存目录内执行 zip，保证条目不带子目录前缀（manifest.json 落在 zip 根目录）。
execFileSync('zip', ['-r', '-X', '-q', zipPath, '.'], { cwd: stage, stdio: 'inherit' });

const { size } = await stat(zipPath);
const digest = createHash('sha256').update(await readFile(zipPath)).digest('hex');
console.log(`✓ 商店上传包：Recall-v${version}-store.zip（${(size / 1024).toFixed(0)} KB，SHA-256 ${digest}）`);
console.log(`  上传入口：https://chrome.google.com/webstore/devconsole → 新建商品 → 上传此 zip`);
