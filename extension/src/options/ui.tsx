import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';

export interface Question {
  title: string;
  body: string;
  confirm: string;
}

/** 返回用户是否确认；页面其余部分只依赖这个函数，不关心对话框怎么画。 */
export type Ask = (question: Question) => Promise<boolean>;

/**
 * 删除类操作的确认框。用原生 dialog：焦点圈定、Esc 关闭、背景不可点都由浏览器保证。
 * 默认焦点在「取消」，误按回车不会删东西。
 */
export function ConfirmDialog({ question, answer }: { question: Question; answer: (value: boolean) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  // 与渲染同步弹出；等到绘制之后再弹，紧接着按下的 Esc 会落空。
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      class="confirm-dialog"
      aria-labelledby="confirm-title"
      aria-describedby="confirm-body"
      onCancel={(event) => {
        event.preventDefault();
        answer(false);
      }}
      onClick={(event) => {
        // 点在背景上时事件目标是 dialog 本身；内容都包在里面的 div 里。
        if (event.target === event.currentTarget) answer(false);
      }}
    >
      <div>
        <h2 id="confirm-title">{question.title}</h2>
        <p id="confirm-body">{question.body}</p>
        <div class="confirm-actions">
          <button autoFocus onClick={() => answer(false)}>
            取消
          </button>
          <button class="danger-fill" onClick={() => answer(true)}>
            {question.confirm}
          </button>
        </div>
      </div>
    </dialog>
  );
}

/**
 * 行尾的「⋯」菜单。details 自己不会在点别处时收起，列表里会同时摊开好几个；
 * 这里补上：点外面、按 Esc、选中一项后都收起，Esc 还把焦点还给按钮。
 */
export function RowMenu({ label, children }: { label: string; children: ComponentChildren }) {
  const menu = useRef<HTMLDetailsElement>(null);
  const cleanup = useRef<(() => void) | null>(null);
  useEffect(() => () => cleanup.current?.(), []);
  function toggled() {
    cleanup.current?.();
    cleanup.current = null;
    const element = menu.current;
    if (!element?.open) return;
    // 只有打开的菜单才监听整页，几十行列表不会挂几十个监听器。
    const outside = (event: Event) => {
      if (!element.contains(event.target as Node)) element.open = false;
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      element.open = false;
      element.querySelector('summary')?.focus();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    cleanup.current = () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }
  return (
    <details class="row-menu" ref={menu} onToggle={toggled}>
      <summary aria-label={label} title="更多操作">
        ⋯
      </summary>
      <div
        onClick={() => {
          if (menu.current) menu.current.open = false;
        }}
      >
        {children}
      </div>
    </details>
  );
}

/** 长列表滚到底附近自动续上；按钮仍保留，键盘和不支持自动加载时照样能用。 */
export function LoadMore({ remaining, limit, more }: { remaining: number; limit: number; more: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  const latest = useRef(more);
  latest.current = more;
  useEffect(() => {
    if (!button.current) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) latest.current();
      },
      { rootMargin: '600px' },
    );
    observer.observe(button.current);
    return () => observer.disconnect();
    // limit 变化后重新观察：新一批仍没填满屏幕时要能继续加载。
  }, [limit]);
  return (
    <button ref={button} class="load-more" onClick={more}>
      加载更多 · 还有 {remaining.toLocaleString('zh-CN')} 条
    </button>
  );
}

/** 首次读取时的占位行，形状与列表行一致。 */
export function ListSkeleton({ label }: { label: string }) {
  return (
    <div class="list-skeleton" role="status" aria-label={label}>
      {[0, 1, 2, 3].map((row) => (
        <div key={row}>
          <i class="bone cover" />
          <span>
            <i class="bone" style={{ width: `${72 - row * 8}%` }} />
            <i class="bone" style={{ width: '28%' }} />
          </span>
        </div>
      ))}
    </div>
  );
}

/** 封面：加载失败时退回占位图标，不留裂图。 */
export function Cover({ src, children }: { src?: string; children?: ComponentChildren }) {
  return (
    <>
      <span class="cover-placeholder" aria-hidden="true">
        ▶
      </span>
      {src && (
        <img
          src={src}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          onLoad={(event) => event.currentTarget.classList.add('loaded')}
          onError={(event) => {
            event.currentTarget.hidden = true;
          }}
        />
      )}
      {children}
    </>
  );
}
