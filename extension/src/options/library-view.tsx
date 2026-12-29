import { useMemo, useState } from 'preact/hooks';
import type { VideoRecord, Settings } from '../lib/types';
import { durationLabel, inLibrary, ownerHomeUrl, ownerLinkTitle, playbackUrl } from '../lib/history';
import { normalizeCoverUrl } from '../lib/media';
import { plannedSteps } from '../lib/pipeline';
import { Cover, LoadMore, RowMenu, type Ask } from './ui';
import { sendToBackground } from '../lib/messages';
import { agentBrief, recordToMarkdown } from '../lib/export';
import { downloadText } from '../lib/download';
import { SiteMark } from '../lib/icons';

type LibraryFilter = 'all' | 'todo' | 'failed' | 'noted';
const PAGE = 40;
const STEP_NAMES = { subtitle: '字幕获取', analysis: '摘要生成', notion: '写入 Notion' } as const;
const failedSteps = (record: VideoRecord) =>
  (['subtitle', 'analysis', 'notion'] as const).filter((step) => record.steps[step].state === 'error');
const hasNotes = ({ userNotes: notes }: VideoRecord): boolean =>
  Boolean(notes.freeform.trim() || notes.highlights.length || notes.questions.length);
const viewerUrl = (record: VideoRecord, hash = ''): string => `viewer.html?key=${encodeURIComponent(record.key)}${hash}`;

/** 切换页面后保留搜索与筛选，刷新即清空。 */
let remembered: { query: string; filter: LibraryFilter } = { query: '', filter: 'all' };

/** 只有收录的视频进入知识库，历史来源和同步技术标签不出现在这里。 */
export function LibraryView({
  records,
  settings,
  refresh,
  notify,
  ask,
  openHistory,
}: {
  records: VideoRecord[];
  settings: Settings;
  refresh: () => Promise<void>;
  notify: (text: string, error?: boolean) => void;
  ask: Ask;
  openHistory: () => void;
}) {
  const [{ query, filter }, setConditions] = useState(remembered);
  const [limit, setLimit] = useState(PAGE);
  /** 正在处理的记录 key；'all' 表示批量。只锁住相关的按钮，其余照常可用。 */
  const [busy, setBusy] = useState('');
  function narrow(patch: Partial<typeof remembered>) {
    remembered = { ...remembered, ...patch };
    setConditions(remembered);
    setLimit(PAGE);
  }
  const groups = useMemo(() => {
    const all = records.filter(inLibrary);
    return {
      all,
      todo: all.filter((record) => plannedSteps(record, settings).length > 0),
      failed: all.filter((record) => failedSteps(record).length > 0),
      noted: all.filter(hasNotes),
    };
  }, [records, settings]);
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return groups[filter];
    return groups[filter].filter((record) =>
      [
        record.title,
        record.owner,
        record.subtitle?.plainText,
        record.analysis?.summary,
        record.userNotes.freeform,
        ...record.userNotes.highlights,
        ...record.userNotes.questions,
      ]
        .join(' ')
        .toLowerCase()
        .includes(needle),
    );
  }, [groups, filter, query]);
  async function run(key?: string) {
    setBusy(key ?? 'all');
    const result = await sendToBackground(key ? { type: 'sync-now', key } : { type: 'sync-all' });
    setBusy('');
    notify(result.ok ? (key ? '处理完成' : '已开始在后台处理，可以离开这个页面') : (result.error ?? '处理失败'), !result.ok);
    await refresh();
  }
  async function remove(record: VideoRecord) {
    const yes = await ask({
      title: '删除本地记录？',
      body: `「${record.title || record.bvid}」的字幕、摘要和笔记会从这台电脑删除，无法恢复。不影响 B站历史和 Notion 页面。`,
      confirm: '删除',
    });
    if (!yes) return;
    const result = await sendToBackground({ type: 'delete-record', key: record.key });
    notify(result.ok ? '本地记录已删除' : (result.error ?? '删除失败'), !result.ok);
    await refresh();
  }
  return (
    <section>
      <div class="page-heading">
        <div>
          <h1>知识库</h1>
          <p class="quiet">值得留下的视频，附字幕、摘要与自己的笔记。</p>
        </div>
        {groups.todo.length > 0 && (
          <button
            disabled={busy === 'all'}
            title={`补全字幕${settings.ai.enabled ? '、摘要' : ''}${settings.notion.enabled ? '并写入 Notion' : ''}`}
            onClick={() => void run()}
          >
            {busy === 'all' ? '正在加入…' : `处理未完成的 ${groups.todo.length} 个`}
          </button>
        )}
      </div>
      {groups.all.length > 0 && (
        <div class="history-toolbar">
          <div class="history-search">
            <input
              type="search"
              aria-label="搜索知识库"
              placeholder="搜索标题、字幕、摘要、笔记（按 / 开始）"
              value={query}
              onInput={(event) => narrow({ query: event.currentTarget.value })}
            />
          </div>
          <div class="history-tools">
            <div class="library-filters" role="group" aria-label="知识库筛选">
              {(
                [
                  ['all', '全部'],
                  ['todo', '未完成'],
                  ['failed', '出错'],
                  ['noted', '有笔记'],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  aria-pressed={filter === value}
                  class={filter === value ? 'selected' : ''}
                  onClick={() => narrow({ filter: value })}
                >
                  {label} <span class="filter-count">{groups[value].length}</span>
                </button>
              ))}
            </div>
            {query && <span class="history-total">找到 {visible.length.toLocaleString('zh-CN')} 条</span>}
          </div>
        </div>
      )}
      <ul class="library-list">
        {visible.slice(0, limit).map((record) => {
          const working = busy === record.key;
          const failed = failedSteps(record);
          const home = ownerHomeUrl(record);
          return (
            <li key={record.key}>
              <a class="video-cover" href={playbackUrl(record)} target="_blank" rel="noreferrer" aria-label={`播放原视频：${record.title}`} title="播放原视频">
                <Cover src={normalizeCoverUrl(record.cover)}>
                  {Boolean(record.duration) && <span class="video-duration">{durationLabel(record.duration ?? 0)}</span>}
                </Cover>
              </a>
              <div class="library-info">
                <a class="video-title" href={viewerUrl(record)} target="_blank" rel="noreferrer">
                  {record.title || record.bvid}
                </a>
                <p class="library-meta">
                  <SiteMark site={record.site ?? 'bilibili'} size={13} />
                  {home ? (
                    <a class="owner-link" data-site={record.site} href={home} target="_blank" rel="noreferrer" title={ownerLinkTitle(record)}>
                      {record.owner}
                    </a>
                  ) : (
                    <span>{record.owner}</span>
                  )}
                  {record.subtitle && <span class="state-tag">字幕</span>}
                  {record.analysis && <span class="state-tag">摘要</span>}
                  {hasNotes(record) && <span class="state-tag">笔记</span>}
                  {record.steps.notion.state === 'ok' && <span class="state-tag">Notion</span>}
                  {!record.subtitle && !failed.length && <span class="state-tag missing">尚无字幕</span>}
                </p>
                {record.analysis && <p class="library-summary">{record.analysis.summary}</p>}
                {failed.length > 0 && (
                  <div class="library-failure">
                    <span>{failed.map((step) => STEP_NAMES[step]).join('、')}失败</span>
                    <button class="text-button" disabled={working} onClick={() => void run(record.key)}>
                      {working ? '处理中…' : '重试'}
                    </button>
                    <details>
                      <summary>原因</summary>
                      {failed.map((step) => (
                        <p key={step}>{record.steps[step].error}</p>
                      ))}
                    </details>
                  </div>
                )}
              </div>
              <div class="row-actions">
                <RowMenu label={`知识库操作：${record.title}`}>
                  <button
                    onClick={() =>
                      void navigator.clipboard.writeText(agentBrief(record)).then(
                        () => notify('已复制给 AI'),
                        () => notify('复制失败，请重试', true),
                      )
                    }
                  >
                    复制给 AI
                  </button>
                  <button onClick={() => downloadText(`${record.bvid}.md`, recordToMarkdown(record), 'text/markdown')}>
                    导出 Markdown
                  </button>
                  <button disabled={Boolean(busy)} onClick={() => void run(record.key)}>
                    重新检查并补全
                  </button>
                  <button class="danger" onClick={() => void remove(record)}>
                    删除本地记录
                  </button>
                </RowMenu>
              </div>
            </li>
          );
        })}
      </ul>
      {!visible.length && (
        <div class="empty">
          <h2>{groups.all.length ? '没有找到相关内容' : '知识库还是空的'}</h2>
          {groups.all.length ? (
            <>
              <p>换个关键词，或者看看全部收录。</p>
              <button onClick={() => narrow({ query: '', filter: 'all' })}>显示全部</button>
            </>
          ) : (
            <>
              <p>在历史记录里点「收录」，或在视频页点赞、投币、收藏、分享，视频就会出现在这里。</p>
              <button class="primary" onClick={openHistory}>
                去历史记录挑选
              </button>
            </>
          )}
        </div>
      )}
      {visible.length > limit && (
        <LoadMore remaining={visible.length - limit} limit={limit} more={() => setLimit((value) => value + PAGE)} />
      )}
    </section>
  );
}
