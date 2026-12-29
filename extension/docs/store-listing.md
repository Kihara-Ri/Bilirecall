# Chrome Web Store 上架清单与文案

最后更新：2026-09-24（对应 v1.1.0）。把本文当作开发者后台（[Developer Dashboard](https://chrome.google.com/webstore/devconsole)）每个表单的「即贴即用」答案。

## 0. 你需要亲手做的事（一次性）

1. **注册开发者账号**：用你的 Google 账号打开 https://chrome.google.com/webstore/devconsole/register ，支付 **5 美元一次性注册费**（需要 Visa/Mastercard 信用卡），完成邮箱与手机号验证。
2. 上传包：仓库根目录的 **`Recall-v1.1.0-store.zip`**（96 KB）。注意这不是 GitHub Release 里那个 zip——商店要求 `manifest.json` 在 zip 根目录，`npm run store-zip` 专门生成这种包。
3. 按下文逐个标签页填写 → 保存草稿 → 「提交审核」。

重新生成上传包与截图：

```sh
cd extension
npm run verify        # 保证 dist 是最新构建
npm run store-zip     # → ../Recall-v{version}-store.zip
npm run store-shots   # → assets/store/*.png（5 张 1280×800 + 1 张 440×280）
```

## 1. 商店发布信息（Store listing）

| 字段 | 填写内容 |
| --- | --- |
| 名称 | `Recall · B站知识库`（与 manifest 一致，见下方商标风险） |
| 简介 | 自动从 manifest 读取：`自动记录你点赞/投币/收藏/分享的 B站视频，抓取字幕（一致读取校验）、生成 AI 摘要，一键写入 Notion，并可导出给人和 AI Agent 检索。` |
| 类别 | 效率工具（Productivity） |
| 语言 | 中文（简体）——默认语言 |
| 图形资产 | 见下表 |

图形资产（在 `extension/assets/store/`）：

| 文件 | 尺寸 | 用途 |
| --- | --- | --- |
| `store-popup.png` | 1280×800 | 截图 1（首图：弹窗 + 品牌背景） |
| `store-history.png` | 1280×800 | 截图 2（管理页 · 历史记录） |
| `store-library.png` | 1280×800 | 截图 3（管理页 · 知识库） |
| `store-viewer.png` | 1280×800 | 截图 4（阅读页：字幕全文 + 摘要） |
| `store-settings.png` | 1280×800 | 截图 5（设置：AI / Notion 配置） |
| `promo-440x280.png` | 440×280 | 小型宣传图（可选） |
| `assets/icons/icon128.png` | 128×128 | 商店图标（自动取自 zip） |

详细描述（直接粘贴）：[`extension/docs/store-description.txt`](./store-description.txt)。约 2,800 字（上限 16,000）——商店页保持这个量级可读性最好。注意：商店描述字段**不渲染 Markdown**，该文件已是纯文本排版（emoji 分节），整份复制粘贴即可，不要再加 Markdown 语法。

## 2. 隐私（Privacy）标签页

**单一用途说明（Single purpose）**：

```
把用户在 Bilibili（B站）点赞、投币、收藏或分享过的视频自动归档为本地知识库（字幕、可选 AI 摘要、用户笔记），并可按用户配置导出或写入其本人的 Notion。
```

**权限用途说明（每个权限都会单独弹出说明框，逐条粘贴）**：

| 权限 | 说明（粘贴） |
| --- | --- |
| `storage` | 在本地保存用户的视频记录、字幕、笔记与设置（chrome.storage.local）。 |
| `unlimitedStorage` | 字幕正文较长，长期归档需要超出 chrome.storage 默认配额；数据仍只存在本地。 |
| `alarms` | Manifest V3 的 service worker 会被随时休眠，历史同步队列的定时轮询、失败重试与断点续传依赖 chrome.alarms 唤醒。 |
| `tabs` | 仅用于识别当前标签页是否为 B站 视频页（读取 URL 匹配视频号以展示对应记录），不读取其他网站的内容。 |
| `notifications` | 可选功能：写入 Notion 成功时的桌面通知，用户可在设置中关闭。 |
| 主机权限 `https://*.bilibili.com/*` | 读取用户正在观看的视频信息、互动状态（点赞/投币/收藏）与字幕轨道（B站 官方 API，带浏览器现有登录态）。 |
| 主机权限 `https://*.hdslb.com/*` | 下载字幕正文文件（B站 官方 CDN 域名）。 |
| 主机权限 `https://api.notion.com/*` | 用户主动开启 Notion 同步时，向其本人的 Notion 工作区写入归档页面。 |
| 可选权限 `nativeMessaging` | 用户打开「允许本机 AI 访问」时才申请，用于让本机 AI 工具查询用户自己的历史与笔记；另有默认关闭的开关允许它收录和记笔记。关掉即交还。 |
| 可选主机权限 `https://*/*` | AI 摘要支持任意 OpenAI 兼容端点（域名由用户填写）。仅当用户点击「保存并测试」授权时，才为该具体域名申请权限，从不自动获取。 |
| 可选主机权限 `http://localhost/*`、`http://127.0.0.1/*` | 连接用户本机运行的本地模型（如 Ollama）生成摘要，数据不出用户设备。 |

**隐私政策 URL**：

```
https://github.com/Kihara-Ri/Bilirecall/blob/main/extension/docs/privacy.md
```

**数据使用声明（Data usage）**，如实勾选：

- 出售 / 转让用户数据给第三方：**否**
- 将数据用于与单一用途无关的目的：**否**
- 使用数据做信用评估：**否**
- 数据收集披露（Add data disclosure，声明「仅用于核心功能」）：
  - **网站内容**（Website content）：B站 视频页面的标题、UP主、字幕等 —— 用于建立归档
  - **用户活动**（User activity）：用户在 B站 的观看与互动记录 —— 用于归档与「继续播放」
  - **个人通讯 / 凭据类**（如果后台归类询问）：用户填写的 Notion Token 与 AI API Key —— 仅本地保存、仅用于调用用户指定的服务，不发送给开发者

## 3. 分发（Distribution）

| 字段 | 填写内容 |
| --- | --- |
| 可见性 | 公开（Public） |
| 地区 | 所有国家 / 地区（默认全选） |

## 4. 提交审核之后

- **审核时长**：本扩展带较宽主机权限 + 可选 `https://*/*`，大概率进入深度审核，常见 **3–14 天**，最长可能数周。状态在 Dashboard 首页可查。
- **被驳回怎么办**：后台会给出具体条目与理由，最常见的是权限说明写得太笼统、或认为某权限超出单一用途——按理由修改说明或代码后重新提交即可，商品 ID 不变。
- **版本更新**：manifest `version` 必须递增 → `npm run verify && npm run store-zip` → Dashboard 里该商品「打包」标签上传新 zip → 提交审核（更新审核通常比首次快）。

## 5. 风险与注意事项（发布前想清楚）

1. **商标风险（中）**：名称与描述包含「B站」（Bilibili 品牌词）。Chrome Web Store 政策禁止暗示与第三方有关联；事实性描述（“为 Bilibili 设计的工具”）通常可过，但存在被驳回的可能。备选名称：`Recall - bilibili 视频知识库`（描述性用法更稳妥）。被驳回改名称不影响商品 ID。
2. **中国大陆用户装不到商店版（重要）**：`chrome.google.com` 在大陆无法访问，本扩展的目标用户主要在大陆——上架后也请**保留 GitHub Release 的 zip 安装渠道**，README 里两个入口并列。
3. **可选宽主机权限**：`https://*/*` 审核员可能追问，上面的说明（用户显式授权单个 AI 端点域名）与代码行为一致，如实回答即可。
4. **上架后**：把商店链接补进根 README 的「快速开始」，并考虑在扩展里加「检查更新」指向商店（未上架前没做）。
