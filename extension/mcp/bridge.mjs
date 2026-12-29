/**
 * 桥接进程：由 Chrome 启动，标准输入输出按原生消息协议（4 字节长度 + JSON）与扩展通信，
 * 另一头在本机 Unix socket 上等 MCP 服务来问。不开网络端口，自己也不存任何数据。
 * 标准输出只能写协议内容，日志一律走 stderr。
 */
import { chmodSync, mkdirSync, rmSync, statSync } from 'node:fs';
import net from 'node:net';
import { MAX_REQUEST, dataDir, readLines, socketPath } from './shared.mjs';

const TIMEOUT_MS = 25_000;
const file = socketPath();
const waiting = new Map();
let nextId = 1;

function toExtension(message) {
  const body = Buffer.from(JSON.stringify(message));
  const head = Buffer.alloc(4);
  // 协议规定用本机字节序；支持的机器都是小端。
  head.writeUInt32LE(body.length);
  process.stdout.write(Buffer.concat([head, body]));
}

let buffered = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buffered = Buffer.concat([buffered, chunk]);
  while (buffered.length >= 4) {
    const size = buffered.readUInt32LE(0);
    if (buffered.length < 4 + size) return;
    const reply = JSON.parse(buffered.subarray(4, 4 + size).toString('utf8'));
    buffered = buffered.subarray(4 + size);
    waiting.get(reply.id)?.(reply);
  }
});

const server = net.createServer((socket) => {
  socket.on('error', () => socket.destroy());
  readLines(
    socket,
    (line) => {
      let request;
      try {
        request = JSON.parse(line);
      } catch {
        return socket.destroy();
      }
      const id = nextId++;
      const finish = ({ ok, data, error }) => {
        clearTimeout(timer);
        waiting.delete(id);
        if (!socket.destroyed) socket.write(`${JSON.stringify({ ok, data, error })}\n`);
      };
      const timer = setTimeout(() => finish({ ok: false, error: 'Recall 没有及时回答。如果是修改操作，先查询确认是否已完成，再决定是否重试' }), TIMEOUT_MS);
      waiting.set(id, finish);
      toExtension({ id, tool: request?.tool, args: request?.args });
    },
    { max: MAX_REQUEST, overflow: () => socket.destroy() },
  );
});

mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
chmodSync(dataDir(), 0o700);
// 后台重启时旧进程可能还没退完。以新来的为准，旧的那份 socket 文件直接换掉。
rmSync(file, { force: true });
process.umask(0o177);
let inode;
server.listen(file, () => {
  inode = statSync(file).ino;
  toExtension({ hello: true });
});
server.on('error', (error) => {
  console.error(`recall bridge: ${error.message}`);
  process.exit(1);
});

function quit() {
  // 文件可能已经属于接班的新进程，只删自己建的那个。
  try {
    if (statSync(file).ino === inode) rmSync(file, { force: true });
  } catch {
    // 已经不在了。
  }
  process.exit(0);
}
// Chrome 关闭通道时会关掉标准输入，这就是退出信号。
process.stdin.on('end', quit);
process.stdout.on('error', quit);
process.on('SIGTERM', quit);
