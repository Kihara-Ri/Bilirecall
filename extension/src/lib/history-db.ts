import { normalizeCoverUrl } from './media';

/**
 * 完整观看历史库（IndexedDB）。
 *
 * 为什么不放进 chrome.storage 的 VideoRecord：那边每条都带字幕 / 摘要 / 笔记，写一条就要重写整份索引，
 * 上万条历史会越写越慢；而且它的身份是 BV+cid，装不下直播、专栏、番剧、课程。
 * IndexedDB 由 service worker 与扩展页面同源共享，页面可以直接读，不受 sendMessage 64MB 上限约束。
 *
 * 三张表沿用「Bilibili 无限历史记录」的语义，备份可以双向互通：
 *  - items：每个内容的最近一次状态；
 *  - events：每个观察到的 (内容, view_at)，时间不改，用来回答「看过几次」；
 *  - tombstones：用户删除过的边界，防止迟到的分页或旧备份把它复活。
 */
export const HISTORY_BUSINESSES = ['archive', 'pgc', 'live', 'article', 'article-list', 'cheese'] as const;
export type HistoryBusiness = (typeof HISTORY_BUSINESSES)[number];

export interface HistoryItem {
  /** B站 的 history.oid：视频是 aid，直播是房间号，专栏是 cv 号。 */
  id: number;
  business: HistoryBusiness;
  bvid: string;
  cid: number;
  title: string;
  tag_name: string;
  cover: string;
  /** 秒级时间戳，与 B站 接口一致。 */
  view_at: number;
  uri: string;
  author_name: string;
  author_mid: number;
  /** 最近播放位置（秒）；-1 表示已看完。 */
  progress: number;
  duration: number;
  is_fav: boolean;
}
export interface StoredItem extends HistoryItem {
  content_key: string;
}
export interface HistoryEvent extends HistoryItem {
  event_id: string;
  content_key: string;
  /** 本机第一次观察到这次观看的时间（毫秒）。 */
  observed_at: number;
  schema_version: 1;
}
export interface HistoryTombstone {
  tombstone_id: string;
  scope: 'event' | 'content';
  content_key: string;
  event_id?: string;
  /** scope=content 时，view_at 不晚于它的都算已删除；之后重新观看会正常出现。 */
  deleted_through_view_at: number;
  deleted_at: number;
  source: 'extension-ui' | 'import';
}
export interface HistoryBackup {
  items: HistoryItem[];
  events: HistoryEvent[];
  tombstones: HistoryTombstone[];
}
export interface MergeResult {
  newItems: number;
  newEvents: number;
  /** 命中删除标记而没有写入的条数。 */
  skipped: number;
}

export const contentKeyOf = (item: Pick<HistoryItem, 'business' | 'id'>): string => `${item.business}:${item.id}`;
export const eventIdOf = (item: Pick<HistoryItem, 'business' | 'id' | 'view_at'>): string =>
  `${contentKeyOf(item)}:${item.view_at}`;

const text = (value: unknown, max = 2000): string => (typeof value === 'string' ? value.slice(0, max) : '');
const integer = (value: unknown): number => {
  const number = Math.trunc(Number(value ?? 0));
  return Number.isSafeInteger(number) ? number : 0;
};

/** 链接会渲染成可点击的 <a>：备份文件是外部输入，只放行 B站 自家域名，其余一律丢弃。 */
function safeUri(value: unknown): string {
  try {
    const url = new URL(text(value));
    if (!/(^|\.)bilibili\.com$/i.test(url.hostname)) return '';
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
    url.protocol = 'https:';
    return url.href;
  } catch {
    return '';
  }
}

/** 校验并规整一条平铺的历史（备份文件里的形状）；缺少身份或时间的返回 null。 */
export function normalizeItem(raw: unknown): HistoryItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const id = integer(value.id);
  const view = integer(value.view_at);
  const business = value.business as HistoryBusiness;
  // 上限约为公元 5138 年：挡住误填成毫秒的时间戳，否则它会永远排在最前。
  if (id <= 0 || view <= 0 || view > 1e11 || !HISTORY_BUSINESSES.includes(business)) return null;
  const bvid = text(value.bvid, 32);
  return {
    id,
    business,
    bvid: /^BV[A-Za-z0-9]+$/.test(bvid) ? bvid : '',
    cid: Math.max(0, integer(value.cid)),
    title: text(value.title),
    tag_name: text(value.tag_name, 200),
    cover: normalizeCoverUrl(text(value.cover)),
    view_at: view,
    uri: safeUri(value.uri),
    author_name: text(value.author_name, 200),
    author_mid: Math.max(0, integer(value.author_mid)),
    progress: Math.max(-1, integer(value.progress)),
    duration: Math.max(0, integer(value.duration)),
    is_fav: value.is_fav === true || value.is_fav === 1,
  };
}

/** `/x/web-interface/history/cursor` 的条目：身份嵌在 history 里，专栏的封面在 covers 数组里。 */
export function fromCursorEntry(raw: any): HistoryItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const identity = raw.history ?? {};
  return normalizeItem({
    ...raw,
    id: identity.oid,
    business: identity.business,
    bvid: identity.bvid,
    cid: identity.cid,
    title: raw.title || raw.long_title || raw.show_title,
    cover: raw.cover || raw.covers?.[0],
  });
}

/** 本机播放时，同一内容至少隔这么久才新增一条事件；短于 30 分钟的合并间隔，长视频仍会连成一次观看。 */
export const LOCAL_EVENT_SECONDS = 10 * 60;

const DB_NAME = 'recall-history';
const DB_VERSION = 1;
const STORES = ['items', 'events', 'tombstones'] as const;

const request = <T>(req: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
const finished = (tx: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('历史写入被中止'));
  });

function blocks(item: HistoryItem, content?: HistoryTombstone, event?: HistoryTombstone): boolean {
  return Boolean(event) || Boolean(content && item.view_at <= content.deleted_through_view_at);
}

export class HistoryDb {
  private opening?: Promise<IDBDatabase>;
  constructor(
    private readonly factory: () => IDBFactory = () => indexedDB,
    private readonly name = DB_NAME,
  ) {}

  private open(): Promise<IDBDatabase> {
    this.opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = this.factory().open(this.name, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('items', { keyPath: 'content_key' });
        db.createObjectStore('events', { keyPath: 'event_id' }).createIndex('content_key', 'content_key');
        db.createObjectStore('tombstones', { keyPath: 'tombstone_id' });
      };
      req.onsuccess = () => {
        const db = req.result;
        // 后台与页面各持一个连接：将来升级时主动让路，否则新版本会一直卡在 blocked。
        db.onversionchange = () => {
          db.close();
          this.opening = undefined;
        };
        db.onclose = () => {
          this.opening = undefined;
        };
        resolve(db);
      };
      req.onerror = () => reject(req.error);
    }).catch((error) => {
      this.opening = undefined;
      throw error;
    });
    return this.opening;
  }

  /**
   * 合并一批观看。幂等：同一 (内容, view_at) 重放多少次都只有一条事件；
   * items 只被更新的观看覆盖，旧备份不会把最近进度改回去。
   */
  async merge(items: HistoryItem[], observedAt: Map<string, number> = new Map(), now = Date.now()): Promise<MergeResult> {
    const result: MergeResult = { newItems: 0, newEvents: 0, skipped: 0 };
    if (!items.length) return result;
    const tx = (await this.open()).transaction(STORES, 'readwrite');
    const done = finished(tx);
    const itemStore = tx.objectStore('items');
    const eventStore = tx.objectStore('events');
    const tombstoneStore = tx.objectStore('tombstones');
    // 同一批里可能有同一内容的多次观看，按时间顺序处理才能让 items 停在最新一条。
    const ordered = [...items].sort((a, b) => a.view_at - b.view_at);
    // 一次性发出所有读请求；逐条 await 在两万条时会慢一个数量级。
    const contents = new Map<string, StoredItem | undefined>();
    const dropped = new Map<string, HistoryTombstone | undefined>();
    const keys = [...new Set(ordered.map(contentKeyOf))];
    const [known, contentMarks, eventKeys, eventMarks] = await Promise.all([
      Promise.all(keys.map((key) => request<StoredItem | undefined>(itemStore.get(key)))),
      Promise.all(keys.map((key) => request<HistoryTombstone | undefined>(tombstoneStore.get(`content:${key}`)))),
      Promise.all(ordered.map((item) => request(eventStore.getKey(eventIdOf(item))))),
      Promise.all(ordered.map((item) => request<HistoryTombstone | undefined>(tombstoneStore.get(`event:${eventIdOf(item)}`)))),
    ]);
    keys.forEach((key, i) => {
      contents.set(key, known[i]);
      dropped.set(key, contentMarks[i]);
    });
    const written = new Set<string>();
    ordered.forEach((item, i) => {
      const key = contentKeyOf(item);
      const id = eventIdOf(item);
      if (blocks(item, dropped.get(key), eventMarks[i])) {
        result.skipped += 1;
        return;
      }
      if (eventKeys[i] === undefined && !written.has(id)) {
        written.add(id);
        result.newEvents += 1;
        eventStore.put({
          ...item,
          event_id: id,
          content_key: key,
          observed_at: observedAt.get(id) ?? now,
          schema_version: 1,
        } satisfies HistoryEvent);
      }
      const current = contents.get(key);
      if (!current) result.newItems += 1;
      if (!current || item.view_at >= current.view_at) {
        const next: StoredItem = {
          ...item,
          // B站 偶尔缺字段：空值不覆盖已有的好数据。
          title: item.title || current?.title || '',
          cover: item.cover || current?.cover || '',
          uri: item.uri || current?.uri || '',
          tag_name: item.tag_name || current?.tag_name || '',
          author_name: item.author_name || current?.author_name || '',
          author_mid: item.author_mid || current?.author_mid || 0,
          duration: item.duration || current?.duration || 0,
          content_key: key,
        };
        contents.set(key, next);
        itemStore.put(next);
      }
    });
    await done;
    return result;
  }

  /**
   * 记录一次本机播放。播放页每 10 秒上报一次，逐条存会把一次观看变成几百条事件，
   * 所以 LOCAL_EVENT_SECONDS 内只更新进度，并补上刚打开页面时还没拿到的标题等信息。
   */
  async observe(item: HistoryItem): Promise<void> {
    const tx = (await this.open()).transaction(['items', 'events'], 'readwrite');
    const done = finished(tx);
    const itemStore = tx.objectStore('items');
    const eventStore = tx.objectStore('events');
    const current = await request<StoredItem | undefined>(itemStore.get(contentKeyOf(item)));
    const recent = current && item.view_at - current.view_at < LOCAL_EVENT_SECONDS;
    if (current && recent && item.view_at >= current.view_at) {
      const patch = {
        progress: item.progress,
        title: current.title || item.title,
        cover: current.cover || item.cover,
        tag_name: current.tag_name || item.tag_name,
        author_name: current.author_name || item.author_name,
        author_mid: current.author_mid || item.author_mid,
        duration: current.duration || item.duration,
      };
      const event = await request<HistoryEvent | undefined>(eventStore.get(eventIdOf(current)));
      itemStore.put({ ...current, ...patch });
      if (event) eventStore.put({ ...event, ...patch });
    }
    await done;
    if (!recent) await this.merge([item]);
  }

  async items(): Promise<StoredItem[]> {
    return request((await this.open()).transaction('items').objectStore('items').getAll());
  }

  async item(key: string): Promise<StoredItem | undefined> {
    return request((await this.open()).transaction('items').objectStore('items').get(key));
  }

  async events(): Promise<HistoryEvent[]> {
    return request((await this.open()).transaction('events').objectStore('events').getAll());
  }

  /** 导出用：三张表在同一个只读事务里取，避免同步中途导出一份前后不一致的备份。 */
  async backup(): Promise<HistoryBackup> {
    const tx = (await this.open()).transaction(STORES);
    const [items, events, tombstones] = await Promise.all([
      request<StoredItem[]>(tx.objectStore('items').getAll()),
      request<HistoryEvent[]>(tx.objectStore('events').getAll()),
      request<HistoryTombstone[]>(tx.objectStore('tombstones').getAll()),
    ]);
    return { items: items.map(({ content_key: _key, ...item }) => item), events, tombstones };
  }

  async counts(): Promise<{ items: number; events: number }> {
    const tx = (await this.open()).transaction(['items', 'events']);
    const [items, events] = await Promise.all([
      request(tx.objectStore('items').count()),
      request(tx.objectStore('events').count()),
    ]);
    return { items, events };
  }

  /** 应用删除标记：同时用于界面删除和导入备份里带来的标记。 */
  async applyTombstones(marks: HistoryTombstone[]): Promise<void> {
    if (!marks.length) return;
    const tx = (await this.open()).transaction(STORES, 'readwrite');
    const done = finished(tx);
    const itemStore = tx.objectStore('items');
    const eventStore = tx.objectStore('events');
    const tombstoneStore = tx.objectStore('tombstones');
    for (const mark of marks) {
      const previous = await request<HistoryTombstone | undefined>(tombstoneStore.get(mark.tombstone_id));
      // 边界只能前进：导入一份旧标记不能让后来删掉的观看复活。
      if (!previous || previous.deleted_through_view_at < mark.deleted_through_view_at) tombstoneStore.put(mark);
      const events = await request<HistoryEvent[]>(eventStore.index('content_key').getAll(mark.content_key));
      const gone = (event: HistoryEvent) =>
        mark.scope === 'event' ? event.event_id === mark.event_id : event.view_at <= mark.deleted_through_view_at;
      for (const event of events) if (gone(event)) eventStore.delete(event.event_id);
      const item = await request<StoredItem | undefined>(itemStore.get(mark.content_key));
      if (!item) continue;
      const itemGone = mark.scope === 'event' ? eventIdOf(item) === mark.event_id : item.view_at <= mark.deleted_through_view_at;
      if (!itemGone) continue;
      // 删掉的是最近一次：退回到剩下的最近一次观看，没有剩余才整条移除。
      const latest = events.filter((event) => !gone(event)).sort((a, b) => b.view_at - a.view_at)[0];
      if (latest) {
        const { event_id: _id, observed_at: _at, schema_version: _version, ...rest } = latest;
        itemStore.put(rest satisfies StoredItem);
      } else itemStore.delete(mark.content_key);
    }
    await done;
  }

  /** 删除某个内容截至目前的全部观看。through（秒）：本机已知的更晚观看时间，免得稍后同步到的同一次观看又把它带回来。 */
  async removeContent(key: string, now = Date.now(), through = 0): Promise<boolean> {
    const item = await this.item(key);
    if (!item) return false;
    await this.applyTombstones([
      {
        tombstone_id: `content:${key}`,
        scope: 'content',
        content_key: key,
        deleted_through_view_at: Math.max(item.view_at, through),
        deleted_at: now,
        source: 'extension-ui',
      },
    ]);
    return true;
  }

  /** 删除若干次观看（界面上的「一次观看」可能由多次进度更新合并而成）。 */
  async removeEvents(events: Array<Pick<HistoryEvent, 'event_id' | 'content_key' | 'view_at'>>, now = Date.now()): Promise<void> {
    await this.applyTombstones(
      events.map((event) => ({
        tombstone_id: `event:${event.event_id}`,
        scope: 'event' as const,
        content_key: event.content_key,
        event_id: event.event_id,
        deleted_through_view_at: event.view_at,
        deleted_at: now,
        source: 'extension-ui' as const,
      })),
    );
  }
}
