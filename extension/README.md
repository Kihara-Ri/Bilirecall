# Recall · B站 / YouTube → Notion 知识库（Chrome 扩展）

把你在 B站**点赞 / 投币 / 收藏 / 分享**过的视频，自动沉淀成可检索的知识：

1. 用你浏览器里的登录态读取视频信息与字幕（**修好了“同一 BV/CID 拿到不同字幕”**）；
2. 抓取时做**多次一致读取校验**，不确定就标记待复核，绝不把可疑正文写进 Notion；
3. 可选调用任意 OpenAI 兼容模型生成摘要 / 提纲 / 关键点；
4. 通过 Integration Token 写入 Notion（支持 data source 数据库或页面）：标题 / 视频ID / UP主 / 日期 / Summary / 我的记录分列写入，带上封面，字幕正文按段落合并（补标点、去时间轴）。Notion 是**可选**的：关掉自动同步后流程里不出现该步骤，摘要整理好点「复制给 AI 管理」交给 Agent；
5. 记录你自己的想法（印象深刻、值得进一步思考、自由笔记）；
6. 导出对人和 AI Agent 都友好的 Markdown / JSONL / JSON，便于检索与 RAG。

## 字幕一致性：为什么不会每次都抓到不同的字幕

社区里长期有「**BV 号和 CID 都没变，字幕内容却不一样**」的报告（本仓库 issue #7、bilibili-api #841）。完整调查与其他项目的解法对照见 [`docs/subtitle-instability.md`](docs/subtitle-instability.md)，结论是三类原因叠加：

| 根因 | 说明 |
| --- | --- |
| **取 `subtitles[0]`** | 同一分 P 可以有多条轨道（`zh-Hans` / `ai-zh` / `zh-Hant` / `en`），数组顺序不保证稳定，每次可能选到不同语言、不同正文 |
| **接口迁移** | `/x/player/v2` 已迁移为需要 WBI 签名的 `/x/player/wbi/v2`；未签名或参数不全时可能命中共享缓存 / 降级响应，返回**别的视频**的字幕 |
| **把签名 URL 当成内容变化** | 字幕 CDN 的签名 URL 每次都不同；同时旧代码把空轨道列表一律当成「没有字幕」 |

扩展对应的八条防线（括号里就是代码位置）：

1. **权威来源前置**（`content/inject.ts`）：MAIN world 在 `document_start` 挂钩 `fetch` / XHR，截获**页面自己播放器**发出的 `/x/player/wbi/v2` 响应，直接拿到当前视频实际使用的 `aid` / `cid` / `bvid` 与轨道列表。这样连「另发一次请求可能拿到别的视频」的窗口都被关掉。
2. **自己请求时用 WBI 签名**（`lib/wbi.ts` + `lib/bili.ts`）：走 `/x/player/wbi/v2`，参数含 `bvid` + `aid` + `cid` + `isGaiaAvoided=false` + `web_location=1315873`；命中风控码（-352 / -403 / -400）就丢弃缓存的密钥重新签名重试。JSON 无轨道时兜底二进制接口 `/x/v2/subtitle/web/view`（`lib/protobuf.ts`）。
3. **确定性选轨**（`chooseTrack`）：按 `(语言优先级, language, track id)` 排序，同一个请求永远选出同一个轨道；指定语言 / 轨道 id 缺失时报错，不静默换语言。
4. **一致读取**（`resolveSubtitle`）：同一条轨道**独立读取至少 2 次**，把正文与时间轴规范化后算 SHA-256（`digestSegments`），两次完全相同才采信；不一致就重新获取签名 URL 再读，超过上限抛 `UnstableSubtitle` 标为待复核，**不把可疑正文写进 Notion**。
5. **身份核对**（`buildSnapshot` / `view`）：播放器响应里的 `bvid` / `aid` / `cid` 与请求不一致直接判失败（`IdentityMismatch`）。
6. **签名过期只刷新同一条轨道**：正文请求遇到 401 / 403 时重新解析的仍是同一个 track id，不换语言。
7. **URL 与占位符安全**（`isUsableSubtitleUrl`）：只接受 B站 域名（`*.hdslb.com` / `*.bilibili.com` / `*.biliapi.net`）下的 HTTPS 地址，拒绝带百分号编码控制字节的混淆占位地址。
8. **时间轴与登录语义**（`clampSegments`）：AI 字幕越界的时间戳会被裁剪并写一条警告；`need_login_subtitle` / `-101` 分别报「需要登录」「登录态已失效」，不与「没有字幕」混淆。

怎么验证：`tests/wbi.test.ts` 用固定向量校验签名；`tests/subtitle.test.ts` 只调换轨道顺序（旧算法会选到不同语言，新算法始终返回同一个 track id）；`npm run e2e` 在真实 Chromium 里跑两种 CDN 行为——稳定时两次一致才落库（`observations: 2`），每次返回不同正文时拒绝采信并跳过 Notion。

## 为什么是 TypeScript

需求本质是“一个在浏览器里跑的扩展”：

- MV3 的 service worker、content script、popup/options 页面**本来就是 JS/TS**，用 TypeScript 可以一套语言 + 一套类型贯穿全链路（`chrome.*` 官方类型、消息协议类型）。
- 最关键的那步——“抓页面播放器自己的响应”——**只能在浏览器里做**：只有扩展能拿到 `/x/player/wbi/v2` 的原始响应和登录态。用 Python 只能退化成“再发一次请求”，那正是随机字幕的来源。
- Notion / AI / 存储 / 导出都有成熟的一手 JS 生态，构建与测试（esbuild + Vitest + Playwright）也最省事。

因此主实现选 **TypeScript（esbuild 打包 + Preact UI + Vitest + Playwright）**；旧 Python v2 作为历史实现保留在仓库里。

## 安装（开发者加载）

```sh
cd extension
npm install
npm run build        # 产物在 extension/dist
```

需要 Chrome / Chromium 120+（历史任务使用 30 秒 alarms 唤醒）。

Chrome → `chrome://extensions` → 打开「开发者模式」→「加载已解压的扩展程序」→ 选择 `extension/dist`。

> 代码里固定用 **Chromium 系**（Chrome / Edge / Brave 等）加载；Chrome 137+ 出于安全已忽略命令行的 `--load-extension`，手动加载不受影响。

## 使用

1. 打开任意 B站视频，点一下**点赞 / 投币 / 收藏 / 分享**（任一动作都会自动记录这条视频）。
2. 没有登录 B站 时，面板右上角会出现「登录 B站」；登录正常时什么都不显示。更新历史在历史页操作。
3. 点扩展图标查看当前视频。「处理流程」只用一句话说明现在怎样（还没整理 / 还差摘要 / 正在写入 Notion… / 字幕没抓到 / 已整理好），右边是各步的小标记，下面是摘要。
4. 点「整理视频」按顺序补齐字幕 → 摘要 → Notion；失败时按钮变成「重试」；全部完成后变成「阅读全文」，打开阅读页搜索字幕、改笔记、下载 SRT / TXT / Markdown / JSON。
5. 不常用的操作收在「更多」：下载字幕、重做某一步、打开 Notion、核对 Notion（查这条视频是否还在库里，已被删掉就标回未完成）。写入详情（自动补的列 / 没匹配到的列）也在这里。
   **重复推送会被拒绝**：重新写入 Notion 时先按「视频ID」查库，命中就不再建页，直接把记录指向已有页面并说明原因（同一条视频不会出现两个页面）。
   「我的笔记」单独一张卡片，分印象深刻 / 待思考 / 随笔，**自动保存**（停笔约 2 秒、失焦或关闭面板都会写入），面板的进度轮询不会覆盖正在写的内容。
6. 打开管理页，默认进入 **历史记录**：按日期浏览封面、标题、UP主、观看时间与进度；支持搜索，按类型、时间、互动筛选；封面底部的进度条表示看到哪里，点击继续播放。每行右侧「收录」直接加入知识库。
7. **知识库**只显示收录内容：可以按未完成 / 出错 / 有笔记筛选，出错的可以就地重试。点封面播放原视频，点标题打开阅读页看摘要、改笔记、搜字幕；点时间戳从那一刻播放。导出和写入 Notion 不作用于仅导入的历史。
8. **设置**为单列分组：历史记录、备份与导出、知识库、AI 摘要、Notion、更多。关闭服务时收起表单但保留配置；提示词、字幕重试参数、Webhook 和诊断按需展开。写入成功才显示“已保存”，失败可重试。
   **模型连接**照 Subtext 的设置页：选服务商（OpenCode Go / OpenRouter / 自定义 API）→ 选模型提供商 → 选模型 → 填 API Key → 保存并测试。真实请求通过后，地址、Key、模型才一起替换正在使用的配置。Key 只显示掩码，并且只跟着原来的地址走，换服务商要重新填。OpenAI、DeepSeek 直连和本机服务用「自定义 API」；不校验 Key 的本机服务随便填一个即可。

### Notion 准备

1. 建一个数据库。列名可以自取，但**标题列（title）必须有**，其余按需要准备：

   | 列名（别名） | 类型 | 写入内容 |
   | --- | --- | --- |
   | 任意名 | title | 视频标题 |
   | `视频ID`（`BV号`、`bvid`） | rich text | 视频 BV 号，也是「是否已在库」查询用的键 |
   | `URL`（`链接`） | url（或 rich text） | 视频链接 |
   | `UP主`（`UP主名称`、`作者`、`上传者`、`博主`） | rich text（或 select） | UP主名称 |
   | `日期`（`发布日期`、`视频日期`） | date（或 rich text） | 视频发布日期 |
   | `摘要`（`Summary`、`总结`、`概要`） | rich text | AI 生成的 Summary |
   | `我的记录`（`我的笔记`、`笔记`） | rich text | 你的「印象深刻 / 待思考 / 随笔」（有该列才写） |
   | `标签`（`Tags`） | multi select | AI 标签 |
   | `分区`（`分类`）、`字幕语言` | select | 分区、字幕轨道语言 |
   | `加入时间`（`记录时间`）、`发布时间` | date | 记录时间 / 发布时间 |

   列名不必和上表完全一致：先精确匹配、再匹配别名、最后按包含关系匹配，且一列只会被写一次（`UP主名称`、`Summary`、`发布日期` 都能认出来）。没有匹配到列的项会在弹窗「更多」里列出来；开着「自动补齐缺失的列」时它们会在写入前被自动创建（`视频ID` / `UP主` / `日期` / `摘要` / `我的记录`…）。Notion 的 API 不允许改已有列的类型，类型不对的列会在「测试连接」里报出来，需要手动改名或改类型。

2. 创建 integration 并把它连接到该数据库（页面右上 `•••` → `Connections` → `Add connections`）。
3. Data Source ID **不是** Database ID：用 `GET /v1/databases/<database_id>` 返回的 `data_sources[0].id`，或在数据库 `•••` → `Manage data sources` → `Copy data source ID`。
4. 封面写进 Notion 页面的 cover：扩展把封面**上传到 Notion**（`POST /v1/file_uploads` 单段上传，再按 id 引用），上传失败才回退成外链。必须上传的原因是 B站 CDN 对带外部 Referer 的请求返回 403，直接给外部链接时 Notion 抓不到图。**插件面板不显示封面**（阅读页仍显示）。

扩展只会写数据库里**已存在且类型匹配**的属性，缺列也能导入（内容都会进正文）。设置页「测试连接」会先验 Token，再取该 Data Source 的 schema 逐列报告，不会出现"测试通过但写入失败"。

### 本地归档（B站 的历史会过期）

- **完整历史**：视频、番剧、直播、专栏、课程全部保存，并记录每次观看。历史页可按类型、日期筛选，也可切换成「每次观看一条」。
- **备份与迁移**：在「设置 → 备份与导出」导出完整历史，或导入「Bilibili 无限历史记录」导出的 JSON。历史只存在本机浏览器，卸载扩展会一并删除，请定期导出。
- **尽量不漏**：在这个 Chrome 里播放的视频当场入库；其他设备上的观看来自 B站 云端历史，Chrome 开着时约每 5 分钟拉取一次。登录失效或更新长时间失败时，图标显示 `!`。Chrome 关着期间在其他设备重看同一视频多次，B站 只提供最后一次。
- 打开历史先展示本机记录。默认超过 5 分钟未完成更新时后台获取最新历史；“更新历史”可手动触发。
- 首次按服务端游标自动分批获取可用历史；点赞与收藏也按页读取。任务游标持久化到 `chrome.storage.local`，关闭页面或 SW 休眠后通过 alarms 续传。之后每次翻到上次完整同步的时间为止。
- 互动状态分批补全，每批最多 5 条、逐条间隔至少 350ms，批次间隔至少 1 秒。投币只覆盖本地已发现的视频，不声称是账号完整投币历史。
- 未确认的互动状态为未知，不当作未点赞 / 未投币；筛选只展示已确认正值。这里的“过”是最近确认状态，不是安装前取消操作的完整日志。
- 本次没返回不代表已删除：旧本地历史始终保留。没有可靠观看时间的记录独立分组；仅点赞/收藏但没有观看证据的记录在对应筛选中显示，不冒充普通观看历史。
- 更新不会调用 AI / Notion，不覆盖已有字幕、摘要、笔记。新历史默认不收录；视频页原有点赞 / 投币 / 收藏 / 分享触发收录的规则保持不变。
- 失败时保留本地列表，显示简洁错误、登录入口和重试。非历史来源部分失败在“详情”中说明，可再次更新补全。
- “从本地历史移除”会删除本机的观看记录（重新观看后会再次出现），不删除 B站记录或知识库；知识库删除本地记录需确认，不删除已有 Notion 页面。
- **观看时间会被纠正**：早期版本把「同步那一刻」当成观看时间（新建记录的占位时间被 max 进 `watched.lastAt`）。同步时只认真实播放证据（`visits` / `maxProgressRatio`；`secondsWatched` 不算，历史进度也会写它），所以升级后再同步一次，这些时间会被 B站 的 `view_at` 覆盖回真实观看时间；已经被 B站 清理又没有播放证据的，则如实显示成「B站历史 / 点赞 …」而不是假装刚看过。
- **筛选栏不会被坏记录拖死**：渲染期一次异常会让整棵 Preact 视图停止更新（表现就是「卡在一个选项上，再也点不动」）。因此每行都包了错误边界（坏记录只跳过自己那一行），时间戳一律先过 `safeTime`（`Date` 表示不了的当未知并显示 `—`），旧记录缺失的 `steps` / 嵌套字段在 `normalizeRecord` 里补齐。
- **轮询很便宜**：历史页只轮询「状态 + 归档版本号」（实测 1–4 毫秒），归档真的变了才重读记录。以前每 2 秒把整份归档（含字幕、摘要）搬一遍，实测 191 条记录时单次约 1.2 秒。

## 让本机 AI 查询（MCP）

Claude Code、Codex 等可以直接查 Recall 里的历史、字幕、摘要和笔记，默认关闭，打开后默认只读。目前只支持 macOS，需要 Node.js，且 Chrome 要开着。

1. 登记连接程序：`npm run mcp:install`。它写两个文件：Chrome 的原生消息清单和 `~/.local/share/recall-mcp/host`。扩展 ID 由 `dist` 的路径算出，和设置页显示的不一致时用 `npm run mcp:install -- <ID>`。
2. 在设置里打开「允许本机 AI 访问」，同意权限提示，直到显示「已就绪」。
3. 按安装命令打印的提示，把 Recall 加进 AI 工具。

| 工具 | 用途 |
| --- | --- |
| `search_videos` | 搜知识库的标题、标签、笔记、摘要、简介和字幕，返回命中片段 |
| `get_video` | 读一个视频的笔记、摘要和分页字幕，带时间链接 |
| `search_history` | 按关键词、类型、日期、互动查完整观看历史，可列出每次观看 |
| `list_pending` | 列出缺字幕、缺摘要或处理出错的视频 |
| `collect` | 把看过的 B站 视频收进知识库并抓字幕 |
| `save_summary` | 保存 AI 写的摘要，标明来源并绑定字幕版本；已有摘要时要明确要求才覆盖 |
| `add_note` | 在笔记末尾追加，带日期和「AI 记录」标记 |
| `write_notion` | 按现有流程写入 Notion |

后四个会修改数据，要另外打开「允许 AI 修改」。没有删除和改设置的工具。

项目目录移动后要重新登记。撤销用 `npm run mcp:uninstall`。设计说明见 [docs/mcp-plan.md](docs/mcp-plan.md)。

## 工作原理

```text
B站视频页 / YouTube watch·shorts 页
 ├─ inject.js / yt-inject.js  (MAIN world, document_start)
 │    挂钩 fetch / XHR，捕获播放器自己的 /x/player/wbi/v2 响应、
 │    /x/web-interface/(wbi/)view 元数据，以及点赞/投币/收藏/分享请求
 │    并读取 __INITIAL_STATE__（B站 把标题/UP主 服务端渲染进页面）
 │    YouTube：yt-inject.js 捕获内联 ytInitialPlayerResponse / ytInitialData 与
 │    /youtubei/v1/player·next 响应（轨道列表、原生语言默认轨、转录稿续传令牌、
 │    客户端上下文、likeStatusEntity 赞/踩状态），以及 like/like·dislike·removelike 点击请求；
 │    观看历史同步抓取 feed/history 页面内联数据（SW 侧，browse 续页），
 │    桥就绪后可请求重放缓冲的最后一条观察（document_start vs document_idle 竞态）
 │    → window.postMessage
 ├─ content.js (ISOLATED world)
 │    校验并转发给 service worker；上报播放进度
 └─ background.js (service worker)
      ├─ 本地记录（chrome.storage，带索引）
      ├─ 同步队列（chrome.alarms 定时重试，单个失败不阻塞队列）
      ├─ 字幕解析：选轨 → 一致读取 → 时长裁剪
      │    B站：WBI 播放器接口 + protobuf 兜底
      │    YouTube：timedtext json3（POT 强制空响应时回退页面捕获的 get_transcript 令牌）
      ├─ AI 摘要（可选）
      ├─ Notion 分批写入（幂等：已同步的不重复建页）
      └─ Webhook（可选）
```

核心模块：

| 文件 | 职责 |
| --- | --- |
| `src/lib/wbi.ts` | WBI 签名（含 MD5 实现，Web Crypto 没有 MD5） |
| `src/lib/bili.ts` | 视频信息、WBI 播放器接口、protobuf 兜底、一致读取、B站 列表（历史 / 点赞 / 收藏） |
| `src/lib/youtube.ts` | YouTube 字幕与历史：InnerTube player 兜底、timedtext json3 解析、`get_transcript` 回退（POT 强制时）、一致读取、feed/history 观看历史解析（ytInitialData + browse 续页） |
| `src/lib/subtitle.ts` | 选轨、正文校验、SHA-256 摘要、时长裁剪、SRT、段落合并（补标点、去时间轴） |
| `src/lib/protobuf.ts` | `/x/v2/subtitle/web/view` 二进制解析 |
| `src/lib/notion.ts` | Blocks 构建、分批、列匹配（`matchColumns`）、自动补列（`ensureColumns`）、列自检（`reviewSchema`）、封面上传、在库查询（`checkLibrary`） |
| `src/lib/outline.ts` | 分段提纲的时间段：优先用模型写的时间标记，缺失时按字幕定位 |
| `src/lib/media.ts` | 封面地址规范化（`http` / `//` → `https`，只接受 B站 / YouTube 图片 CDN） |
| `src/lib/ai.ts` | OpenAI 兼容摘要、按 baseUrl 识别提供商（`providerLabel`，即面板上那枚徽标） |
| `src/lib/store.ts` | 存储抽象 + 仓库（记录 / 队列 / 搜索） |
| `src/lib/ai-connection.ts` | 模型连接：服务商预设、地址与 Key 校验、读取公开模型列表 |
| `src/lib/model-vendors.ts` | 按研发公司给模型分组；标志在 `public/providers/`（LobeHub Icons，MIT） |
| `src/options/ai-connection.tsx` | 模型连接：当前连接卡片与设置表单，移植自 Subtext |
| `src/lib/http.ts` | 统一 fetch 包装与请求超时（B站 / 字幕 CDN / AI / Notion / Webhook 各有上限） |
| `src/lib/bridge.ts` | 页面桥接的输入校验（BV 号 / 11 位 videoId、正整数 aid/cid、文本与轨道数截断、动作端点白名单、转录令牌） |
| `src/lib/stats.ts` | 归档统计 + 按版本号缓存（面板 1.5 秒轮询不重读整份归档） |
| `src/lib/notes.ts` | 笔记编辑器原文 ↔ 落库数组的转换（空格与空行不被吞掉） |
| `src/lib/archive.ts` | 本地归档来源与安全合并；不再主动推断远端删除 |
| `src/lib/history.ts` / `history-sync.ts` | 观看时间、互动筛选、知识库归属与持久化分页任务 |
| `src/lib/events.ts` | B站 操作请求识别、操作状态合并、观看统计 |
| `src/lib/relation.ts` | 用 B站 API 读取点赞 / 投币 / 收藏（不是猜浏览器行为） |
| `src/lib/icons.tsx` | 点赞 / 投币 / 收藏 / 分享 = **B站 视频页工具栏的原始 SVG 路径**（状态沿用 B站 的 `.on` 类模型）；设置 / 刷新 / 写记录 / 详情 / 兜底 = **Bootstrap Icons v1.11.3**（MIT）；Notion 行 = **Simple Icons 的 notion logo**；SRT 用扩展名徽标。全部为复制来的官方路径，不自己画 |
| `src/lib/brand-icons.ts` | AI 提供商的官方 mark（**LobeHub Icons**，MIT，24×24，用 `currentColor` 上色）：DeepSeek / OpenAI / Moonshot / 智谱 / 通义千问 / SiliconFlow / Groq / Anthropic / OpenRouter |
| `src/lib/watch.ts` | 观看进度与「看完」判定（≥90% 才算看完） |
| `src/lib/flow.ts` | 把流水线状态压成弹窗里的一句话与各步标记 |
| `src/lib/pipeline.ts` | 三步流程的规划与新鲜度判定（字幕 → 摘要 → Notion） |
| `src/lib/history-db.ts` | 完整观看历史库（IndexedDB）：最近状态、逐次观看、删除标记 |
| `src/lib/history-backup.ts` | 历史备份的解析、导入与导出 |
| `src/lib/local-history.ts` | 本机播放写入历史库、并入升级前的记录 |
| `src/lib/history-alert.ts` | 判断历史更新是否中断到需要提醒 |
| `src/lib/history-entries.ts` | 历史页数据：合并历史库与记录、筛选、分组 |
| `src/lib/export.ts` | Markdown / JSONL / Agent 简报导出 |
| `src/viewer/Viewer.tsx` | 阅读页：全文幕（可搜索）+ AI 摘要 + 笔记 + 下载 |

## 界面

**弹窗（396×≤600，不滚动）**：

```text
Recall                                   历史 知识库 设置
┌───────────────────────────────────────────────┐
│ Pi 大道至简：超越 Codex 和 Claude Code…        │
│ AI 产品观察 · 科技 · 30:32        👍  🪙2  ⭐  ↗  │  ← 只显示做过的操作
└───────────────────────────────────────────────┘
┌───────────────────────────────────────────────┐
│ 已整理好              ✓ 字幕  ✓ 摘要  ✓ Notion │
│ 演讲者认为 Agent 的能力上限由上下文管理决定…    │
│ [        阅读全文        ] [ 复制给 AI ]       │
│ ▸ 更多                                         │
└───────────────────────────────────────────────┘
┌───────────────────────────────────────────────┐
│ 我的笔记                                已保存 │
│ [印象深刻 2] [待思考 2] [随笔 1]               │
└───────────────────────────────────────────────┘
```

弹窗在 600px 内放得下，展开「更多」也不需要滚动。

### 处理流程只说一句话

字幕 → 摘要 → Notion 仍按顺序执行、失败停在该步，但界面只回答「现在怎样、下一步点哪里」（`src/lib/flow.ts`）：

- 没启用的步骤不出现；「完成」与后台用同一套新鲜度判断，字幕正文变化后摘要与 Notion 会重新变成未完成。
- 主按钮只有一个，随状态变化：整理视频 → 整理中… → 阅读全文，失败时是「重试」。只执行未完成的步骤，不会重复建 Notion 页面。
- 失败时直接写出是哪一步和原因；重抓字幕失败但旧字幕还在时，仍算完成。
- 弹窗每 1.5 秒刷新一次，进度会实时变化。

### 读书一样的阅读页

弹窗只放摘要；要看全文点「阅读全文」，会打开扩展内的阅读页（`viewer.html`）：

- **字幕**：时间轴 + 正文，支持**在字幕中搜索**（长字幕只渲染前 300 段，可继续加载），并显示轨道 / 独立一致读取次数 / SHA-256 / 抓取时间。
- **AI 摘要**：完整摘要 + 分段提纲（每条带 `[00:12–02:30]` 时间段，说明这部分内容出现在哪一段）+ 关键点，字幕更新导致摘要过期时会明确标注。
- **我的笔记**：印象深刻 / 待思考 / 随记。
- **下载**：SRT（带真实时间轴）、纯文本 TXT、含 frontmatter 的 Markdown（字幕按段落合并、不留时间轴）、给 agent 用的 JSON；AI 摘要可单独下载 Markdown。
- 没有字幕时，阅读页里可以直接点「抓取字幕」。

### 操作状态来自 B站，不是猜的

弹窗上的四个图标（点赞 / 投币 / 收藏 / 分享）复刻 B站 的样式，**只显示做过的操作**：没做过的不占位置，免得灰图标被当成按钮。

关键是状态的来源：

- 打开弹窗时，扩展会用你的登录态调用 B站 自己的 `/x/web-interface/archive/relation`，**一次请求**读回点赞 / 投币 / 收藏状态并缓存到记录里。
- 所以**多端天然一致**：手机上点的赞，回到电脑弹窗里就是亮的 —— 不需要监听浏览器操作、也不需要自己写同步逻辑。
- B站 没有「分享状态」接口（分享不落库），所以分享图标只能标本地观察到的操作，弹窗会在这种情况下说明。
- 页面里的操作请求只作为**触发信号**：先本地回显一下，随后以 B站 API 的返回为准（API 说没赞就是没赞）。
- 读不到时（未登录 / 风控 / 接口变更）不会瞎猜：图标退回本地记录，并在卡片下方提示（悬停可看原因）。接口形状若有变化，会自动退到 B站 文档里的三个单项接口（`has/like`、`coins`、`fav/video/favoured`）并标注警告。
- 设置 → 更多 → 诊断提供 **测试 B站状态读取**，显示命中接口与实际读数。

### 顺手记

「我的笔记」是一个小框 + 三个分类（印象深刻 / 待思考 / 随笔），不需要跳转页面；输入一行一条。
没写东西时整个框是**虚线**的（提示就写在框内最上面，图标在文字前面），一旦有内容就变成**实线**框；

**工作区（1.1.0）** — 浅色紧凑窄侧栏：历史记录 / 知识库 / 设置，默认历史。取消全局统计和旧配置标签页。

- 历史按真实观看日期分组，封面叠加总时长，标题最多两行，UP主、观看进度为次级信息；继续播放使用最近准确位置，不使用累计观看时长。
- 每次渲染最多新增 40 条，滚到底附近自动续上；后台更新不清空列表、不跳回顶部。搜索和筛选吸顶，按 `/` 直达搜索框，切换页面后条件保留。
- 常用操作（收录、重试）直接放在行上，其余收在 `⋯`；菜单点外面、按 Esc 或选中后收起。
- 当前页面写在地址里（`#history` / `#library` / `#settings`），刷新、前进后退都能用；弹窗顶部可直达三个页面，已打开时切过去而不是新开标签。
- 设置关闭功能保留配置，复杂项渐进展开；先收到后台保存成功回执才显示成功。
- 适配窄窗口与键盘焦点，删除类操作用页内确认框，默认焦点在「取消」。`npm run ui-audit` 还会执行工作区与阅读页交互检查。

### 设计规则

- **纯色，不用渐变**：全部背景为实色；层次靠 1px 边框与三级表面色（surface / surface-2 / surface-3）。
- 强调色取自 B站 官方配色：粉 `#fb7299`（点赞 / 投币 / 主按钮）、金 `#f0a020`（收藏）、蓝 `#00aeec`（分享），只用于激活态与主操作。
- 状态用语义色：成功绿 / 待处理琥珀 / 失败红 / 中性灰。
- 历史 / 知识库 / 设置工作区固定浅色，蓝色强调；弹窗与阅读页仍跟随系统主题。UI 审计检查正文对比度 ≥ 4.5:1。
- 字体使用系统 UI 栈（含 PingFang SC / 微软雅黑），不加载 webfont，弹窗即时渲染。

界面不会靠感觉验收：`npm run ui-audit` 会用真实 Chromium 渲染每个页面与标签页，检查**渐变、对比度、横向溢出、元素重叠、样式表是否加载**。

## 数据模型与检索

每条记录是一个 `VideoRecord`（`src/lib/types.ts`）：视频身份与元信息、B站 操作状态（含 `relation` 说明读数来自 API 还是本地）、观看统计、字幕（含 `digest` / `observations`）、AI 分析、你的笔记、三步流程状态与 Notion 回执，以及本地归档信息。

**观看时间与导入时间分开**：历史页使用 `historyTime()`（`src/lib/history.ts`），只取 `history.watchedAt` 或有实际播放证据的本机观看时间。`updatedAt`、`archive.seenAt` 不用于历史分组。缺失观看时间归入“无观看时间”。`library.saved` 隔离导入与收录；协议详见 [工作区架构](docs/history-workspace.md)。

导出给 agent 时：

- `index.md`：按时间倒序的索引，带 👍🪙⭐🔗 操作标记；
- `knowledge.jsonl`：一行一条记录，含字幕全文，可直接做 embedding / RAG；
- `videos/*.md`：带 YAML frontmatter 的完整 Markdown（`bvid`/`cid`/`subtitle_sha256`/`actions`/`notion_url`/`tags`…）；
- 弹窗/设置页的「复制给 AI Agent」：一段精简上下文。

未来的人或 agent 可以用 `bvid`、`actions`、`tags`、`subtitle_sha256` 精确检索，也能全文搜索标题 / UP主 / 字幕 / 摘要 / 笔记。

## 开发与验证

```sh
npm run dev         # 开发循环：改 src/ 自动重建 + 热重载（见下）
npm run typecheck   # tsc --noEmit
npm run test        # Vitest：366 项（字幕一致性、WBI 向量、桥接校验、超时、本地归档、Notion 分批、导出…）
npm run build       # esbuild → dist/
npm run e2e         # 真实 Chromium 加载扩展跑完整场景（需已 build）
npm run mcp:e2e     # MCP 完整链路：临时浏览器配置里跑真实扩展、桥接进程与 MCP 服务（需已 build）
npm run ui-audit    # 面板 / 设置页 / 阅读页的渲染 + 对比度 + 布局断言
npm run verify      # typecheck + test + build
node scripts/live-probe.mjs  # 对真实 B站 API 的非登录探针
```

### 热重载（改完不用手动点重新加载）

```sh
npm run dev              # 打开一个专用 Chromium（.tmp/dev-profile），watch src/ + public/
npm run dev -- --once    # 重建一次，并让正在运行的 dev 会话热重载（不动手点任何按钮）
npm run dev -- --smoke   # 无头自检：构建 → 重载 → 证明扩展真的换成了新代码
```

保存文件后：esbuild 重建 → 浏览器带着同一个 profile 重启 → 之前开着的 B站 标签页自动重新打开 →
扩展重新读取 dist/，日志会打印服务中的 `popup.js` 哈希并与磁盘比对（`✓` 才算成功）。

- **为什么是重启浏览器而不是 `chrome.runtime.reload()`**：通过 `--load-extension` 加载的扩展没有登记进 profile，reload 会把它卸载且不再恢复（实测：service worker 列表变空、扩展 URL 开始返回 `ERR_BLOCKED_BY_CLIENT`）。重启浏览器是唯一能可靠重读 dist/ 的方式；专用 profile 会保留 cookie、B站 登录态和 `chrome.storage.local`，所以每次保存只花几秒。
- `DEV_HEADLESS=1 npm run dev` 不开窗口（脚本 / CI 用）；`DEV_PROFILE=/path/to/profile` 换 profile（同时开两个 dev 会话时必需，profile 被占用会直接报错）。
- 扩展 id 由解包路径推出来，跨重启稳定，所以 `--once` 可以在另一个进程里触发重载。

### E2E 覆盖

| 场景 | 期望 |
| --- | --- |
| YouTube（watch 页夹具） | 页面 hook 捕获身份与元数据 → timedtext POT 空响应 → 页面捕获的转录稿令牌回退 → 两次一致读取落库（`yt:<videoId>`） |
| CDN 稳定 | 两次独立读取一致 → 记录落库，`observations: 2`，正文精确匹配 |
| CDN 每次返回不同正文（B站 的 bug） | 拒绝采信、`needs_review`、重试超过单次读取、Notion 不写入 |

字幕问题的完整调查、其他开发者的解法与实测证据见 [`docs/subtitle-instability.md`](docs/subtitle-instability.md)。

## 权限与隐私

- `storage` / `unlimitedStorage`：本地存记录与字幕。
- `alarms`：同步队列重试。
- 登录态：**不申请 `cookies` 权限**。扩展只读 B站 自己的 `/x/web-interface/nav` 返回的 `isLogin` 字段来判断“有没有登录”；带凭据的请求（`credentials: 'include'`）由 `*.bilibili.com` 主机权限覆盖，扩展不读取、不导出、不上传任何 Cookie 值。
- `tabs` / `notifications`：识别当前视频、同步完成通知。
- 主机权限：`*.bilibili.com`、`*.hdslb.com`、`api.notion.com`、`www.youtube.com`（YouTube 字幕捕获）；调用自建 AI / Webhook 时按需请求该域名权限。
- 所有凭据只存在本机 `chrome.storage.local`，不经过任何第三方服务，只发给你自己配置的端点。
- 完整的数据清单、外发范围与删除方式见 [`docs/privacy.md`](docs/privacy.md)（可直接作为商店的隐私政策 URL 使用）。
- 可选主机权限只声明了 https 通配与 `http://localhost`、`http://127.0.0.1`（本地模型），并且只在你点「保存并测试 / 授权并测试 Webhook」时按需申请你填的那个域名——没声明过的 origin 申请会静默失败（连弹窗都没有）。

## 数据来源：标题与 UP主

标题/UP主 有四个来源，按可靠性依次兜底，所以不会再出现「显示 BV 号、UP主未知」：

1. `window.__INITIAL_STATE__.videoData`（B站 服务端渲染，最可靠，含标题、UP主、封面、分区、时长、简介）；
2. 页面自己发出的 `/x/web-interface/wbi/view`（或 `/x/web-interface/view`、`/x/web-interface/view/detail`）响应；
3. 后台用 **WBI 签名** 请求 `/x/web-interface/wbi/view`（未签名容易被风控返回错误页，这正是旧版「未知UP主」的原因）；
4. 页面 DOM（`h1.video-title` / `.up-name`）兜底。

抓取失败时错误会显示在弹窗视频卡下方，而不是静默显示 BV 号。

## 观看状态

只有播放进度**达到视频时长的 90%** 才标记为「已看完」，否则显示实际百分比。进度按视频分别累计：B站 是单页应用，切视频不会重载脚本，因此换视频时进度会归零（早期版本会把这支视频的进度带到下一支，导致误判已看完）。

## 已知限制

- 少数视频的字幕被 YouTube 风控（扩展直接发起的 timedtext / get_transcript 请求被拒），扩展会转而捕获**页面自己加载的字幕**：你打开「显示转录稿」面板或开启 CC 字幕时，页面发出的字幕请求会被被动捕获（单次即可采信——它就是你在屏幕上看到的文字，标注为「转录稿（页面捕获）」）。开着 CC 观看的视频全程零操作。若页面上连面板本身都无法打开，说明当前网络环境被 YouTube 风控（换网络或登录后可恢复）。
- YouTube 观看历史来自 `youtube.com/feed/history` 页面自身的数据（浏览器里登录了 YouTube 即可同步，无需任何 API 密钥）；YouTube 只给「N 天前看过」的相对时间，本地保存的是近似观看时间，进度统一显示「观看进度未知」。历史同步不触发收录，收录入口是打开视频页后的面板操作与写笔记。
- YouTube 的账号级互动只有 喜欢 / 不喜欢（无投币 / 收藏概念），读自页面自身的 likeStatusEntity 与点赞按钮请求；YouTube 侧没有任何对外状态读取 API，所以没有 B站 那样的服务器复核。
- YouTube 字幕 `auto` 优先原生语言默认轨；转录稿回退取的是页面转录面板的默认轨道（同为原生语言）。要强制指定语言请在设置里填语言代码（如 `zh-Hans` / `en`）。
- 一致读取只能证明“多次观察一致”，不能证明字幕语义上一定属于该视频；AI 字幕本身也有错字与断句问题。
- 无字幕的视频只能拿到标题/简介（可让 AI 基于此谨慎概述）。
- 未登录时 B站 不返回字幕；扩展会明确提示“需要登录”，而不是“没有字幕”。
- Notion 单页内容很长时请求较多（每批最多 90 个 block / 280KB），会自动分批。
- 番剧 / 课程页面的播放器响应若没有 BV 号，就不会建立本地记录：这种记录既匹配不上 B站 列表，也没法写进 Notion（视频ID 为空），宁可不要也不落垃圾数据。
