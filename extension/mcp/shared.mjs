import os from 'node:os';
import path from 'node:path';

/** 与 src/lib/agent-link.ts 的 AGENT_HOST 一致。 */
export const HOST_NAME = 'com.recall.mcp';
/** 只有本用户能进的目录；测试用环境变量换到临时目录。 */
export const dataDir = () => process.env.RECALL_MCP_DIR || path.join(os.homedir(), '.local/share/recall-mcp');
export const socketPath = () => path.join(dataDir(), 'recall.sock');
/** Agent 发来的请求只有几个短参数；Chrome 也不接收超过 1 MB 的单条消息。 */
export const MAX_REQUEST = 64 * 1024;

/** 按行切分字节流；一行超过上限就调用 overflow，不会无限占内存。 */
export function readLines(stream, onLine, { max = Infinity, overflow = () => {} } = {}) {
  let rest = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    rest += chunk;
    let end;
    while ((end = rest.indexOf('\n')) >= 0) {
      const line = rest.slice(0, end);
      rest = rest.slice(end + 1);
      if (line.length > max) return overflow();
      if (line.trim()) onLine(line);
    }
    if (rest.length > max) overflow();
  });
}
