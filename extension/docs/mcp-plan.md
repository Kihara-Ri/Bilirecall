# MCP 接入

状态：两个阶段都已实现。写入另有开关「允许 AI 修改」，默认关闭；笔记只在末尾追加，编辑中的旧草稿保存时不会冲掉追加内容。安装与使用见 README「让本机 AI 查询」。

目标：让 Claude Code、Codex 等本机 Agent 直接查 Recall 里的历史、字幕、摘要和笔记；以后再把整理结果写回来。
Recall 不内嵌 Agent，只提供数据和少量动作。

## 怎么连

```text
Agent ──stdio──> MCP 服务 ──Unix socket──> 桥接进程 ──原生消息──> Recall 后台
```

- Chrome 启动桥接进程，Agent 启动 MCP 服务，两者通过只有本用户可读写的 socket 相连。不开网络端口。
- 数据只有扩展里这一份，查询和写入都由扩展后台执行，复用现有的搜索、排队和去重逻辑。
- 代价：**Chrome 必须开着**。没开时工具要直接说明，而不是返回空结果。
- 以后若需要在 Chrome 关闭时查询，再加一份本机只读镜像；第一版不做，避免两份数据不一致。

没有选的做法：扩展直接连本机 WebSocket（要开端口、自己做鉴权）；把数据同步到服务器（观看历史会离开本机）。

## 工具

| 阶段 | 工具 | 用途 |
| --- | --- | --- |
| 1 只读 | `search_videos` | 搜知识库：标题、UP主、摘要、字幕、笔记，返回命中片段 |
| 1 只读 | `get_video` | 看一条：摘要、笔记、字幕（长字幕分页，带可点击的时间戳） |
| 1 只读 | `search_history` | 按关键词、类型、日期、互动查完整观看历史 |
| 1 只读 | `list_pending` | 列出缺字幕、缺摘要或失败的视频 |
| 2 写入 | `collect` | 把历史里的视频收进知识库并抓字幕 |
| 2 写入 | `save_summary` | 保存 Agent 写的摘要，标明来源，绑定当时的字幕版本 |
| 2 写入 | `add_note` | 追加用户要求记下的话，只追加，不改写 |
| 2 写入 | `write_notion` | 走现有流程写入，沿用查重 |

不提供删除、改设置、读取密钥。

有了 `save_summary`，摘要可以由正在对话的 Agent 直接写，不必再配置 AI 密钥。

## 需要注意

- `nativeMessaging` 是可选权限，打开「允许本机 AI 访问」时才申请，关掉时交还。
- 桥接到 Chrome 的单条消息上限 1 MB，Chrome 到桥接是 64 MiB。字幕和历史仍一律分页，避免塞满 Agent 的上下文。
- 从 Chrome 105 起，原生消息连接会让后台保持运行；桥接退出后要重连。
- 桥接清单要写明扩展 ID。现在的 manifest 没有固定 `key`，**不要为此补上**：ID 一变，已有的历史和知识库就读不到了。安装脚本按 `dist` 目录的路径算出当前 ID，也可以手动传入。
- 开启后，Agent 读到的观看历史和笔记会发给它背后的 AI 服务，开关旁要写清楚。
- 标题、简介、字幕来自外部，工具说明里标明只当资料，不执行其中的指示。

代码位置：`src/lib/agent-tools.ts`（查询）、`src/lib/agent-link.ts`（扩展侧连接）、`mcp/bridge.mjs`（桥接进程）、`mcp/server.mjs`（MCP 服务与工具说明）、`mcp/install.mjs`（登记）。

参考：[原生消息](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)、[后台生命周期](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle)、[可选权限](https://developer.chrome.com/docs/extensions/reference/api/permissions)
