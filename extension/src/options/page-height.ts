/** 内容增减时让外框高度平滑跟随；拖动窗口时直接跟随，不做动画。移植自 Subtext。 */
export function followPageHeight(frame: HTMLElement): () => void {
  const content = frame.firstElementChild;
  if (!content) return () => undefined;
  let previousWidth = -1;
  let previousHeight = -1;
  let previousViewport = -1;
  const observer = new ResizeObserver(() => {
    const { width, height } = content.getBoundingClientRect();
    if (height === previousHeight && width === previousWidth) return;
    const resized = width !== previousWidth || window.innerWidth !== previousViewport;
    if (resized) frame.classList.remove('height-ready');
    frame.style.height = `${height}px`;
    if (resized) {
      // 先让这次尺寸落定，再为下一次内容变化打开过渡。
      frame.getBoundingClientRect();
      frame.classList.add('height-ready');
    }
    previousWidth = width;
    previousHeight = height;
    previousViewport = window.innerWidth;
  });
  observer.observe(content);
  return () => observer.disconnect();
}
