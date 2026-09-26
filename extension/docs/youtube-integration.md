# YouTube 接入工程实录：字幕获取的全部问题、调查过程与 B站/YouTube 平台差异

> 本文记录 Recall（原 BiliRecall）从「只支持 B站」到「B站 + YouTube 双站点」过程中碰到的
> **所有问题、每一步调查、踩过的坑与最终设计**，并系统对比两个平台在数据获取上的本质差异。
> B站 字幕「同一 BV/CID 结果不一样」的调查见 [subtitle-instability.md](subtitle-instability.md)；
> get_transcript 400 的专项错误报告见 [bug-youtube-transcript-400.md](bug-youtube-transcript-400.md)。
> 行号会随代码演进漂移，以文件 + 函数名为准。

---

## 0. 一句话总结

B站 的一切数据都有**服务器 API**（要签名、要登录、有风控码，但**请求发起点无关紧要**）；
YouTube 的关键数据**只存在于页面自己的会话里**（接口按「请求是谁、从哪发、带没带页内凭证」区别对待，
服务器侧伪造或换上下文重放都会被静默拒绝）。因此 B站 链路的工程量在**协议**（WBI 签名、protobuf），
YouTube 链路的工程量在**位置**——让请求「看起来就是页面自己发的」，或者干脆**捕获页面自己发出的请求与响应**。

---

## 1. 背景与目标

Recall 的 B站 链路：在视频页点赞/投币/收藏/分享 → 自动落库 → 抓字幕（一致读取）→ AI 摘要 → 写 Notion → 导出，
另有观看历史/点赞/收藏的账号级归档同步。目标是在 YouTube 上提供同等的体验：

- 打开 watch / shorts 页自动捕获视频与互动状态；
- 字幕自动抓取（含被平台风控的视频）；
- 观看历史并入本地归档；
- 同一条「字幕 → 摘要 → Notion → 导出」流水线。

---

## 2. 平台差异分析（为什么不能照搬 B站 的做法）

### 2.1 总对照表

| 维度 | B站 | YouTube | 对工程的影响 |
| --- | --- | --- | --- |
| 视频身份 | `bvid` + `aid` + `cid`（三个都必需） | 11 位 `videoId`（单字段） | 身份模型加 `site` 判别字段；YouTube 复用 `bvid` 槽位 |
| 元数据 | 服务端 API：`/x/web-interface/(wbi/)view`，可脱离页面调用 | InnerTube `/youtubei/v1/player`，且页面内联 `ytInitialPlayerResponse` 通常更快更全 | YouTube 以页面 hook 捕获为主、API 兜底（B站 相反） |
| 字幕轨列表 | 播放器 API 响应里给 `subtitle_url`（签名 CDN 地址，**无防盗链门禁**） | `captionTracks[].baseUrl`（`/api/timedtext`），**部分视频被 POT 强制** | YouTube 需要分层回退（§4） |
| 字幕正文格式 | JSON `{body:[{from,to,content}]}`，秒 | json3 `{events:[{tStartMs,dDurationMs,segs:[{utf8}]}]}`，毫秒；转录稿是 `transcriptSegmentRenderer` | 各写一个解析器，统一收敛到 `SubtitleSegment{from,to,content}` |
| 防滥用机制 | WBI 签名（前端可算）+ 风控码（-352/-403/-101，**显式报错**） | PO Token（BotGuard 铸造，前端**不可自算**）+ 发起方环境门禁（**静默拒绝**：空响应体或 400 "Precondition check failed"） | B站 失败可诊断；YouTube 失败要先问「是谁发的请求」 |
| 账号互动状态 | 有读取 API（`archive/relation`），可服务器复核 | **没有任何账号级读取 API**；状态只在页面数据（`frameworkUpdates.likeStatusEntity`）和点击请求里 | YouTube 互动只信页面捕获，`RelationState.source: 'page'` |
| 互动写操作 | 表单编码 + 独立路径（like/coin/share/fav） | InnerTube JSON（`/youtubei/v1/like/like|dislike|removelike`），`removelike` 不区分赞/踩 | 赞踩互斥语义在 `applyAction` 里处理 |
| 观看历史 | 官方游标 API（`history/cursor`） | **没有 API**；`feed/history` 页面内联 `ytInitialData` + `browse` 续页 | YouTube 历史实为页面数据解析（§5） |
| 历史时间 | `view_at` 精确秒级时间戳 | 只有「N 天前看过」相对文案 | 近似时间 + 明确的口径说明，拿不到就不编造 |
| SPA 特性 | 切换分 P 不重载脚本 | 站内导航不重载脚本，且有 `yt-navigate-start` 事件可用 | hook 都要常驻 + 按当前 URL 校验归属 |
| 内容脚本注入 | `document_start`（MAIN）+ `document_idle`（ISOLATED） | 相同，但 YouTube 首屏数据在 `documentStart` 后几百毫秒内联出现 | 有首屏消息竞态（§3.5） |

### 2.2 三个本质差异（决定了整个架构）

1. **「请求发起点」在 YouTube 是一等公民。** B站 的 API 只要签名对、cookie 对，从页面、SW、curl 发都一样。
   YouTube 的 InnerTube 会校验请求的**来源上下文**：实测同一台机器上，页面自己发 `get_transcript` 成功、
   内容脚本/SW 重放 400、Node 无 cookie 回放 400、甚至 headless 浏览器里**面板自己发也 400**
   （环境信誉进入校验维度）。所有「直接调 API」的路线在风控视频上都会死，唯一稳定的数据源是
   **页面自己发出的请求与响应**。
2. **YouTube 把「用户看见的」和「接口返回的」解耦了。** 页面上能看到的（字幕面板文字、CC 字幕、
   赞/踩高亮、历史列表）都有对应的页面内数据或请求，且这些**必然成功**（否则用户也看不到）；
   而扩展直接构造的等价请求会被拒。所以 YouTube 链路的设计原则是：**能捕获，不重放**。
3. **B站 的防御是「显式」的，YouTube 的防御是「沉默」的。** B站 拒绝你时告诉你错误码；
   YouTube 拒绝你时返回 200 + 空响应体（timedtext POT）或语义含糊的 400（get_transcript）。
   这决定了 YouTube 的错误处理必须**多路径试探 + 把每条路径的结果写进报错**，否则无法远程诊断。

---

## 3. 问题清单与解决过程（按时间线）

### P1 字幕下载被 PO Token 强制（timedtext 空响应）

- **现象**：部分视频的字幕轨地址下载得到 HTTP 200 但**响应体为空**；另有 403。
- **调查**：yt-dlp issue #13075（2025-05）确认 YouTube 对带 `exp=xpe` 的 timedtext 地址间歇性强制
  PO Token（`pot=`/`potc=1` 参数），缺 token 时**不报错、返回空体**——静默失败。yt-dlp 在 PR #13234
  通过 BotGuard 铸 token 解决；youtube-transcript-api v1.2 同期放弃 HTML 抓取转向 InnerTube。
- **结论**：服务器侧伪造 token 不可行（BotGuard 是浏览器完整性挑战）；但扩展运行在真实页面里，
  有页面同源的优势。**解法**：分层回退——timedtext 失败（空体/403 即判定 POT 强制）→
  转 get_transcript → 再不行转页面捕获（见 P9/P10）。

### P2 get_transcript 的 params 不需要自己编 protobuf

- **问题**：InnerTube 的 `get_transcript` 需要一个 base64 的 `params` 令牌，社区资料多为手写 proto 编码。
- **发现**：YouTube.js 的做法启发了我们——`/youtubei/v1/next` 响应（或页面内联 `ytInitialData`）里
  现成带着 `engagement-panel-searchable-transcript` 面板的 `getTranscriptEndpoint.params`，
  **原样取用即可**。hook 递归按 key 查找（响应层级随版本漂移，按 key 找最稳）。

### P3 匿名/数据中心环境整个 InnerTube 都不可用

- **现象**（curl 实验）：匿名直连 `/youtubei/v1/player` 对正常视频返回 `UNPLAYABLE`；
  `get_transcript` 返回 400 "Precondition check failed"——无论怎么补头（Origin/Referer/visitorData/
  X-Youtube-Client-*）都不行。
- **结论**：环境信誉（IP/指纹）在校验维度里。**一切协议验证必须在真实浏览器会话里做**，
  Node/curl 的回放实验只能用来排除「内容差异」，不能用来判定「修复有效」。
  这个教训后来反复生效（P9）。

### P4 身份模型泛化（bvid 槽位复用）

- **问题**：全链路（消息契约、落库、Notion「视频ID」列、导出、key 生成）都以 `bvid/aid/cid` 为唯一身份。
- **解法**：`PageIdentity`/`VideoRecord` 增加 `site` 判别字段；YouTube 记录**复用 `bvid` 槽位**存 videoId
  （Notion 视频ID 列因此双站通用），key 前缀 `yt:` 与 B站 `BV..:cid` 永不重叠；legacy 记录读取时默认
  `bilibili`。`identityKeyOf` 成为 key 的唯一实现，content 与后台共用，杜绝两侧漂移。
- **桥接安全**：YouTube 身份只认精确 11 位 `[A-Za-z0-9_-]`；`site` 缺省按 bilibili 处理，旧消息形状兼容。

### P5 首屏消息竞态（document_start vs document_idle）

- **现象**：完整 e2e 套件里 YouTube 场景拿到空数据，隔离运行却通过——典型的启动竞态。
  MAIN hook 在 `document_start` 就轮询到了内联 `ytInitialData` 并 postMessage，而 ISOLATED 桥
  `document_idle` 才注册监听：**第一条消息没人接**，且指纹去重会挡住重发。
- **解法**：hook 缓冲最后一条观察；桥就绪后向页面发 `replay` 请求，hook 重发缓冲（B站 的 inject.js
  同步加了同一协议，消除双侧同类隐患）。重放消息经桥的 sanitizer 校验，伪造 replay 不会注入数据。

### P6 YouTube 页面显示 B站 互动（弹窗站点感知）

- **现象**（用户截图）：YouTube 视频卡上显示 B站 的点赞/投币/收藏/分享，且面板打开时向 B站 API
  发起状态读取，报「点赞接口 code=-400」的假错误。
- **根因**：UI 与后台都以 B站 为唯一假设；`refresh-actions` 无站点守卫；`getCurrent` 无条件探测 B站 登录。
- **解法**：`ActionState` 增加可选 `disliked`；hook 捕获页面渲染的 `likeStatusEntity`
  （`LIKE`/`DISLIKE`/`INDIFFERENT`，`frameworkUpdates.entityBatchUpdate.mutations`）与三个 InnerTube
  互动写请求（`like/like`、`like/dislike`、`like/removelike`，JSON body 里的 `target.videoId`）。
  赞踩互斥；`removelike` 不说明移除哪个，两个都清、等页面状态读取纠正。`refreshActions` 对非 B站
  记录直接返回；弹窗按站点渲染互动行（YouTube 只显示喜欢/不喜欢，注明「读取自 YouTube 页面」）、
  顶部徽章换成站点标记、空态文案覆盖双站。**互动捕获（page-actions）与 400 问题无关，一直正常**
  ——这反过来证明 hook/桥本身可靠。

### P7 字幕默认语言应是「原生语言」

- **问题**：`auto` 按排序启发式选轨，会选到人工翻译轨而非视频原声。
- **发现**：播放器响应的 `captions.playerCaptionsTracklistRenderer.audioTracks[].defaultCaptionTrackId`
  就是 YouTube 自己标注的**原生语言默认轨**，比任何启发式都权威。
- **解法**：快照携带 `defaultTrackId`（桥接截断校验），选轨时原生默认轨最先、同语言下人工字幕优先于
  ASR、再按 languageCode/id 保证确定性。指定语言的行为不变。

### P8 观看历史：没有 API，就解析页面自己

- **问题**：YouTube 没有对外的观看历史 API（Data API 也不提供完整历史）。
- **解法**：抓 `youtube.com/feed/history`（带用户会话），解析页面内联的 `ytInitialData`
  ——按 `videoRenderer` 递归收集 videoId/标题/频道/频道主页/时长/封面；续页用 InnerTube `browse`
  的 continuation 令牌；每轮限 3 页防首装拖回几千条。归档合并走 `applyYouTubeHistoryItem`，
  与 B站 历史同语义（只做加法、不触发收录、来源 `yt-history`）。
- **踩坑**：
  - 页面内联数据是**严格 JSON**——e2e 夹具最初用 JS 对象字面量（键无引号），`JSON.parse` 失败导致
    「看起来有数据却解析为空」。真实页面内联的就是 JSON，夹具必须 `JSON.stringify` 嵌入。
  - SW 启动即触发历史同步，e2e 的默认拒绝路由必须**在 service worker 启动前**注册，
    否则真实请求从路由缺口漏出去。
  - 时间只有「Watched 3 days ago」相对文案：解析成近似时间戳（拿不到就回退「首次看到」时间，
    不编造精确值）；进度如实显示「观看进度未知」。
  - **同步阶段顺序**：YouTube 历史不需要 B站 登录态，放在 `yt-history` 阶段且置于 B站 各阶段之前；
    失败只记警告不阻断 B站 同步，也不算任务失败（与点赞/收藏列表同级容错）。

### P9 get_transcript 400 之谜（三轮调查）

这是整个接入中最难的问题，完整调查记录见
[bug-youtube-transcript-400.md](bug-youtube-transcript-400.md)，此处按结论摘要：

- **第一层发现（请求构造差异）**：在真实视频页捕获「显示转录稿」面板自身的请求，与扩展的请求对比：
  1. 面板用 ytcfg 的**长版 VISITOR_DATA**（~520 字符）作 `x-goog-visitor-id` 头与 body 里的
     `client.visitorData`；我们从 `next` 响应 `responseContext` 拿到的是另一个 ~40 字符短值。
  2. 面板带 `x-youtube-client-name`/`x-youtube-client-version`/`x-youtube-bootstrap-logged-in` 头。
  3. 面板 body 的 `context.client` 有几十个字段（configInfo.appInstallData、coldHashData/hotHashData、
     rolloutToken、deviceExperimentId…），顶层还有 `languageCode`/`externalVideoId`，
     `context` 下还有 `user`/`request`/`clickTracking`/`adSignalsInfo`。
- **第二层发现（发起方门禁）**：Node 无 cookie 回放**任何**构造（含完整面板 body + 完整面板头）全部 400；
  headless 浏览器里**连面板自己发请求都是 400**。"Precondition check failed" 是对
  「请求发起环境」的校验，不只是请求内容。
- **第三轮（修复 v2，仍失败）**：页内代发（内容脚本同源 fetch）+ 长版 VISITOR_DATA + 面板头。
  e2e 夹具验证管道通过，但用户真实浏览器仍 400。此时诊断盲区暴露：页内 400 与回落 SW 400
  报错相同，无法区分。
- **产出**：完整错误报告（bug 报告 §0-§11），列出六个假设（H0 未刷新页/捕获通道未用、
  H1 visitorData 编码不匹配、H2 环境门禁、H3 params 与入口绑定、H4 最小 client 上下文不足、
  H5 时序陈旧、H6 get_transcript 也被 POT 强制）与取证步骤，交给后续处理。

### P10 最终方案：「能捕获，不重放」（Plan B）

- **思路转换**：与其继续猜「重放请求差在哪」，不如承认 §2.2 的第 2 条——**页面自己发出的字幕请求
  必然成功**（否则用户看不到字幕），直接捕获它的**响应**。
- **实现**：MAIN hook 把 `/youtubei/v1/get_transcript`（转录稿面板）纳入 fetch/XHR 观测路径；
  成功响应按「当前 URL 的 videoId + SPA 导航代」绑定缓冲，经桥校验（2MB 整条拒绝）后在内容脚本
  缓冲（每视频至多 4 条）；后台在字幕步进时**按需拉取**（`page-read-transcripts`，不依赖 SW 内存，
  休眠唤醒后仍可重试）；客户端解析 `transcriptSegmentRenderer`，与网络路径共用一致读取与落库。
- **防御**：requestId 每次网络响应独立生成，桥的 replay **不得**让一次响应被计成两次读取；
  videoId 四层绑定（hook 归属校验 → 桥的当前页校验 → 后台按记录过滤 → 客户端再过滤）。

### P11 一致性要求反噬 + 「为什么必须手动开面板」

- **现象**（用户实测）：报错从 400 变为「页面转录稿还未取得 2 次一致的独立响应」。
  **这恰是好消息**——捕获管道在用户浏览器里已工作（至少一条面板响应成功送达），卡点只剩人为的
  「两次一致」。用户同时质疑：B站 全自动，为什么 YouTube 要手动开面板？
- **分析**：双读一致防的是 **CDN 缓存错乱**（同一 URL 两次拿到不同正文，B站 的真实 bug）；
  页面捕获不存在这个威胁——它就是用户此刻在屏幕上看到的文字。防伪造靠的是 videoId 绑定 +
  requestId 去重 + 截断校验，双读对伪造本来就无效（伪造两个相同 body 与伪造一个一样容易）。
- **解法**：
  1. **单次页面捕获直接采信**（observations 记录真实共识数，多条同正文则报 2，但 1 条即可落库）；
     多条捕获取共识最高的一条，**永不虚报**。
  2. **CC 被动捕获**：播放器开着 CC 字幕时会自己请求 `/api/timedtext`（同源、URL `v=` 参数带视频 ID），
     hook 同样捕获（`kind: 'timedtext'`，json3 解析）。**开着 CC 观看的视频全程零操作。**
  3. **路径优先级**：网络路径（timedtext → 回放）仍优先——可用时给出带语言元数据、两次一致的原生轨道；
     页面捕获是被风控视频的回退。
  4. **诊断化报错**：无捕获且网络被拒时，错误信息一次性说明原因（扩展直接请求被 YouTube 风控）、
     操作指引（开「显示转录稿」面板一次 / 开 CC）与路径诊断（`页内：HTTP 400；后台：HTTP 400`）。

### P12 工程杂项（时间线里的其他坑）

- **e2e 与生产同构**：夹具按真实故障行为模拟（timedtext 空体模拟 POT、get_transcept 按
  `x-goog-visitor-id` 头有无分别返回 400/成功），保证「e2e 通过」对回退链有证明力。
- **品牌改名**：BiliRecall → Recall；内部标识符（`bilivault-*` 消息源、`rec:` 存储前缀）保持不变兼容旧数据。
- **站点图标与 UP主 链接**：历史/知识库/弹窗用 simple-icons（CC0）官方路径区分站点；
  `ownerUrl` 从 player microformat 与历史列表捕获，桥接只认 https + youtube.com 自家域
  （B站 用 `ownerMid` 拼空间主页）。

---

## 4. 最终架构：YouTube 字幕的四层获取策略

```
字幕步进（后台 runSubtitleStep）
  │
  ├─ ① 网络路径：timedtext（优先）
  │     页面 hook 捕获的 captionTracks.baseUrl（播放器自己的签名地址）
  │     + fmt=json3，SW 带会话抓取 → json3 解析
  │     空响应体 / 403 ⇒ 判定 POT 强制，转 ②
  │
  ├─ ② 网络路径：get_transcript 回放
  │     页面捕获的 getTranscriptEndpoint.params + 长版 VISITOR_DATA + 面板同款头
  │     页内代发（内容脚本同源 fetch）优先，SW 直连兜底
  │     400 ⇒ 判定发起方门禁，转 ③
  │
  ├─ ③ 页面捕获：转录稿面板响应（get_transcript 的响应，单次采信）
  │     用户打开「显示转录稿」面板时页面自己请求成功，hook 捕获响应正文
  │
  ├─ ④ 页面捕获：播放器 CC 响应（timedtext 的响应，单次采信，零操作）
  │     用户开着 CC 时播放器自己请求成功，hook 捕获响应正文（json3）
  │
  └─ 全部失败：诊断化错误（原因 + 指引 + 各路径状态）
```

优先级为 ①②③④（网络可用时优先拿带语言元数据、两次一致的原生轨道；页面捕获是风控视频的回退，
单次即采信）。所有路径的正文统一收敛为 `SubtitleSegment{from,to,content}`，落库前过时长裁剪与
SHA-256 摘要，`observations` 如实记录该来源的实际共识数。

互动、历史、元数据三条辅助链路：互动 = 页面状态捕获 + 点击请求观察（无 API）；
历史 = feed/history 页面解析 + browse 续页（无 API）；元数据 = 页面 hook 为主 + InnerTube player 兜底。

---

## 5. 与 B站 链路的逐阶段对照

| 流水线阶段 | B站 | YouTube |
| --- | --- | --- |
| 页面捕获 | inject.js：player API 响应、`__INITIAL_STATE__`、互动写请求 | yt-inject.js：内联 player/next 数据、SPA fetch/XHR、转录稿/CC 响应、likeStatus |
| 身份 | `BV..:cid` | `yt:<videoId>`（bvid 槽位复用） |
| 元数据 | WBI 签名的 view API（SW 主动） | 页面 hook 为主，InnerTube player 兜底 |
| 字幕轨选择 | (语言优先级, language, track id) 确定性排序 | 原生默认轨 > 人工 > ASR > 语言排序 |
| 字幕正文 | 签名 CDN JSON，两次一致才落库 | 分层（§4）；网络来源两次一致，页面来源单次采信 |
| 互动状态 | 本地回显 + API 服务器复核（`source: 'api'`） | 页面状态捕获 + 点击回显（`source: 'page'`，无复核手段） |
| 观看历史 | 官方游标 API，精确时间 | feed/history 页面解析，近似时间 |
| 失败语义 | 风控码显式（-101/-352/-403） | 静默（空体/400），必须多路径试探并在报错中带诊断 |

---

## 6. 关键设计决策与理由（速查）

1. **能捕获，不重放**：页面自己发出的请求必然成功且携带完整会话上下文；重放永远差一点且差异不可枚举。
2. **网络优先、捕获兜底**：网络路径可用时结果质量更高（语言元数据、两次一致）；捕获保证风控视频不空手。
3. **单次页面捕获采信**：防的是 CDN 错乱的双读对页面捕获无意义；屏幕上可见的内容即权威。
4. **requestId 去重**：桥的重放协议与捕获缓冲共用，一次网络响应永远只能计一次读取。
5. **身份槽位复用**：`site` 判别 + `bvid` 槽位复用，让 Notion/导出/存储零迁移支持双站点。
6. **静默失败的对抗**：YouTube 的拒绝是静默的，所以报错必须带「哪条路径、什么状态」，
   否则远程（AI/维护者）无法诊断。
7. **验证的边界**：协议实验在 headless 里做会踩环境门禁的坑（连面板都 400）；
   e2e 只能证明管道，**「修复是否有效」的最终判定必须在用户的真实浏览器**。

---

## 7. 未解问题与展望

- **零点击的最后一公里**：被风控视频目前需要「开一次面板」或「开着 CC」。要彻底零点击只剩
  页内铸造 PO Token（BotGuard，bgutils-js 路线，重且随版本脆）——列为 Plan C，未实施。
- **重放差异的取证**：若在用户浏览器里拿到面板请求与内容脚本回放的字节级 diff
  （visitorData 编码形态、externalVideoId、configInfo 等），回放路线可能复活，捕获机制可退役。
  取证步骤见 bug 报告 §9。
- **get_transcript 回放的头与 body 的最小必要集**：P9 的三层发现仍未逐项归因，
  当前方案绕过而非解答。

---

## 8. 附录

### 8.1 端点与数据格式速查

| 用途 | 端点/来源 | 关键字段 |
| --- | --- | --- |
| 播放器数据 | 内联 `ytInitialPlayerResponse` / `/youtubei/v1/player` | `videoDetails`、`captions.playerCaptionsTracklistRenderer.captionTracks[].baseUrl`、`audioTracks[].defaultCaptionTrackId`、`microformat.ownerProfileUrl` |
| 转录稿令牌 | 内联 `ytInitialData` / `/youtubei/v1/next` | `getTranscriptEndpoint.params`（递归按 key 找） |
| 转录稿正文 | `/youtubei/v1/get_transcript`（面板自己请求） | `transcriptSegmentRenderer{startMs,endMs,snippet.runs[].text}` |
| CC 字幕正文 | `/api/timedtext?v=<videoId>&fmt=json3`（播放器自己请求） | json3 `{events:[{tStartMs,dDurationMs,segs:[{utf8}],aAppend}]}` |
| 会话上下文 | `ytcfg.get('VISITOR_DATA' / 'INNERTUBE_CONTEXT')` | 长版 visitorData（~520 字符，百分号编码） |
| 互动状态 | next/ytInitialData 的 `frameworkUpdates.entityBatchUpdate.mutations` | `likeStatusEntity{key: entity-like-status-video-<id>, likeStatus}` |
| 互动写操作 | `/youtubei/v1/like/like|dislike|removelike` | JSON body `target.videoId`；`removelike` 不区分赞/踩 |
| 观看历史 | `feed/history` 内联 ytInitialData + `/youtubei/v1/browse` 续页 | `videoRenderer{videoId,title,ownerText,lengthText,viewCountText(相对时间)}`、`continuationItemRenderer` |

### 8.2 代码地图

| 文件 | 职责 |
| --- | --- |
| `src/content/yt-inject.ts` | MAIN hook：player/next/内联数据捕获、转录稿与 CC 响应捕获、令牌与上下文采集、互动观察 |
| `src/content/index.ts` | ISOLATED 桥：校验转发、捕获缓冲、`page-read-transcripts` 应答、页内代发应答器 |
| `src/lib/youtube.ts` | 字幕客户端：四层策略、选轨、json3/转录稿解析、一致读取、观看历史解析 |
| `src/background/index.ts` | 流水线字幕步进、捕获拉取（`panelTranscriptsFor`）、互动/历史接入 |
| `src/lib/history-sync.ts` | 常驻同步任务：`yt-history` 阶段 + B站 各阶段 |
| `src/lib/archive.ts` | `applyYouTubeHistoryItem`（只做加法的归档合并） |
| `src/lib/bridge.ts` | 不可信输入校验：身份、轨道、转录令牌、面板捕获（2MB 整条拒绝） |
| `src/lib/events.ts` | 互动信号分类（B站 表单路由 + YouTube InnerTube 路由）、赞踩互斥 |
| `tests/youtube.test.ts` / `tests/yt-inject.test.ts` | 客户端与 hook 的行为矩阵 |

（完）
