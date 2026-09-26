# 错误报告：YouTube 字幕回退 get_transcript 返回 HTTP 400（页内代发修复后仍未解决）

> **写给接手本问题的 AI/开发者**：本报告自包含。读完这一份即可了解全部背景、已做过的实验、
> 代码位置与下一步建议，不需要翻找历史对话。项目根目录 `README.md` 是项目主文档；
> 本文件位于 `extension/docs/`，按仓库惯例用中文书写。


## 修复进展（2026-09-26）

已实现 Plan B：MAIN-world 的 fetch / XHR hook 捕获 `/youtubei/v1/get_transcript` 成功响应，ISOLATED 桥校验后在页面内保留最近四次；后台在字幕重试时从当前打开的目标视频标签页读取。不保存请求头、Cookie 或完整客户端上下文，也不把一份正文读两遍冒充共识。

- 每次网络响应分配独立 ID，桥 replay 保留原 ID；至少两次不同 ID 的正文摘要一致才落库。
- 单份正文上限 2 Mi 字符，超限整份拒绝；导航开始清空缓存，迟到响应丢弃。页面关闭或刷新清空该页面缓存；SW 休眠后仍可从页面读取。
- 页内 / 后台失败分别显示状态；保留原有 timedtext 与请求回退。捕获不足不会阻断正常网络路径。
- 使用：重载扩展并刷新视频页 → 简介「内容转文字／显示转录稿」→ 切换语言再切回 → 字幕重试。若切换只使用页面缓存，保持原页，另开同一视频并打开面板，取得第二份独立响应后重试。
- 当前真实浏览器已确认 `7fGB-hjc2Gc` 的原生面板可显示字幕。扩展真实落库验证结果在本节后续补记。
- Chromium 协议夹具已验证：页内与 SW 都 400 时先失败；一次 fetch 捕获加桥 replay 仍拒绝保存；追加独立 XHR JSON 响应后成功落库。另有失败响应、跨视频、导航迟到、正文不一致和大小边界回归。

下文保留原始调查，包含当时尚未验证的假设；不应再把「同源代发等同于页面请求」当作结论。

---

## 0. TL;DR

- **症状**：在真实浏览器里对 YouTube 视频抓字幕，`timedtext` 与 `get_transcript` 两条路径都失败，
  字幕步进报错：`YouTube 拒绝了转录稿请求（HTTP 400）：请确认能在该视频页面上打开「显示转录稿」面板，然后重试…`。
  修复迭代过一轮（页内代发 + 面板同款头）后**仍然 400**。
- **矛盾点**：同一套请求在 e2e 协议夹具里全部通过；headless 实验环境里连**页面自己**发出的
  get_transcript 请求都是 400；用户的真实浏览器里面板通常可用而扩展的请求被拒。
- **当前最高优先级的三个待验证假设**：
  1. **H0（最廉价）**：扩展重载后未刷新 YouTube 标签页 → 内容脚本没注入 → 页内代发通道根本没被用上，
     实际只走了 SW 直连（必然 400）。当前报错无法区分这两条路径。
  2. **H1**：visitorData 编码不匹配 —— `ytcfg.VISITOR_DATA` 是百分号编码的（`%3D%3D` 结尾），
     面板请求**头**里带编码值，**body** 里可能是解码值；我们把同一个编码值同时塞进了 header 和 body。
  3. **H2**：get_transcript 对请求发起方有环境门禁（`Sec-Fetch-Site`、IP 信誉、BotGuard 维度），
     内容脚本 fetch 仍不足以伪装成面板请求；需要换 Plan B（见 §8，捕获面板响应而不是重放请求）。
- **最干净的解法（Plan B，建议直接做）**：把 `/youtubei/v1/get_transcript` 的**响应**纳入 MAIN-world hook
  的捕获范围（与 player 响应同机制）。用户手动点开「显示转录稿」面板时，页面自己会发请求并拿到 200，
  hook 直接抓响应正文 → 完全绕开「回放被拒」问题。

---

## 1. 现象与环境

| 项 | 值 |
| --- | --- |
| 扩展 | Recall（原名 BiliRecall），Manifest V3，工作树版本 1.2.0（未发布，未提交） |
| 出错视频 | `https://www.youtube.com/watch?v=7fGB-hjc2Gc`；另有一支 Veritasium「The Insane Real Engineering of the Nazi Enigma Machine」（videoId 待取证时补记） |
| 用户环境 | macOS，arm64，品牌 Chrome（用户日常浏览器，YouTube 已登录，能正常看视频） |
| 现象 | 弹窗字幕步进「抓取失败」，错误文案见 §0；AI 摘要/Notion 因字幕失败未执行（流水线语义正确） |
| 交互状态 | 同页面的喜欢/不喜欢捕获正常（说明 hook 与桥本身在工作） |

## 2. 复现方式

1. 加载 `extension/dist`（`npm run build` 产物）到 Chrome。
2. 打开任意带字幕的 YouTube 视频页，等几秒（hook 捕获 player/next 响应）。
3. 点扩展图标 → 处理流程 → 对「1. 字幕」点重试（或「执行」）。
4. 字幕步进报 §0 的 400 错误。

## 3. 架构与代码地图（行号基于当前工作树）

YouTube 字幕的完整链路，以及与本问题相关的位置：

```
YouTube watch/shorts 页
 ├─ yt-inject.js (MAIN world, document_start)   src/content/yt-inject.ts
 │    捕获内联 ytInitialPlayerResponse / ytInitialData 与 /youtubei/v1/player·next 响应
 │    → 轨道列表、原生语言默认轨、转录稿续传令牌(getTranscriptEndpoint.params)、
 │      visitorData(ytcfg.VISITOR_DATA, L166-196 inspectNext)、likeStatus
 ├─ content.js (ISOLATED world)                  src/content/index.ts
 │    校验并转发观察；L92-121 pageFetchTranscript：页内同源 fetch 的代发应答器
 └─ background.js (service worker)               src/background/index.ts
      L280 tabForYouTubeVideo / L294 pageFetchFor：找打开该视频的标签页 → tabs.sendMessage 代发
      L333 runSubtitleStep 组装 ResolveOptions（pageTracks/defaultTrackId/transcript/pageFetch）

字幕客户端                                        src/lib/youtube.ts
  L391 transcriptHeaders：面板同款头（x-goog-visitor-id 等）
  L403 fetchTranscript：SW 直连（credentials: 'include'）
  L436 fetchTranscriptBestEffort：页内代发优先，失败落 SW 直连
  L537 resolveViaTranscript：一致读取（≥2 次摘要一致才落库）；双路径 400 → 用户可读错误

输入校验                                          src/lib/bridge.ts
  L184 sanitizeTranscript（visitorData 上限 2048）

消息契约                                          src/lib/messages.ts
  TabRequest{type:'page-fetch-transcript'} / TabResponse / PageTranscriptPayload
```

请求构造细节（`fetchTranscript` + `transcriptHeaders`）：
- URL：`https://www.youtube.com/youtubei/v1/get_transcript?prettyPrint=false`
- method POST，`credentials: 'include'`（SW）或默认同源带 cookie（页内）
- headers：`Content-Type`、`Origin`、`Referer`、`x-youtube-client-name: 1`、
  `x-youtube-client-version`（页面捕获）、`x-goog-visitor-id`（= ytcfg 的 VISITOR_DATA）、
  `x-youtube-bootstrap-logged-in: false`
- body：`{ context: { client: { clientName:'WEB', clientVersion, hl, gl, visitorData } }, params }`
  —— client 里**只有这 5 个字段**，params 取自 ytInitialData 的 `getTranscriptEndpoint.params`

## 4. 当前回退链

```
timedtext（播放器签名地址 + fmt=json3，SW 抓）
   ├─ 200 且有段 → 一致读取 ×2 → 落库（多数视频走这条）
   └─ 空响应体 / 403 → 判定 POT 强制，转 get_transcript
get_transcript：
   1) 页内代发：tabs.sendMessage → 内容脚本同源 fetch（同 cookie、同 TLS 栈）
   2) 页内失败（含异常）→ SW 直连（带面板头）
   两路径都 400 → 报「请确认能在页面上打开转录稿面板…」
```

## 5. 调查时间线与已验证事实

按时间顺序，每一条都实际做过：

1. **v1（SW 直连 + 短 visitorData）**：`next` 响应 `responseContext.visitorData` 是 ~40 字符短值。
   带 cookie 回放 get_transcript → **400**（用户环境）。
2. **抓面板请求对比**（headless + Playwright，真机 YouTube）：
   - 面板 body 的 `context.client` 有**几十个字段**（remoteHost、configInfo.appInstallData、
     coldHashData/hotHashData、rolloutToken、deviceExperimentId、timeZone、mainAppWebInfo…），
     顶层还有 `languageCode`、`externalVideoId`，`context` 里还有 `user`/`request`/`clickTracking`/`adSignalsInfo`。
   - 面板请求头带 `x-goog-visitor-id`（**~520 字符长版**，百分号编码，`%3D%3D` 结尾）。
   - 面板 body 里的 `client.visitorData` 是长版；**注意：header 与 body 里的值编码形态是否一致未经核实**
     （捕获样本在头部以 `%3D%3D` 结尾，body 截断处未见编码字符——这是 H1 的来源）。
3. **Node 回放矩阵**（无 cookie）：完整面板 body + 完整面板头 → **400**；最小 body + 长/短 visitorData、
   去 header、加 languageCode/externalVideoId → 全部 **400**。结论：差异在浏览器会话层，Node 无法模拟。
4. **headless 真机实验（关键事实）**：在同一 headless 浏览器里加载真实视频页，用 DevTools 协议捕获
   「文字起こしを表示」按钮触发的**面板自身请求** → **面板自己也是 400** "Precondition check failed"。
   即：headless/IP 信誉差的环境里，get_transcript 存在**对发起环境的门禁**，任何构造都过不去。
5. **修复 v2（当前代码）**：页内代发通道 + 面板头 + 长版 VISITOR_DATA（capture 侧改读 `ytcfg`）+ hl/gl 透传。
   e2e 用「SW 直连 400、带头放行」的夹具验证整条回退链通过；**但用户真实浏览器仍然 400**。
6. **真实环境未做的取证**：用户浏览器里「面板是否可用」「扩展实际走了哪条路径」「请求与面板的差异」
   都没有数据。当前 400 报错**无法区分**「页内代发 400」和「页内代发没被用上（回落 SW 后 400）」。

## 6. e2e 为什么通过、真实环境为什么失败

- e2e（`scripts/e2e.mjs` 的 `scenarioYouTube`）用 Playwright 协议拦截模拟：timedtext 返回空体（模拟 POT 强制），
  get_transcript 只在带 `x-goog-visitor-id` 头时返回成功转录稿。扩展走通了「SW 400 → 页内代发 → 两次一致 → 落库」，
  证明**管道（消息、回退、解析、落库）没有问题**。
- 真实环境失败的可能落点因此在管道之外：页面门禁（H2）、请求内容与面板仍有实质差异（H1/H3/H4）、
  或页内通道在真实页面没被使用（H0/H5）。见下节。

## 7. 假设清单（按「先查」排序）

### H0 页内通道未被使用（最廉价，先排除）
- 扩展重载后**未刷新** YouTube 标签页 → 内容脚本不在页面上 → `pageFetchFor` 找不到标签页（内部
  `snapshots`/`videos` 映射为空）→ 静默回落 SW 直连 → 400。
- **验证**：刷新视频页后重试；或临时在 `pageFetchFor` 返回 undefined 时把「走了 SW 直连」写进步进错误文案。
- **顺带改进**：当前两条路径失败后的报错完全相同，建议在错误里带上路径信息
  （如 `页内:HTTP 400 / SW:HTTP 400`），否则永远无法远程诊断。

### H1 visitorData 编码不匹配（具体、可修）
- `ytcfg.VISITOR_DATA` 是百分号编码（`...Wg%3D%3D`）。面板请求头是编码形态；
  面板 **body** 里的 `client.visitorData` 疑似**解码**形态（捕获样本未截到结尾，未核实）。
- 我们把同一个编码值同时放进了 header 和 body。若 YouTube 对 body 里的编码值做严格校验，
  正是 "Precondition check failed" 的典型来源。
- **验证/修复**：取证时对比面板 body 的 visitorData 结尾是否是 `=` 而非 `%3D`；
  若是，body 里传 `decodeURIComponent(VISITOR_DATA)`、header 保持编码值。

### H2 发起方环境门禁，页内 fetch 也不够
- headless 里面板自身都 400 说明门禁存在；但用户浏览器里面板可用而扩展仍 400，
  则门禁的区分维度比「同源」更细（点击链 clickTracking？BotGuard 生成的请求级 token？
  `Sec-Fetch-Mode`/`Sec-Fetch-Dest`？）。
- **验证（决定性）**：让用户在出错的视频页手动点开「显示转录稿」面板：
  - 面板能出字幕 → 门禁区分的是「请求怎么构造的」，继续 H1/H3/H4；
  - 面板也报错/空白 → 当前网络/账号被 YouTube 风控，扩展侧无解，转 Plan B（用户开面板时捕获响应）依然可行，
    但换网络/登录是前提。

### H3 params 令牌与入口绑定
- 我们取的是 `ytInitialData`/`next` 里 **engagement-panel-searchable-transcript** 面板的
  `getTranscriptEndpoint.params`；真实用户点的是**简介区的「显示转录稿」按钮**，它可能带**另一个 continuation**
  （含不同 clickTracking / 序号）。服务器可能校验 params 与请求上下文的配套。
- **验证**：同一页面分别从两个入口点开面板，比较 Network 里两次 get_transcript 的 `params` 是否相同；
  若不同，改为捕获按钮自己的 continuation（在 hook 里一并抓取 `ytInitialData` 简介区节点），或直接走 Plan B。

### H4 最小 client 上下文不足以过校验
- 面板带完整 `INNERTUBE_CONTEXT`（几十字段 + configInfo + hashData）。我们只构造了 5 字段。
- **验证**：页内代发时直接使用 `ytcfg.get('INNERTUBE_CONTEXT')` 原样对象（注意不能塞进
  `sanitizeTranscript` 的截断通道——需按「页内现取现用、不经桥传输」处理），对比行为是否变化。

### H5 时序：params/visitorData 陈旧
- SPA 长时间停留后 visitorData/params 可能轮换；hook 缓存的是首次捕获值。
- **验证**：刷新页面立刻抓字幕 vs 停留 10 分钟后抓，对比成功率。

### H6（较低优先级）get_transcript 也被纳入 POT 强制
- yt-dlp 2025 起给字幕 timedtext 配 POT（issue #13075 / PR #13234）；不排除 get_transcript 对
  未登录/低信誉会话同样要求 POT（"Precondition check failed" 是 InnerTube 通用的前置校验失败码）。
- 若 H2 的「面板可用」验证为真则此假设排除；为假则只剩 Plan C。

## 8. 备选方案（若继续修补请求构造的收益太低）

### Plan B（推荐）：不要「重放请求」，改为「捕获页面自己的响应」
- MAIN-world hook 已经在页面上挂钩了 `fetch`/XHR（见 `yt-inject.ts`）。把 `/youtubei/v1/get_transcript`
  加入观测路径：**用户手动点开转录稿面板**时，页面自己发请求、自己拿 200，hook 把响应文本直接 post 给后台，
  后台用现成的 `collectTranscriptSegments` 解析 → 一致读取 → 落库。
- 优点：彻底绕开门禁与请求构造的全部假设；面板能用，抓字幕就能用。
- 代价：需要用户点一下面板（可接受——在错误文案/文档里写清楚「在视频页打开『显示转录稿』面板即可抓取」；
  甚至可以在面板按钮上做引导）。响应捕获后仍要过一致读取：可引导用户开关一次面板（语言菜单切换即可产生第二次读取），
  或对「面板来源」的正文放宽为单次读取 + 明确的来源标记（需权衡）。
- 实现落点：`yt-inject.ts`（新增 PATH + 响应缓冲/`page-transcript-body` 消息）、`bridge.ts`（大文本截断，
  建议 2MB 级）、`background`（收到后走与 pageFetch 相同的解析落库路径）。

### Plan C：页内铸造 POT（BotGuard）
- 走 timedtext + POT 路线：bgutils-js 在页内跑 BotGuard 换 PO Token。重、脆、且更新频繁，仅在前两条全灭时考虑。

## 9. 给接手者的行动清单

1. **先复现并取证（用户浏览器）**：
   - 出错视频页手动点「显示转录稿」→ 记录面板是否可用（H2 分叉）。
   - DevTools → Network → 过滤 `get_transcript`：手动点面板，右键 Copy as cURL（保留全套头与 body），存档。
   - `chrome://extensions` → Recall → 「服务工作进程」打开 SW DevTools → Network，重抓一次字幕，
     导出扩展实际发出的 get_transcript 请求；与面板请求逐项 diff（重点：`params` 值、
     `x-goog-visitor-id`、body 里 `client.visitorData` 的**编码形态与结尾**、header 集合）。
   - 内容脚本 console（视频页 DevTools）确认 `page-fetch-transcript` 消息有来有回（H0）。
2. **按 diff 修请求构造**（H1 的编码 / H3 的 params 来源 / H4 的完整 INNERTUBE_CONTEXT，逐项单独验证）。
3. **给错误文案加路径信息**（§7-H0 的顺带改进），再发布给用户复测，让一次报错就能说明走了哪条路。
4. **若 diff 后仍 400**：直接实现 Plan B（捕获面板响应），它不依赖任何未证假设。
5. 每步改完跑：`cd extension && npm run verify`，再 `E2E_YT_ONLY=1 node scripts/e2e.mjs`
   （e2e 目前只验证管道；**真实环境的最终判定必须以用户浏览器为准**，e2e 无法证明门禁行为）。

## 10. 已知事实速查（避免重复实验）

- `params` 不需要本地编 protobuf：`next`/`ytInitialData` 里有现成 `getTranscriptEndpoint.params`。
- Node/无 cookie 环境回放任何构造都是 400（不要在 Node 里调试此问题，必须在真实浏览器上下文）。
- headless（含 Playwright chromium）环境里**面板自身请求**也 400 —— 用 headless 做「修复是否生效」的
  判定不可靠，只能做管道级验证。
- timedtext 的 POT 强制（空响应体）与 get_transcript 的 400 是**两套独立防线**，前者的处理（回退）已稳定。
- 一致读取（≥2 次摘要一致才落库）是产品底线，任何新路径都要保留。

## 11. 相关文件索引

| 文件 | 内容 |
| --- | --- |
| `src/lib/youtube.ts` | 字幕客户端：timedtext json3、get_transcript、一致读取、回退编排 |
| `src/content/yt-inject.ts` | MAIN-world hook：player/next/内联数据捕获、令牌与 visitorData 采集 |
| `src/content/index.ts` | ISOLATED 桥 + 页内代发应答器（`pageFetchTranscript`） |
| `src/background/index.ts` | 流水线字幕步进、`pageFetchFor`/`tabForYouTubeVideo` |
| `src/lib/bridge.ts` | 不可信输入校验（`sanitizeTranscript` 等） |
| `src/lib/messages.ts` | `TabRequest`/`TabResponse`/`PageTranscriptPayload` 消息契约 |
| `scripts/e2e.mjs` | YouTube e2e 场景（`scenarioYouTube`，含 POT 与回退链夹具） |
| `tests/youtube.test.ts` | 客户端单测（含页内优先/回退、面板头断言） |
| `开发日志.md` | 2026-09-26 各条目：本问题的两轮修复记录 |
---

## 12. 后续进展（2026-09-26，两次用户实测之后）

### 实测结论（重要，修正本报告早期判断）

- 用户实测确认：**页面捕获管道在其浏览器中已工作**——字幕步进的报错从 400 变为
  「页面转录稿还未取得 2 次一致的独立响应」，说明至少一条面板成功响应已被 hook 捕获并送达流水线，
  卡点只剩「必须凑两次」的一致性要求（§7-H0/H1/H2 关于捕获链路的怀疑被排除）。
- 同时用户提出根本性质疑：**为什么必须手动打开面板？** B站 流程是全自动的，YouTube 也应该向零操作演进。

### 设计修正（已实现）

1. **单次页面捕获直接采信**。理由：转录稿面板 / CC 字幕展示的就是用户此刻在屏幕上看到的文字，
   其权威性高于「两次 CDN 读取一致」——B站 的一致读取防的是 CDN 缓存错乱（同一 URL 两次拿到不同正文），
   页面捕获不存在这个威胁；而防伪造靠的是 videoId 四层绑定 + requestId 去重 + 2MB 整条拒绝，
   双读对伪造本来就无效（伪造两个相同 body 和伪造一个一样容易）。
   多条捕获并存时取共识最高的一条（同正文两次则报 observations: 2），永不虚报。
2. **路径优先级**：网络路径（timedtext → get_transcript 回放）仍然优先——可用时给出带语言元数据、
   两次一致的原生轨道；页面捕获是被风控时的回退。
3. **被动捕获 CC（timedtext）响应**：MAIN hook 现在也捕获播放器自己发出的 `/api/timedtext` 响应
   （同源判断 + `v=` 参数取 videoId，kind='timedtext'，json3 解析）。开着 CC 观看的用户全程零操作。
4. **诊断化报错**：无捕获 + 网络被拒时，错误信息包含「为什么」（扩展直接请求被风控）、「怎么办」
   （开面板一次或开 CC）以及路径诊断（`页内：HTTP 400；后台：HTTP 400`），一次报错即可远程定位。

### 尚未验证 / 下一步

- 「最小构造 vs 完整 INNERTUBE_CONTEXT」的回放差异（§7-H1/H4）在新方案下已**不再阻塞用户**，
  但若想让被风控视频也做到零点击，仍值得在用户浏览器里取证：对比面板请求与内容脚本回放的 body
  （visitorData 编码形态、externalVideoId、configInfo）。若字节级一致回放能过，则捕获机制可整体退役。
- Plan C（页内 BotGuard 铸 POT）仍是最后手段，未动。

