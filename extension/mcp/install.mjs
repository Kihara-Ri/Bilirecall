/**
 * 登记本机连接程序：npm run mcp:install [-- <扩展 ID>]，撤销用 npm run mcp:uninstall。
 * 只写两个文件：Chrome 的原生消息清单，和一个启动脚本。不改任何 AI 工具的配置，只打印要运行的命令。
 */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST_NAME, dataDir } from './shared.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

/** 未打包扩展的 ID 由加载目录的路径算出（Chromium 的规则：SHA-256 前 16 字节，每半字节映射到 a–p）。 */
export function unpackedId(directory) {
  const hex = createHash('sha256').update(directory).digest('hex').slice(0, 32);
  return [...hex].map((digit) => 'abcdefghijklmnop'[parseInt(digit, 16)]).join('');
}

/** process.execPath 常带版本号（Homebrew 升级后就失效），优先用 PATH 里指向同一程序的那个。 */
function nodePath() {
  const real = realpathSync(process.execPath);
  const found = (process.env.PATH ?? '')
    .split(path.delimiter)
    .map((directory) => path.join(directory, 'node'))
    .find((file) => path.isAbsolute(file) && existsSync(file) && realpathSync(file) === real);
  return found ?? process.execPath;
}
const quote = (value) => `'${value.replaceAll("'", `'\\''`)}'`;

export function install({ ids, manifests, node = nodePath() }) {
  mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  const launcher = path.join(dataDir(), 'host');
  // Chrome 启动程序时没有登录 shell 的 PATH，所以写绝对路径。
  writeFileSync(launcher, `#!/bin/sh\nexec ${quote(node)} ${quote(path.join(here, 'bridge.mjs'))}\n`);
  chmodSync(launcher, 0o700);
  mkdirSync(manifests, { recursive: true });
  const manifest = path.join(manifests, `${HOST_NAME}.json`);
  const content = {
    name: HOST_NAME,
    description: 'Recall 与本机 AI 的连接程序',
    path: launcher,
    type: 'stdio',
    allowed_origins: ids.map((id) => `chrome-extension://${id}/`),
  };
  writeFileSync(manifest, `${JSON.stringify(content, null, 2)}\n`);
  return { launcher, manifest };
}

function main() {
  if (process.platform !== 'darwin') {
    console.error('目前只支持 macOS。');
    process.exit(1);
  }
  const manifests = path.join(os.homedir(), 'Library/Application Support/Google/Chrome/NativeMessagingHosts');
  const args = process.argv.slice(2);
  if (args.includes('--uninstall')) {
    for (const file of [path.join(manifests, `${HOST_NAME}.json`), path.join(dataDir(), 'host')]) {
      rmSync(file, { force: true });
      console.log(`已删除 ${file}`);
    }
    return;
  }
  const bad = args.find((id) => !/^[a-p]{32}$/.test(id));
  if (bad) {
    console.error(`这不是扩展 ID：${bad}`);
    process.exit(1);
  }
  const ids = args.length ? args : [unpackedId(path.resolve(here, '../dist'))];
  const { launcher, manifest } = install({ ids, manifests });
  const server = quote(path.join(here, 'server.mjs'));
  console.log(`已登记连接程序：
  ${manifest}
  ${launcher}
允许访问的扩展 ID：${ids.join('、')}
（和设置页显示的不一致时，运行 npm run mcp:install -- <设置页里的 ID>）

接下来：
1. 在 Recall 设置里打开「允许本机 AI 访问」；已打开就点「重新连接」。
2. 把 Recall 加进你用的 AI 工具：
   Claude Code：claude mcp add --scope user recall -- node ${server}
   Codex：      codex mcp add recall -- node ${server}`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
