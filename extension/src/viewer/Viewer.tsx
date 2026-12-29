import { useEffect, useMemo, useState, useRef } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { videoUrlAt } from '../lib/history';
import { draftToNotes, notesToDraft, type NoteDraft } from '../lib/notes';
import { openWorkspace } from '../lib/open-page';
import { agentBrief, recordToAgentJson, recordToMarkdown, sanitizeFilename } from '../lib/export';
import { downloadText } from '../lib/download';
import { sendToBackground } from '../lib/messages';
import { normalizeCoverUrl } from '../lib/media';
import { outlineEntries, outlineLabel, outlineStamp, type OutlineEntry } from '../lib/outline';
import { formatTimestamp, segmentsToSrt } from '../lib/subtitle';
import type { PipelineStep } from '../lib/messages';
import type { VideoRecord } from '../lib/types';

const duration = (seconds?: number): string => {
  if (!seconds) return '';
  const m = Math.floor(seconds / 60);
  return `${m}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
};

const CUES_PAGE = 300;

function Header({ children }: { children?: ComponentChildren }) {
  return (
    <div class="viewer-header">
      <header class="app-header">
        <button class="brand" title="回到知识库" onClick={() => void openWorkspace('library')}>
          <span class="brand-mark" aria-hidden="true" />
          <span class="brand-name">Recall</span>
        </button>
        <div class="header-actions">{children}</div>
      </header>
    </div>
  );
}

/** 把搜索词标出来；不区分大小写，原文照旧显示。 */
function Highlighted({ text, needle }: { text: string; needle: string }) {
  const word = needle.trim();
  const at = word ? text.toLowerCase().indexOf(word.toLowerCase()) : -1;
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <mark>{text.slice(at, at + word.length)}</mark>
      <Highlighted text={text.slice(at + word.length)} needle={word} />
    </>
  );
}

function OutlineLine({ record, entry }: { record: VideoRecord; entry: OutlineEntry }) {
  const label = outlineStamp(entry);
  if (!label || entry.from === undefined) return <>{outlineLabel(entry)}</>;
  return (
    <>
      <a class="outline-ts" href={videoUrlAt(record, entry.from)} target="_blank" rel="noreferrer" title="从这里播放">
        {label}
      </a>
      {entry.text}
    </>
  );
}

export function Viewer() {
  const key = useMemo(() => new URLSearchParams(location.search).get('key') ?? '', []);
  const [record, setRecord] = useState<VideoRecord | null>(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(CUES_PAGE);
  const [busy, setBusy] = useState<PipelineStep | 'notes' | ''>('');
  const [notice, setNotice] = useState('');
  const [draft, setDraft] = useState<NoteDraft | null>(null);
  const draftBase = useRef('');

  async function load() {
    if (!key) {
      setError('地址里缺少 key 参数。请从扩展弹窗或记录页打开本页。');
      return;
    }
    const result = await sendToBackground<VideoRecord>({ type: 'get-record', key });
    if (!result.ok) {
      setError(result.error ?? '读取记录失败');
      return;
    }
    if (!result.data) {
      setError('找不到这条记录（可能已被删除）。');
      return;
    }
    setRecord(result.data);
  }

  useEffect(() => {
    void load();
  }, []);

  // Deep links from the popup: viewer.html?key=…#subtitle / #analysis
  useEffect(() => {
    if (!record || !location.hash) return;
    const target = document.querySelector(location.hash);
    if (target) setTimeout(() => target.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
  }, [Boolean(record)]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 3000);
    return () => clearTimeout(timer);
  }, [notice]);
  // 笔记写到一半关页面时先问一句。
  useEffect(() => {
    if (!draft) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [Boolean(draft)]);

  const segments = record?.subtitle?.segments ?? [];
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return segments;
    return segments.filter((segment) => segment.content.toLowerCase().includes(needle));
  }, [segments, query]);

  async function runStep(step: PipelineStep, failure: string) {
    if (!record) return;
    setBusy(step);
    const result = await sendToBackground({ type: 'sync-now', key: record.key, step });
    setBusy('');
    setError(result.ok ? '' : (result.error ?? failure));
    if (result.ok) await load();
  }

  async function saveNotes() {
    if (!record || !draft) return;
    setBusy('notes');
    const notes = draftToNotes(draft);
    const result = await sendToBackground({ type: 'save-notes', key: record.key, notes, base: draftBase.current });
    setBusy('');
    if (!result.ok) {
      // 草稿留在框里，可以直接再存一次。
      setError(result.error ?? '笔记保存失败，内容还在编辑框里');
      return;
    }
    setError('');
    setDraft(null);
    // 存下来的可能比提交的多（期间有追加），以存储为准。
    await load();
    setNotice('笔记已保存');
  }

  if (error && !record) {
    return (
      <div class="app">
        <Header />
        <div class="content">
          <div class="empty">
            <div class="empty-icon">◎</div>
            <p class="empty-title">无法显示</p>
            <p class="empty-text">{error}</p>
          </div>
        </div>
      </div>
    );
  }

  if (!record) {
    return (
      <div class="app">
        <div class="content">
          <p class="hint">正在读取记录…</p>
        </div>
      </div>
    );
  }

  const subtitle = record.subtitle;
  const analysis = record.analysis;
  const notes = record.userNotes;

  return (
    <div class="app">
      <Header>
        <nav class="viewer-nav" aria-label="本页内容">
          <a href="#analysis">摘要</a>
          <a href="#notes">笔记</a>
          <a href="#subtitle">字幕</a>
        </nav>
      </Header>

      <main class="viewer">
        <section class="viewer-hero">
          <h1 class="viewer-title">{record.title || record.bvid}</h1>
          {normalizeCoverUrl(record.cover) && (
            <img class="viewer-cover" src={normalizeCoverUrl(record.cover)} alt="" referrerpolicy="no-referrer" loading="lazy" />
          )}
          <p class="viewer-meta">
            {[
              record.owner || '未知 UP主',
              record.category,
              duration(record.duration),
              record.pubdate ? new Date(record.pubdate * 1000).toLocaleDateString() : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          <div class="viewer-actions">
            <button
              class="primary"
              onClick={() =>
                void navigator.clipboard.writeText(agentBrief(record)).then(
                  () => setNotice('已复制，粘进对话即可'),
                  () => setError('复制失败，请重试'),
                )
              }
            >
              复制给 AI
            </button>
            <a class="button" href={record.url} target="_blank" rel="noreferrer">
              打开{record.site === 'youtube' ? ' YouTube' : ' B站'}
            </a>
            {record.steps.notion.url && (
              <a class="button" href={record.steps.notion.url} target="_blank" rel="noreferrer">
                打开 Notion
              </a>
            )}
          </div>
        </section>

        {error && (
          <div class="toast bad" role="alert" title="点一下关闭" onClick={() => setError('')}>
            {error}
          </div>
        )}
        {!error && notice && (
          <div class="toast ok" role="status">
            {notice}
          </div>
        )}

        <section class="card viewer-section" id="analysis">
          <div class="viewer-section-head">
            <h2 class="viewer-h2">AI 摘要</h2>
            {!analysis && subtitle && (
              <button class="primary" disabled={Boolean(busy)} onClick={() => void runStep('analysis', '生成摘要失败')}>
                {busy === 'analysis' ? '生成中…' : '生成摘要'}
              </button>
            )}
            {analysis && (
              <div class="actions">
                <button
                  onClick={() =>
                    downloadText(
                      `${sanitizeFilename(record.title)}-摘要.md`,
                      [
                        `# ${record.title}`,
                        '',
                        analysis.summary,
                        '',
                        ...(analysis.outline.length
                          ? [
                              '## 分段提纲',
                              '',
                              ...outlineEntries(analysis.outline, record.subtitle?.segments ?? []).map((entry) => `- ${outlineLabel(entry)}`),
                              '',
                            ]
                          : []),
                        ...(analysis.keyPoints.length ? ['## 关键点', '', ...analysis.keyPoints.map((x) => `- ${x}`), ''] : []),
                      ].join('\n'),
                      'text/markdown',
                    )
                  }
                >
                  下载摘要
                </button>
              </div>
            )}
          </div>
          {analysis ? (
            <>
              <p class="viewer-summary">{analysis.summary}</p>
              {analysis.outline.length > 0 && (
                <>
                  <h3 class="viewer-h3">分段提纲</h3>
                  <ul class="viewer-list">
                    {outlineEntries(analysis.outline, record.subtitle?.segments ?? []).map((entry, index) => (
                      <li key={index}>
                        <OutlineLine record={record} entry={entry} />
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {analysis.keyPoints.length > 0 && (
                <>
                  <h3 class="viewer-h3">关键点</h3>
                  <ul class="viewer-list">
                    {analysis.keyPoints.map((item, index) => (
                      <li key={index}>{item}</li>
                    ))}
                  </ul>
                </>
              )}
              <p class="viewer-sub">
                {analysis.provider} · {analysis.model} · {new Date(analysis.createdAt).toLocaleString()}
                {record.subtitle && analysis.subtitleDigest && analysis.subtitleDigest !== record.subtitle.digest
                  ? ' · ⚠︎ 字幕已更新，摘要可能过期'
                  : ''}
              </p>
            </>
          ) : (
            <p class="hint">{subtitle ? '还没有摘要。需要先在设置里启用 AI 摘要。' : '有了字幕才能生成摘要。'}</p>
          )}
        </section>

        <section class="card viewer-section" id="notes">
          <div class="viewer-section-head">
            <h2 class="viewer-h2">我的笔记</h2>
            {!draft && <button onClick={() => { draftBase.current = notes.freeform; setDraft(notesToDraft(notes)); }}>编辑</button>}
          </div>
          {draft ? (
            <div class="note-form">
              {(
                [
                  ['highlights', '印象深刻（一行一条）'],
                  ['questions', '待思考（一行一条）'],
                  ['freeform', '随笔'],
                ] as const
              ).map(([field, label]) => (
                <label key={field}>
                  {label}
                  <textarea
                    rows={3}
                    value={draft[field]}
                    onInput={(event) => setDraft({ ...draft, [field]: event.currentTarget.value })}
                  />
                </label>
              ))}
              <div class="actions">
                <button class="primary" disabled={busy === 'notes'} onClick={() => void saveNotes()}>
                  {busy === 'notes' ? '保存中…' : '保存笔记'}
                </button>
                <button class="ghost" onClick={() => setDraft(null)}>
                  取消
                </button>
              </div>
            </div>
          ) : notes.highlights.length || notes.questions.length || notes.freeform.trim() ? (
            <>
              {notes.highlights.length > 0 && (
                <>
                  <h3 class="viewer-h3">印象深刻</h3>
                  <ul class="viewer-list">
                    {notes.highlights.map((item, index) => (
                      <li key={index}>{item}</li>
                    ))}
                  </ul>
                </>
              )}
              {notes.questions.length > 0 && (
                <>
                  <h3 class="viewer-h3">待思考</h3>
                  <ul class="viewer-list">
                    {notes.questions.map((item, index) => (
                      <li key={index}>{item}</li>
                    ))}
                  </ul>
                </>
              )}
              {notes.freeform.trim() && (
                <>
                  <h3 class="viewer-h3">随笔</h3>
                  <p class="viewer-summary pre">{notes.freeform}</p>
                </>
              )}
            </>
          ) : (
            <p class="hint">还没有笔记。</p>
          )}
        </section>

        <section class="card viewer-section" id="subtitle">
          <div class="viewer-section-head">
            <h2 class="viewer-h2">字幕</h2>
            <div class="actions">
              {subtitle && <input
                type="search"
                class="viewer-search"
                aria-label="在字幕中搜索"
                placeholder="在字幕中搜索…"
                value={query}
                onInput={(e) => {
                  setQuery((e.target as HTMLInputElement).value);
                  setLimit(CUES_PAGE);
                }}
              />}
              {subtitle ? (
                <>
                  <button
                    onClick={() => downloadText(`${record.bvid}.srt`, segmentsToSrt(subtitle.segments), 'application/x-subrip')}
                  >
                    下载 SRT
                  </button>
                  <button onClick={() => downloadText(`${record.bvid}.txt`, subtitle.plainText)}>下载 TXT</button>
                  <button
                    class="ghost"
                    onClick={() => downloadText(`${sanitizeFilename(record.title)}.md`, recordToMarkdown(record), 'text/markdown')}
                  >
                    Markdown
                  </button>
                  <button
                    class="ghost"
                    onClick={() => downloadText(`${record.bvid}.json`, JSON.stringify(recordToAgentJson(record), null, 2), 'application/json')}
                  >
                    JSON
                  </button>
                </>
              ) : (
                <button class="primary" disabled={Boolean(busy)} onClick={() => void runStep('subtitle', '抓取字幕失败')}>
                  {busy === 'subtitle' ? '抓取中…' : '抓取字幕'}
                </button>
              )}
            </div>
          </div>

          {subtitle ? (
            <>
              <p class="viewer-sub">
                {subtitle.track.label} · 共 {subtitle.segments.length} 段{query ? `，匹配 ${filtered.length} 段` : ''}。点时间从那里开始播放。
              </p>
              {subtitle.warnings.length > 0 && <p class="viewer-warn">注意：{subtitle.warnings.join('；')}</p>}
              <ol class="cues">
                {filtered.slice(0, limit).map((segment, index) => (
                  <li key={index}>
                    <a class="cue-ts" href={videoUrlAt(record, segment.from)} target="_blank" rel="noreferrer">
                      {formatTimestamp(segment.from).slice(0, 8)}
                    </a>
                    <span class="cue-text">
                      <Highlighted text={segment.content} needle={query} />
                    </span>
                  </li>
                ))}
              </ol>
              {filtered.length > limit && (
                <button class="block" onClick={() => setLimit(limit + 1000)}>
                  显示更多（还有 {filtered.length - limit} 段）
                </button>
              )}
              {filtered.length === 0 && <p class="hint">没有匹配「{query}」的字幕。</p>}
              <details class="viewer-tech">
                <summary>字幕来源</summary>
                <p>
                  {subtitle.track.language} · 来源 {subtitle.track.source} · 独立一致读取 {subtitle.observations} 次 ·{' '}
                  {new Date(subtitle.fetchedAt).toLocaleString()} · SHA-256 {subtitle.digest.slice(0, 16)}…
                </p>
              </details>
            </>
          ) : (
            <p class="hint">还没有字幕。</p>
          )}
        </section>
      </main>
    </div>
  );
}
