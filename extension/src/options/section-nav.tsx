import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { smoothScroll } from '../lib/motion';

/**
 * 设置页很长：顶部吸住一排分组名，点一下跳过去，滚动时跟着高亮。
 * 分组直接从页面里读，增删设置项时这里不用改。
 */
export function SectionNav({ children }: { children: ComponentChildren }) {
  const bar = useRef<HTMLDivElement>(null);
  const [names, setNames] = useState<string[]>([]);
  const [active, setActive] = useState(0);
  /** 点过分组后保持高亮：靠近页尾的组滚不到顶部，按位置算会跳到别的组。 */
  const pinned = useRef(false);
  const sections = () => [...(bar.current?.parentElement?.querySelectorAll<HTMLElement>('.settings-section') ?? [])];
  useEffect(() => {
    setNames(sections().map((section) => section.querySelector('h2, :scope > summary')?.textContent?.trim() ?? ''));
    const follow = () => {
      if (pinned.current) return;
      const list = sections();
      const line = (bar.current?.getBoundingClientRect().bottom ?? 0) + 32;
      // 滚到底时最后一组够不到顶部，直接算它。
      const bottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
      const index = bottom && window.scrollY > 0 ? list.length - 1 : list.filter((s) => s.getBoundingClientRect().top <= line).length - 1;
      setActive(Math.max(0, index));
    };
    // 用户自己动了页面，就重新按位置高亮。
    const release = () => {
      pinned.current = false;
    };
    const inputs = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const;
    window.addEventListener('scroll', follow, { passive: true });
    for (const type of inputs) window.addEventListener(type, release, { passive: true });
    return () => {
      window.removeEventListener('scroll', follow);
      for (const type of inputs) window.removeEventListener(type, release);
    };
  }, []);
  function go(index: number) {
    const target = sections()[index];
    if (target instanceof HTMLDetailsElement) target.open = true;
    pinned.current = true;
    setActive(index);
    target?.scrollIntoView({ behavior: smoothScroll(), block: 'start' });
  }
  return (
    <div class="settings-bar" ref={bar}>
      <nav aria-label="设置分组">
        {names.map((name, index) => (
          <button key={name} class={index === active ? 'selected' : ''} aria-current={index === active ? 'true' : undefined} onClick={() => go(index)}>
            {name}
          </button>
        ))}
      </nav>
      {children}
    </div>
  );
}
