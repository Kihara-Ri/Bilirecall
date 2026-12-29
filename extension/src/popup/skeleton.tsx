/** 上次弹窗内容的高度：骨架按它占位，读完数据时窗口不会先缩再撑。 */
const HEIGHT_KEY = 'recall-popup-height';

export function rememberHeight(height: number): void {
  if (height > 0) localStorage.setItem(HEIGHT_KEY, String(Math.min(600, Math.round(height))));
}

const bar = (width: string) => <i class="bone" style={{ width }} />;

/** 形状照着「视频 / 整理进度 / 笔记」三张卡片摆，内容到达时原地换上。 */
export function PopupSkeleton() {
  const remembered = Number(localStorage.getItem(HEIGHT_KEY)) || 0;
  // 减去页头和内边距。
  const height = remembered ? Math.max(0, remembered - 64) : undefined;
  return (
    <div class="skeleton" role="status" aria-busy="true" aria-label="正在读取当前视频" style={height ? { height, overflow: 'hidden' } : undefined}>
      <div class="card">{bar('92%')}{bar('58%')}</div>
      <div class="card">{bar('32%')}{bar('100%')}{bar('96%')}{bar('70%')}<i class="bone block" /></div>
      <div class="card">{bar('24%')}<i class="bone block" /></div>
    </div>
  );
}
