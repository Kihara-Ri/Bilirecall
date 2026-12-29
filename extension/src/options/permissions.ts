/**
 * 可选主机权限只声明了 https 通配、http://localhost 与 http://127.0.0.1 三种模式。
 * 请求一个没声明过的 origin 会直接返回 false（连弹窗都没有），所以这里先构造模式、
 * 再让用户确认 —— 本地模型（http://127.0.0.1:11434）也要走同一条路。
 */
export async function ensureOrigin(url: string, purpose: string): Promise<string> {
  let origin = '';
  try {
    origin = new URL(url).origin + '/*';
  } catch {
    throw new Error(`${purpose} 不是合法网址`);
  }
  if (await chrome.permissions.contains({ origins: [origin] })) return origin;
  if (!(await chrome.permissions.request({ origins: [origin] }))) throw new Error(`需要授权才能访问 ${origin}`);
  return origin;
}
