import { useEffect, useRef, useState } from 'preact/hooks';
import { sendToBackground } from '../lib/messages';
import { HistoryDb } from '../lib/history-db';
import { deepMerge } from '../lib/store';
import type { DeepPartial, Settings, VideoRecord } from '../lib/types';
import { HistoryView } from './history-view';
import { LibraryView } from './library-view';
import { SettingsView } from './settings-view';
import { ConfirmDialog, ListSkeleton, type Question } from './ui';
import { SectionNav } from './section-nav';
import { useLeaving } from '../lib/motion';
import { tabFromHash, type WorkspaceTab as Tab } from '../lib/open-page';
import { GearIcon, HistoryIcon, LibraryIcon } from '../lib/icons';

/** 页面与后台同源，直接读历史库；上万条记录不必经过消息通道搬运。 */
const historyDb = new HistoryDb();

const labels: Record<Tab, string> = { history: '历史记录', library: '知识库', settings: '设置' };
const icons = { history: HistoryIcon, library: LibraryIcon, settings: GearIcon };

/** 三个任务入口共享本地数据，设置反馈只在后台确认写入后显示成功。 */
export function Options() {
  const [tab, setTab] = useState<Tab>(() => tabFromHash(location.hash));
  const [settings, setSettings] = useState<Settings | null>(null);
  const [records, setRecords] = useState<VideoRecord[]>([]);
  const [localLoaded, setLocalLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [toast, setToast] = useState<{ text: string; error: boolean } | null>(null);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const pending = useRef<Promise<unknown>>(Promise.resolve());
  const revision = useRef(0);
  const current = useRef<Settings | null>(null);
  const [question, setQuestion] = useState<{ value: Question; resolve: (yes: boolean) => void } | null>(null);
  const ask = (value: Question) => new Promise<boolean>((resolve) => setQuestion({ value, resolve }));
  const note = useLeaving(toast);
  function open(value: Tab) {
    // 页面写进地址：刷新后还在原处，浏览器的前进 / 后退也能用。
    if (tabFromHash(location.hash) !== value) location.hash = value;
    setTab(value);
    window.scrollTo(0, 0);
  }
  function notify(text: string, error = false) {
    setToast({ text, error });
  }
  async function refresh() {
    const result = await sendToBackground<VideoRecord[]>({ type: 'list-records' });
    if (result.ok && Array.isArray(result.data)) setRecords(result.data);
    else setLoadError(result.error ?? '读取本地记录失败');
    setLocalLoaded(true);
  }
  async function load() {
    setLoadError('');
    const recordsReady = refresh();
    const result = await sendToBackground<Settings>({ type: 'get-settings' });
    if (result.ok && result.data) {
      current.current = result.data;
      setSettings(result.data);
    } else setLoadError(result.error ?? '读取设置失败');
    await recordsReady;
  }
  useEffect(() => {
    void load();
  }, []);
  useEffect(() => {
    const follow = () => setTab(tabFromHash(location.hash));
    // 「/」直达搜索框；正在输入时不抢键。
    const shortcut = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey || target.matches('input, textarea, select')) return;
      const search = document.querySelector<HTMLInputElement>('.workspace-main input[type=search]');
      if (!search) return;
      event.preventDefault();
      search.focus();
    };
    window.addEventListener('hashchange', follow);
    window.addEventListener('keydown', shortcut);
    return () => {
      window.removeEventListener('hashchange', follow);
      window.removeEventListener('keydown', shortcut);
    };
  }, []);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), toast.error ? 8000 : 3500);
    return () => clearTimeout(timer);
  }, [toast]);
  /** 返回这次修改是否已写入；多数调用方只看页面上的保存状态，不用等它。 */
  function patch(value: DeepPartial<Settings>): Promise<boolean> {
    if (!current.current) return Promise.resolve(false);
    const next = deepMerge(current.current, value);
    current.current = next;
    setSettings(next);
    setSaveState('saving');
    const version = ++revision.current;
    // 按顺序保存当前快照，后续输入也能补救前一次失败；旧响应不会覆盖新输入。
    const saving = pending.current.then(async () => {
      const result = await sendToBackground<Settings>({ type: 'save-settings', patch: next });
      const ok = Boolean(result.ok && result.data);
      if (version !== revision.current) return ok;
      setSaveState(result.ok && result.data ? 'saved' : 'error');
      if (!result.ok || !result.data) notify(result.error ?? '保存失败，修改仍保留在页面中', true);
      else setToast(null);
      return ok;
    });
    pending.current = saving.then(() => undefined);
    return saving;
  }
  return (
    <div class="workspace">
      <aside class="workspace-nav">
        <div class="workspace-brand">
          <span class="brand-mark" aria-hidden="true" />
          Recall
        </div>
        <nav aria-label="主导航">
          {(['history', 'library', 'settings'] as const).map((value) => {
            const Icon = icons[value];
            return (
            <button
              key={value}
              aria-current={tab === value ? 'page' : undefined}
              class={tab === value ? 'active' : ''}
              onClick={() => open(value)}
            >
              <Icon size={18} />
              {labels[value]}
            </button>
            );
          })}
        </nav>
        <span class="nav-footnote">留住值得再看的内容</span>
      </aside>
      <main class="workspace-main">
        {loadError && (
          <div class="inline-error" role="alert">
            {loadError} <button onClick={() => void load()}>重试</button>
          </div>
        )}
        {/* 按页面换 key：切换时整页重新进场。 */}
        <div class="page" key={tab}>
          {tab === 'history' && !localLoaded && <ListSkeleton label="正在读取本地历史" />}
          {tab === 'history' && localLoaded && <HistoryView db={historyDb} records={records} refresh={refresh} notify={notify} ask={ask} />}
          {tab === 'library' && settings && (
            <LibraryView records={records} settings={settings} refresh={refresh} notify={notify} ask={ask} openHistory={() => open('history')} />
          )}
          {tab === 'settings' && settings && (
            <div class="settings-page">
              <div class="page-heading">
              <h1>设置</h1>
            </div>
            <SectionNav>
              <div class={`save-status ${saveState}`} role="status">
                  {saveState === 'saving'
                    ? '正在保存…'
                    : saveState === 'saved'
                      ? '已保存'
                      : saveState === 'error'
                        ? '保存失败'
                        : '修改会自动保存'}
                  {saveState === 'error' && (
                    <button onClick={() => current.current && patch(current.current)}>重试保存</button>
                  )}
                </div>
              </SectionNav>
              <SettingsView db={historyDb} records={records} refresh={refresh} settings={settings} patch={patch} notify={notify} openHistory={() => open('history')} />
            </div>
          )}
          {tab !== 'history' && !settings && !loadError && <ListSkeleton label="正在加载" />}
        </div>
      </main>
      {question && (
        <ConfirmDialog
          question={question.value}
          answer={(yes) => {
            question.resolve(yes);
            setQuestion(null);
          }}
        />
      )}
      {note.shown && (
        <div class={`workspace-toast ${note.shown.error ? 'error' : ''} ${note.leaving ? 'leaving' : ''}`} role={note.shown.error ? 'alert' : 'status'}>
          <span>{note.shown.text}</span>
          <button aria-label="关闭提示" onClick={() => setToast(null)}>
            ×
          </button>
        </div>
      )}
    </div>
  );
}
