import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { agentBrief } from '../lib/export';
import { ownerHomeUrl, ownerLinkTitle } from '../lib/history';
import { describeFlow } from '../lib/flow';
import { notionMissing } from '../lib/pipeline';
import { sendToBackground } from '../lib/messages';
import { downloadText } from '../lib/download';
import { openWorkspace } from '../lib/open-page';
import { historyAlert } from '../lib/history-alert';
import { useLeaving } from '../lib/motion';
import { PopupSkeleton, rememberHeight } from './skeleton';
import type { HistorySyncStatus } from '../lib/history-sync';
import { providerLabel } from '../lib/ai';
import {
  CoinIcon,
  YouTubeDislikeIcon,
  YouTubeLikeIcon,
  FavoriteIcon,
  GearIcon,
  HistoryIcon,
  LibraryIcon,
  LikeIcon,
  NotesIcon,
  SiteMark,
  ShareIcon,
} from '../lib/icons';
import { draftCount, draftToNotes, emptyDraft, emptyNotes, notesToDraft, sameNotes, type NoteDraft, type NoteField } from '../lib/notes';
import { segmentsToSrt } from '../lib/subtitle';
import type { CurrentVideoState, PipelineStep } from '../lib/messages';
import type { Settings, UserNotes } from '../lib/types';

/** 每种记录在空框里显示的那句提示（也是输入框的无障碍名字）。 */
const NOTE_PROMPT: Record<'highlights' | 'questions' | 'freeform', string> = {
  highlights: '一行一条：哪里让你印象深刻',
  questions: '一行一条：哪些问题值得进一步思考',
  freeform: '任何上下文、出处、待办…',
};

const duration = (seconds?: number): string => {
  if (!seconds) return '';
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
};
const openViewer = (key: string, hash = ''): void => {
  void chrome.tabs.create({ url: chrome.runtime.getURL(`viewer.html?key=${encodeURIComponent(key)}${hash}`) });
};

const FLOW_MARK = { done: '✓', running: '…', error: '!', todo: '' } as const;
const FLOW_TEXT = { done: '已完成', running: '进行中', error: '失败', todo: '未完成' } as const;

/**
 * One B站-style action icon: same silhouette filled when the account has acted, outlined when
 * it has not (so state is not conveyed by colour alone), with the coin count like B站 shows it.
 */
function ActionIcon({
  kind,
  on,
  label,
  count,
  title,
  icon,
}: {
  kind: string;
  on: boolean;
  label: string;
  count?: number;
  title: string;
  icon: preact.ComponentChildren;
}) {
  // 没做过的操作不显示：灰图标点不了，只会让人以为是按钮。
  if (!on) return null;
  return (
    <span class={`action ${kind} ${on ? 'on' : 'off'}`} title={title} role="img" aria-label={label}>
      {icon}
      {count ? <span class="action-count">{count}</span> : null}
    </span>
  );
}

export function Popup() {
  const [state, setState] = useState<CurrentVideoState | null>(null);
  const [settings, setSettings] = useState<{
    ai: boolean;
    aiProvider: string;
    aiModel: string;
    notion: boolean;
    notionEnabled: boolean;
    notionMissing: string;
  }>({
    ai: false,
    aiProvider: '',
    aiModel: '',
    notion: false,
    notionEnabled: false,
    notionMissing: '',
  });
  const [field, setField] = useState<NoteField>('highlights');
  /** 编辑器原文，不是落库数组：见 lib/notes.ts（原文与规范化数据分开才不会吞掉空格）。 */
  const [noteDraft, setNoteDraft] = useState<NoteDraft>(emptyDraft());
  const [notesStatus, setNotesStatus] = useState<'saved' | 'typing' | 'saving'>('saved');
  /**
   * The popup polls the worker every 1.5s for step progress. That poll used to re-set the notes
   * from the stored record, which wiped whatever was being typed — so a draft lives in `draft`
   * and the poll may only replace the editor when nothing has been typed yet.
   */
  const notesDirty = useRef(false);
  /** 待写入的（规范化后的）笔记；key 说明它属于哪个视频，切换视频时按它落库。 */
  const draft = useRef<{ key: string; notes: UserNotes; base?: string }>({ key: '', notes: emptyNotes() });
  const saveTimer = useRef<number | undefined>(undefined);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; tone: 'ok' | 'warn' | 'bad' } | null>(null);

  const note = useLeaving(toast);
  const root = useRef<HTMLDivElement>(null);
  // 通知现在是浮层：自动收掉，也可以点一下关掉。
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), toast.tone === 'bad' ? 8000 : 4500);
    return () => window.clearTimeout(timer);
  }, [toast]);
  const [loading, setLoading] = useState(true);
  const [alert, setAlert] = useState<string>();
  // 与图标角标同一判断：点开弹窗就能看到角标在说什么。
  useEffect(() => {
    void Promise.all([
      sendToBackground<HistorySyncStatus>({ type: 'history-status' }),
      sendToBackground<Settings>({ type: 'get-settings' }),
    ]).then(([status, conf]) => {
      if (status.data && conf.data) setAlert(historyAlert(status.data, conf.data.general.autoUpdateHistory));
    });
  }, []);
  const [actionsSyncedFor, setActionsSyncedFor] = useState('');

  async function refresh() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const [current, conf] = await Promise.all([
      sendToBackground<CurrentVideoState>({ type: 'get-current', tabId: tab?.id }),
      sendToBackground<{ ai: { enabled: boolean; apiKey: string; baseUrl: string; model: string }; notion: Settings['notion'] }>({
        type: 'get-settings',
      }),
    ]);
    if (current.ok && current.data) {
      setState(current.data);
      const incoming = current.data.record;
      if (incoming) {
        if (draft.current.key && draft.current.key !== incoming.key && notesDirty.current) {
          // The popup switched videos: persist the draft against the video it was written for.
          void sendToBackground({ type: 'save-notes', key: draft.current.key, notes: draft.current.notes, base: draft.current.base });
          notesDirty.current = false;
          setNotesStatus('saved');
        }
        if (!notesDirty.current) {
          const stored = incoming.userNotes ?? emptyNotes();
          draft.current = { key: incoming.key, notes: stored, base: stored.freeform };
          // 内容等价时保留原文：自动保存后的下一次轮询不该抹掉刚敲的行尾空白或空行。
          setNoteDraft((current) => (sameNotes(draftToNotes(current), stored) ? current : notesToDraft(stored)));
        }
      }
    }
    if (conf.ok && conf.data) {
      const missing = notionMissing(conf.data.notion);
      setSettings({
        ai: conf.data.ai.enabled && Boolean(conf.data.ai.apiKey),
        aiProvider: providerLabel(conf.data.ai.baseUrl),
        aiModel: conf.data.ai.model,
        notion: !missing,
        notionEnabled: conf.data.notion.enabled,
        notionMissing: missing,
      });
    }
    setLoading(false);
  }

  useEffect(() => {
    void refresh();
    // Live progress: the worker writes per-step state as it goes.
    const timer = setInterval(() => void refresh(), 1500);
    return () => clearInterval(timer);
  }, []);

  const record = state?.record ?? null;
  const onYoutube = state?.identity?.site === 'youtube' || record?.site === 'youtube';
  const brief = useMemo(() => (record ? agentBrief(record) : ''), [record]);

  // Ask B站 once per video as soon as the popup opens, so the icons show server state.
  // YouTube 没有账号级读取接口（状态来自页面捕获），发这个请求只会得到一次 -400。
  useEffect(() => {
    if (!record || onYoutube || actionsSyncedFor === record.key) return;
    setActionsSyncedFor(record.key);
    void sendToBackground({ type: 'refresh-actions', key: record.key, force: true }).then(() => refresh());
  }, [record?.key, actionsSyncedFor, onYoutube]);

  async function act(label: string, fn: () => Promise<void>) {
    setBusy(label);
    setToast(null);
    try {
      await fn();
    } catch (error) {
      setToast({ text: error instanceof Error ? error.message : String(error), tone: 'bad' });
    } finally {
      setBusy(null);
      await refresh();
    }
  }

  /** Fresh look at the knowledge base: a deleted page must not stay "已写入" locally. */
  async function checkLibrary() {
    if (!record) return;
    await act('check', async () => {
      const result = await sendToBackground<{ state: 'present' | 'missing'; matchedBy?: string }>({
        type: 'check-notion',
        key: record.key,
      });
      if (!result.ok || !result.data) throw new Error(result.error ?? '检查失败');
      const matched = result.data.matchedBy ? ` · 按「${result.data.matchedBy}」匹配` : '';
      setToast({
        text: (result.data.state === 'present' ? '已在库中' : '不在库中（已删除或还没写入）') + matched,
        tone: result.data.state === 'present' ? 'ok' : 'warn',
      });
    });
  }

  async function runStep(step?: PipelineStep) {
    if (!record) return;
    await act(step ?? 'all', async () => {
      const result = await sendToBackground<{ steps: Array<{ step: string; state: string; error?: string; reason?: string }> }>({
        type: 'sync-now',
        key: record.key,
        step,
      });
      const failure = result.data?.steps?.find((s) => s.state === 'error');
      if (failure) throw new Error(failure.error ?? '执行失败');
      // A skipped step still has something to say (e.g. "already in the library, push refused").
      const skipped = result.data?.steps?.find((s) => s.state === 'skipped' && (s.error || s.reason));
      if (skipped) {
        setToast({ text: skipped.error ?? skipped.reason ?? '已跳过', tone: 'warn' });
        return;
      }
      if (!result.ok && result.error) throw new Error(result.error);
      setToast({ text: result.ok ? '已完成' : '部分完成', tone: result.ok ? 'ok' : 'warn' });
    });
  }

  const signedOut = Boolean(state?.loginState && !state.loginState.isLogin) && !onYoutube;
  const flow = record ? describeFlow(record, { ai: settings.ai, notion: settings.notion }) : null;
  const working = busy === 'all' || busy === 'subtitle' || busy === 'analysis' || busy === 'notion' || flow?.state === 'running';
  const noteValue = noteDraft[field];
  const noteCount = (key: NoteField) => draftCount(noteDraft, key);
  const noteTotal = noteCount('highlights') + noteCount('questions') + noteCount('freeform');
  /** Every keystroke updates the draft, marks it dirty and arms a debounced save. */
  function editNotes(next: NoteDraft) {
    setNoteDraft(next);
    notesDirty.current = true;
    setNotesStatus('typing');
    if (record) draft.current = { key: record.key, notes: draftToNotes(next), base: draft.current.base };
    window.clearTimeout(saveTimer.current);
    // Deliberately longer than the 1.5s poll: the dirty guard, not a lucky race, protects the draft.
    saveTimer.current = window.setTimeout(() => void flushNotes({ quiet: true }), 2000);
  }

  /** Writes the draft through; the 保存 button, the debounce, blur and closing all use it. */
  async function flushNotes(options: { quiet?: boolean } = {}): Promise<void> {
    window.clearTimeout(saveTimer.current);
    if (!notesDirty.current) return;
    const { key, notes: value, base } = draft.current;
    if (!key) return;
    setNotesStatus('saving');
    const saved = await sendToBackground({ type: 'save-notes', key, notes: value, base });
    if (saved.ok) {
      // 之后的编辑以刚提交的文字为基准。
      if (draft.current.key === key) draft.current.base = value.freeform;
      notesDirty.current = false;
      setNotesStatus('saved');
      if (!options.quiet) setToast({ text: '笔记已保存，会一起进知识库', tone: 'ok' });
      return;
    }
    setNotesStatus('typing');
    setToast({ text: saved.error ?? '笔记保存失败', tone: 'bad' });
  }

  // Closing the popup must not drop the last keystrokes; the worker outlives this page.
  useEffect(() => {
    const flush = () => void flushNotes({ quiet: true });
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', flush);
      flush();
    };
  }, []);
  /** Everything the Notion row can explain; the row keeps a small info button for it. */
  const notionDetails = record
    ? [
        record.steps.notion.library
          ? `${record.steps.notion.library.state === 'present' ? '已在库中' : '在 Notion 里已找不到这个页面（已删除或换库），点「重新写入 Notion」会再建一次'}（${new Date(
              record.steps.notion.library.checkedAt,
            ).toLocaleString()} 检查${record.steps.notion.library.matchedBy ? ` · 按「${record.steps.notion.library.matchedBy}」匹配` : ''}）`
          : '',
        record.steps.notion.created?.length ? `本次自动添加了列：${record.steps.notion.created.join('、')}` : '',
        record.steps.notion.skipped?.length ? `没匹配到的列：${record.steps.notion.skipped.join('、')}（内容仍在正文里）` : '',
      ].filter(Boolean)
    : [];
  const relationLocal = record?.relation?.source === 'local';
  const relationTitle = record?.relation?.fetchedAt
    ? `${new Date(record.relation.fetchedAt).toLocaleString()} 读取自 ${
        record.relation.source === 'api' ? 'B站 API' : record.relation.source === 'page' ? 'YouTube 页面' : '本机记录'
      }`
    : '';

  // 内容稳定下来后记住高度，下次打开按它占位。
  useEffect(() => {
    if (state) rememberHeight(root.current?.offsetHeight ?? 0);
  });

  return (
    <div class="popup" ref={root}>
      <header class="app-header">
        <div class="brand">
          <span class="brand-mark" aria-hidden="true" />
          <div>
            <div class="brand-name">Recall</div>
          </div>
        </div>
        <div class="header-actions">
          {/* 登录正常时什么都不显示；只有需要用户处理时才出声。 */}
          {signedOut && (
            <button class="conn" title="没有登录 B站 时抓不到字幕和历史" onClick={() => void chrome.tabs.create({ url: 'https://www.bilibili.com' })}>
              <i class="dot warn" />
              登录 B站
            </button>
          )}
          <button class="icon icon-lg" title="历史记录" aria-label="打开历史记录" onClick={() => void openWorkspace('history')}>
            <HistoryIcon />
          </button>
          <button class="icon icon-lg" title="知识库" aria-label="打开知识库" onClick={() => void openWorkspace('library')}>
            <LibraryIcon />
          </button>
          <button class="icon icon-lg" title="设置" aria-label="打开设置" onClick={() => void openWorkspace('settings')}>
            <GearIcon />
          </button>
        </div>
      </header>

      <div class="stack">
        {alert && (
          <button class="history-alert" onClick={() => void openWorkspace('history')}>
            <i class="dot bad" />
            <span>{alert}</span>
            <strong>去处理</strong>
          </button>
        )}
        {loading && !state ? (
          <PopupSkeleton />
        ) : !record ? (
          <div class="empty">
            <div class="empty-icon">◎</div>
            <p class="empty-title">还没有捕获到视频</p>
            <p class="empty-text">
              在 B站 点赞 / 投币 / 收藏 / 分享，或打开 YouTube 视频页并点赞 / 点踩，就会自动记录。
            </p>
            <ol class="steps">
              <li>打开一个 B站 或 YouTube 视频</li>
              <li>点一下互动按钮，或写一条笔记</li>
              <li>回到这里抓取字幕、写笔记</li>
            </ol>
            <div class="actions">
              <button onClick={() => void chrome.tabs.create({ url: 'https://www.bilibili.com' })}>打开 B站</button>
              <button onClick={() => void chrome.tabs.create({ url: 'https://www.youtube.com' })}>打开 YouTube</button>
            </div>
          </div>
        ) : (
          <>
            <section class="card">
              <h1 class="video-title" title={record.title || record.bvid}>
                {record.title || record.bvid}
              </h1>
              <div class="video-bar">
                <p class="video-meta">
                  <SiteMark site={record.site ?? 'bilibili'} size={12} />
                  {ownerHomeUrl(record) ? (
                    <a
                      class="owner-link"
                      data-site={record.site}
                      href={ownerHomeUrl(record)}
                      target="_blank"
                      rel="noreferrer"
                      title={ownerLinkTitle(record)}
                    >
                      {record.owner || '未知 UP主'}
                    </a>
                  ) : (
                    record.owner || '未知 UP主'
                  )}
                  {record.category ? ` · ${record.category}` : ''}
                  {duration(record.duration) ? ` · ${duration(record.duration)}` : ''}
                </p>
                <div class="signals" title={relationTitle}>
                  {record.site === 'youtube' ? (
                    // YouTube：账号的赞/踩状态，读自页面自身（likeStatusEntity），没有投币/收藏。
                    <>
                      <ActionIcon
                        kind="like"
                        on={record.actions.like}
                        label={`喜欢：${record.actions.like ? '已喜欢' : '未喜欢'}`}
                        title={`喜欢：${record.actions.like ? '已喜欢' : '未喜欢'}（读取自 YouTube 页面）`}
                        icon={<YouTubeLikeIcon on={record.actions.like} />}
                      />
                      <ActionIcon
                        kind="dislike"
                        on={Boolean(record.actions.disliked)}
                        label={`不喜欢：${record.actions.disliked ? '已点踩' : '未点踩'}`}
                        title={`不喜欢：${record.actions.disliked ? '已点踩' : '未点踩'}（读取自 YouTube 页面）`}
                        icon={<YouTubeDislikeIcon on={Boolean(record.actions.disliked)} />}
                      />
                    </>
                  ) : (
                    <>
                      <ActionIcon
                        kind="like"
                        on={record.actions.like}
                        label={`点赞：${record.actions.like ? '已点赞' : '未点赞'}`}
                        title={`点赞：${record.actions.like ? '已点赞' : '未点赞'}（读取自 B站）`}
                        icon={<LikeIcon on={record.actions.like} />}
                      />
                      <ActionIcon
                        kind="coin"
                        on={record.actions.coin > 0}
                        label={`投币 ${record.actions.coin} 枚`}
                        count={record.actions.coin || undefined}
                        title={`投币：${record.actions.coin} 枚（读取自 B站）`}
                        icon={<CoinIcon on={record.actions.coin > 0} />}
                      />
                      <ActionIcon
                        kind="favorite"
                        on={record.actions.favorite}
                        label={`收藏：${record.actions.favorite ? '已收藏' : '未收藏'}`}
                        title={`收藏：${record.actions.favorite ? '已收藏' : '未收藏'}（读取自 B站）`}
                        icon={<FavoriteIcon on={record.actions.favorite} />}
                      />
                      <ActionIcon
                        kind="share"
                        on={record.actions.share}
                        label={`分享：${record.actions.share ? '已分享' : '未分享'}`}
                        title={`分享：${record.actions.share ? '已分享' : '未分享'}（B站 不保存分享状态，此为本机记录）`}
                        icon={<ShareIcon on={record.actions.share} />}
                      />
                    </>
                  )}
                </div>
              </div>
              {relationLocal && (
                <p class="signals-note" title={record.relation?.error}>点赞等状态没能从 B站 读到，显示的是本机记录</p>
              )}
              {record.metadataError && !record.owner && <p class="step-error">未能读取标题/UP主：{record.metadataError}</p>}
            </section>

            <section class="card flow" data-state={flow!.state}>
              <div class="flow-head">
                <strong role="status">
                  <span class="swap" key={flow!.headline}>{flow!.headline}</span>
                </strong>
                <ul class="flow-steps" aria-label="各步骤状态">
                  {flow!.steps.map((item) => (
                    <li key={item.step} class={`flow-step ${item.state}`} title={`${item.label}：${FLOW_TEXT[item.state]}`}>
                      <i aria-hidden="true">{FLOW_MARK[item.state]}</i>
                      {item.label}
                      <span class="sr-only">{FLOW_TEXT[item.state]}</span>
                    </li>
                  ))}
                </ul>
              </div>
              {flow!.error && <p class="step-error" title={flow!.error.text}>{flow!.error.text}</p>}
              {settings.notionEnabled && settings.notionMissing && (
                <p class="hint">
                  Notion 还没配置好（{settings.notionMissing}），暂不写入。{' '}
                  <button class="link" onClick={() => void openWorkspace('settings')}>
                    去设置
                  </button>
                </p>
              )}
              {record.analysis && <p class="flow-summary">{record.analysis.summary}</p>}
              <div class="actions">
                {flow!.state === 'done' ? (
                  <button class="primary grow" onClick={() => openViewer(record.key)}>
                    阅读全文
                  </button>
                ) : (
                  <button class={`primary grow ${working ? 'working' : ''}`} disabled={busy !== null || working} onClick={() => void runStep()}>
                    {working ? '整理中…' : flow!.state === 'error' ? '重试' : '整理视频'}
                  </button>
                )}
                <button
                  title="把标题、摘要、字幕和笔记压成一段文字，粘进对话即可"
                  disabled={busy !== null}
                  onClick={() =>
                    act('copy', async () => {
                      await navigator.clipboard.writeText(brief);
                      setToast({ text: '已复制，粘进对话即可', tone: 'ok' });
                    })
                  }
                >
                  复制给 AI
                </button>
              </div>
              <details class="flow-more">
                <summary>更多</summary>
                <div class="flow-more-actions">
                  {record.subtitle && flow!.state !== 'done' && <button onClick={() => openViewer(record.key)}>阅读全文</button>}
                  {record.steps.notion.url && (
                    <button onClick={() => void chrome.tabs.create({ url: record.steps.notion.url! })}>打开 Notion</button>
                  )}
                  {record.subtitle && (
                    <button onClick={() => downloadText(`${record.bvid}.srt`, segmentsToSrt(record.subtitle!.segments), 'application/x-subrip')}>
                      下载字幕
                    </button>
                  )}
                  <button disabled={busy !== null} onClick={() => void runStep('subtitle')}>
                    重新抓字幕
                  </button>
                  {settings.ai && record.subtitle && (
                    <button disabled={busy !== null} title={`${settings.aiProvider} · ${settings.aiModel}`} onClick={() => void runStep('analysis')}>
                      重新生成摘要
                    </button>
                  )}
                  {settings.notion && record.subtitle && (
                    <button disabled={busy !== null} onClick={() => void runStep('notion')}>
                      重新写入 Notion
                    </button>
                  )}
                  {settings.notion && (
                    <button disabled={busy !== null} title="看看这条视频还在不在 Notion 里" onClick={() => void checkLibrary()}>
                      核对 Notion
                    </button>
                  )}
                </div>
                {notionDetails.length > 0 && (
                  <ul class="step-details">
                    {notionDetails.map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>
                )}
              </details>
            </section>

            <section class="card">
              <div class="card-head">
                <span class="card-title">我的笔记</span>
                <span class="card-sub note-status" role="status">
                  {notesStatus === 'saving' ? '保存中…' : notesStatus === 'typing' ? '会自动保存' : noteTotal ? '已保存' : ''}
                </span>
              </div>
              <div class={`note-editor ${noteTotal ? 'filled' : 'empty'}`}>
                <div class="chip-tabs">
                  {(
                    [
                      ['highlights', '印象深刻'],
                      ['questions', '待思考'],
                      ['freeform', '随笔'],
                    ] as const
                  ).map(([key, label]) => (
                    <button class={`chip-tab ${field === key ? 'active' : ''}`} key={key} onClick={() => setField(key)}>
                      {label}
                      {noteCount(key) ? ` ${noteCount(key)}` : ''}
                    </button>
                  ))}
                </div>
                {/* 占位提示覆盖在输入首行，不占独立空间；按当前分类判断，不能用笔记总数。 */}
                {/* 按分类换 key：切换时内容淡入，而不是原地跳字。 */}
                <div class="note-input" key={field}>
                {!noteValue && (
                  <p class="note-hint" aria-hidden="true">
                    <NotesIcon size={13} />
                    {NOTE_PROMPT[field]}
                  </p>
                )}
                <textarea
                  rows={2}
                  aria-label={NOTE_PROMPT[field]}
                  value={noteValue}
                  onInput={(e) => {
                    const value = (e.target as HTMLTextAreaElement).value;
                    editNotes({ ...noteDraft, [field]: value });
                  }}
                  onBlur={() => void flushNotes({ quiet: true })}
                />
                </div>
              </div>
            </section>
          </>
        )}

      </div>

      {note.shown && (
        <div class={`toast ${note.shown.tone} ${note.leaving ? 'leaving' : ''}`} role="status" title="点一下关闭" onClick={() => setToast(null)}>
          {note.shown.text}
        </div>
      )}
    </div>
  );
}
