import { useEffect, useState } from 'preact/hooks';

/** 与 styles.css 里的退场时长一致。 */
export const LEAVE_MS = 160;

/**
 * 值被清空后再保留一小会儿，让退场动画放得完。
 * 用定时器而不是 animationend：用户关掉动效时不会有这个事件，元素就永远摘不掉了。
 */
export function useLeaving<T>(value: T | null): { shown: T | null; leaving: boolean } {
  const [kept, setKept] = useState<T | null>(value);
  useEffect(() => {
    if (value !== null) {
      setKept(() => value);
      return;
    }
    const timer = setTimeout(() => setKept(null), LEAVE_MS);
    return () => clearTimeout(timer);
  }, [value]);
  return { shown: value ?? kept, leaving: value === null && kept !== null };
}

export const smoothScroll = (): ScrollBehavior => (matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');
