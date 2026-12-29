import type { BiliClient, BiliListVideo, HistoryCursor, ListPage } from './bili';
import { ApiError } from './errors';
import type { HistoryDb } from './history-db';
import { activityAt } from './archive';
import type { YouTubeClient, YouTubeHistoryVideo } from './youtube';
import { applyArchiveItem, applyYouTubeHistoryItem } from './archive';
import { inLibrary } from './history';
import { newRecord, type KeyValueStore, type Repository } from './store';
import type { ActionState } from './types';

export const HISTORY_JOB_KEY = 'history-sync-job';
/** 两轮同步的最小间隔；失败的任务过了同一个窗口就自动续跑，不需要人工重试。 */
export const SYNC_INTERVAL_MS = 300_000;
/** 互动状态（赞/币/藏）的刷新周期：每次同步只补查比这更旧的记录，避免整库重刷拖慢历史对齐。 */
export const RELATION_STALE_MS = 6 * 60 * 60 * 1000;
/** 只刷新最近看过的旧记录：更早的互动几乎不会再变，整库重刷会拖上几小时并招来风控。 */
export const RELATION_ACTIVE_MS = 30 * 24 * 60 * 60 * 1000;
/** 每轮最多补查多少条互动，剩下的留给下一轮，保证历史始终能按时对齐。 */
export const RELATION_BATCH = 200;
/** 点赞与收藏列表要逐页走完，几小时一次足够；历史本身仍是每 5 分钟一次。 */
export const LISTS_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** 上次完整同步到的最新观看时间，按账号记录。 */
export const WATERMARK_KEY = 'history-watermark';
/** 视频已删除 / 不可见 / 审核中：跳过这一条，不能让一个失效收藏卡住整个收藏夹。 */
const GONE_CODES = new Set([-404, 62002, 62004, 62012]);
/** 每轮同步最多拉多少页 YouTube 历史（feed 首页 + browse 续页），防止首装一次拖回几千条。 */
export const YOUTUBE_HISTORY_MAX_PAGES = 3;
type Phase = 'yt-history' | 'history' | 'likes' | 'favorites' | 'relations' | 'done';
export interface HistorySyncStatus {
  state: 'idle' | 'running' | 'error' | 'done';
  phase: Phase;
  count: number;
  lastCompletedAt: number;
  error?: string;
  warnings: string[];
  /** 上次成功之后第一次失败的时刻与最近的原因。重试期间保留（那时 error 已清空），成功后清除。 */
  failing?: { since: number; error: string };
}
interface Job extends HistorySyncStatus {
  mid: number;
  cursor?: HistoryCursor;
  page: number;
  folders?: number[];
  folder: number;
  relationKeys?: string[];
  relationIndex: number;
  /** YouTube 历史续页游标与已拉页数。 */
  ytContinuation?: string;
  ytPages: number;
  startedAt: number;
  /** 本轮见到的最新观看时间（秒）；历史阶段走完才写成水位。 */
  newestViewAt?: number;
  /** 点赞 / 收藏列表上次走完的时间。 */
  listsAt?: number;
  forced?: boolean;
  /** 上次失败的时刻，与 lastCompletedAt 共同决定自动重试的退避窗口。 */
  failedAt?: number;
}
type Client = Pick<BiliClient, 'nav' | 'historyPage' | 'likedPage' | 'favoriteFolders' | 'favoritePage' | 'view'>;
type YouTubePages = Pick<YouTubeClient, 'historyPage'>;
interface RelationSnapshot extends Pick<ActionState, 'like' | 'coin' | 'favorite'> {
  fetchedAt: number;
  warnings: string[];
}
const initial = (): Job => ({
  state: 'idle',
  // YouTube 历史不需要 B站 登录态，放在最前面：只看 YouTube 的用户也能用历史同步。
  phase: 'yt-history',
  count: 0,
  lastCompletedAt: 0,
  warnings: [],
  mid: 0,
  page: 1,
  folder: 0,
  relationIndex: 0,
  ytPages: 0,
  startedAt: 0,
});

/** 每次 tick 只处理一页或少量互动。进度存在 storage；SW 休眠后 alarm 可以安全重放当前页。 */
export class HistorySync {
  private serial: Promise<unknown> = Promise.resolve();
  /** BV → 记录 key。每页都整库重读一次在大归档里是主要开销；SW 重启或新一轮开始时重建。 */
  private keysByBvid?: Map<string, string>;
  constructor(
    private readonly store: KeyValueStore,
    private readonly repo: Repository,
    private readonly client: Client,
    private readonly relation: (bvid: string, aid: number) => Promise<RelationSnapshot>,
    private readonly lock: <T>(key: string, fn: () => Promise<T>) => Promise<T> = (_key, fn) => fn(),
    private readonly youtube?: YouTubePages,
    private readonly db?: Pick<HistoryDb, 'merge'>,
  ) {}

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.serial.then(fn, fn);
    this.serial = next.catch(() => undefined);
    return next;
  }
  private async job(): Promise<Job> {
    return ((await this.store.get([HISTORY_JOB_KEY]))[HISTORY_JOB_KEY] as Job) ?? initial();
  }
  private async save(job: Job): Promise<void> {
    await this.store.set({ [HISTORY_JOB_KEY]: job });
  }
  async status(): Promise<HistorySyncStatus> {
    return this.job();
  }

  /** UI 请求只入队并立即返回，不能把长任务绑在 sendMessage 通道上。 */
  async start(force = false): Promise<HistorySyncStatus> {
    return this.exclusive(async () => {
      const previous = await this.job();
      if (previous.state === 'running') return previous;
      // 完成与失败共用同一个节流窗口：错误不再永久停摆，到期由周期闹钟自动续跑（保留游标）。
      const settledAt = Math.max(previous.lastCompletedAt, previous.failedAt ?? 0);
      if (!force && Date.now() - settledAt < SYNC_INTERVAL_MS) return previous;
      const job =
        previous.state === 'error'
          ? { ...previous, state: 'running' as const, error: undefined, failedAt: undefined }
          : {
              ...initial(),
              state: 'running' as const,
              lastCompletedAt: previous.lastCompletedAt,
              listsAt: previous.listsAt,
              forced: force,
              startedAt: Date.now(),
            };
      this.keysByBvid = undefined;
      await this.save(job);
      return job;
    });
  }

  async tick(): Promise<HistorySyncStatus> {
    return this.exclusive(async () => {
      const job = await this.job();
      if (job.state !== 'running') return job;
      try {
        // YouTube 历史不需要 B站 登录态；B站 阶段才校验登录和账号，避免休眠期间切号后误合并。
        if (job.phase === 'yt-history') {
          if (!this.youtube) {
            job.phase = 'history';
          } else {
            // 与点赞/收藏同级：失败只留警告，不阻断本轮 B站 列表，也不算任务失败。
            try {
              const page = await this.youtube.historyPage(job.ytContinuation);
              await this.mergeYouTube(page.items);
              job.count += page.items.length;
              job.ytPages += 1;
              if (page.more && page.continuation && job.ytPages < YOUTUBE_HISTORY_MAX_PAGES) {
                job.ytContinuation = page.continuation;
              } else job.phase = 'history';
            } catch (error) {
              job.warnings.push(`YouTube 观看历史未更新：${error instanceof Error ? error.message : String(error)}`);
              job.phase = 'history';
            }
          }
        }
        // 每一批校验登录和账号（B站 阶段）：避免休眠期间切号后把两个账号误合并。
        if (job.phase !== 'yt-history') {
          const nav = await this.client.nav();
          if (!nav.isLogin || !nav.mid) throw new Error('请先登录 B站，再重试');
          if (job.mid && job.mid !== nav.mid) throw new Error('B站账号已切换，请切回原账号后重试');
          job.mid = nav.mid;
        }
        if (job.phase === 'history') {
          const page = await this.client.historyPage(job.cursor);
          // 用时间水位判断「接上了没有」，不看视频是否已存在：重看旧视频时整页都是已知视频，
          // 但后面仍可能有没记过的观看；导入的旧备份也不能让同步提前停下。
          const times = (
            page.entries?.map((entry) => entry.view_at) ?? page.items.map((item) => Math.floor((item.watchedAt ?? 0) / 1000))
          ).filter((time) => time > 0);
          const watermark = await this.watermark(job.mid);
          const reachedKnown = watermark > 0 && times.length > 0 && Math.min(...times) < watermark;
          if (this.db && page.entries?.length) {
            const merged = await this.db.merge(page.entries);
            if (merged.newEvents) await this.repo.touch();
          }
          await this.merge(page.items, job);
          job.count += page.entries?.length ?? page.items.length;
          job.newestViewAt = Math.max(job.newestViewAt ?? 0, ...times);
          if (!reachedKnown && page.more && page.cursor) job.cursor = page.cursor;
          else {
            // 整段历史接上之后才推进水位；中途失败时下一轮仍会从旧水位补齐，不留空洞。
            if (job.newestViewAt) {
              await this.store.set({ [WATERMARK_KEY]: { mid: job.mid, viewAt: Math.max(watermark, job.newestViewAt) } });
            }
            const listsDue = job.forced || Date.now() - (job.listsAt ?? 0) >= LISTS_INTERVAL_MS;
            job.phase = listsDue ? 'likes' : 'relations';
            job.page = 1;
          }
        } else if (job.phase === 'likes' || job.phase === 'favorites') {
          // 非历史来源失败不撤销已经获取的历史；保留可见警告，下一次更新可重试。
          try {
            let page: ListPage;
            if (job.phase === 'likes') page = await this.client.likedPage(job.mid, job.page);
            else {
              job.folders ??= await this.client.favoriteFolders(job.mid);
              const folder = job.folders[job.folder];
              page = folder ? await this.client.favoritePage(folder, job.page) : { items: [], more: false };
            }
            await this.merge(page.items, job);
            if (page.more) job.page += 1;
            else this.nextSource(job);
          } catch (error) {
            job.warnings.push(
              `${job.phase === 'likes' ? '点赞列表' : '收藏列表'}未更新：${error instanceof Error ? error.message : String(error)}`,
            );
            if (job.phase === 'likes') {
              job.phase = 'favorites';
              job.page = 1;
            } else job.phase = 'relations';
          }
        } else if (job.phase === 'relations') {
          job.relationKeys ??= (await this.repo.list())
            .filter((record) => {
              // YouTube 的互动来自页面自身，拿它的 ID 去问 B站 只会白白失败一次。
              if (record.site === 'youtube') return false;
              const checked = Math.max(record.relation?.fetchedAt ?? 0, record.relationTriedAt ?? 0);
              if (checked >= job.startedAt - RELATION_STALE_MS) return false;
              return !checked || activityAt(record) >= job.startedAt - RELATION_ACTIVE_MS;
            })
            .sort((a, b) => activityAt(b) - activityAt(a))
            .slice(0, RELATION_BATCH)
            .map((record) => record.key);
          // 一批最多 5 条，外部 runner 在批次间限速；不再截断到最初20条。
          for (const key of job.relationKeys.slice(job.relationIndex, job.relationIndex + 5)) {
            const record = await this.repo.get(key);
            if (record) {
              try {
                const result = await this.relation(record.bvid, record.aid);
                await this.lock(key, async () => {
                  const latest = await this.repo.get(key);
                  if (!latest) return;
                  // 旧记录先固定收录边界，互动补全不能把仅观看记录自动升级为知识。
                  latest.library ??= { saved: inLibrary(latest) };
                  latest.actions = {
                    ...latest.actions,
                    like: result.like,
                    coin: result.coin,
                    favorite: result.favorite,
                  };
                  latest.relationTriedAt = result.fetchedAt;
                  latest.relation = { source: 'api', fetchedAt: result.fetchedAt, warnings: result.warnings };
                  await this.repo.upsert(latest);
                });
              } catch {
                await this.lock(key, async () => {
                  const latest = await this.repo.get(key);
                  if (latest) await this.repo.upsert({ ...latest, relationTriedAt: Date.now() });
                });
                if (!job.warnings.includes('部分互动状态未更新')) job.warnings.push('部分互动状态未更新');
              }
            }
            job.relationIndex += 1;
          }
          if (job.relationIndex >= job.relationKeys.length) {
            job.phase = 'done';
            job.state = 'done';
            job.failing = undefined;
            job.lastCompletedAt = Date.now();
          }
        }
      } catch (error) {
        job.state = 'error';
        job.error = error instanceof Error ? error.message : String(error);
        job.failedAt = Date.now();
        job.failing = { since: job.failing?.since ?? job.failedAt, error: job.error };
      }
      await this.save(job);
      return job;
    });
  }

  private nextSource(job: Job): void {
    job.page = 1;
    if (job.phase === 'likes') job.phase = 'favorites';
    else if (++job.folder >= (job.folders?.length ?? 0)) {
      job.phase = 'relations';
      job.listsAt = Date.now();
    }
  }

  /**
   * YouTube 观看历史并入本地归档：与 B站 同样的「只做加法」语义。历史同步**不触发收录**，
   * 记录的 library 边界与 B站 历史导入一致（有字幕/笔记才算知识）。
   */
  async mergeYouTube(items: YouTubeHistoryVideo[]): Promise<void> {
    for (const item of items) {
      if (!/^[A-Za-z0-9_-]{11}$/.test(item.videoId)) continue;
      const key = `yt:${item.videoId}`;
      await this.lock(key, async () => {
        const latest = await this.repo.get(key);
        if (!latest && (await this.repo.wasRemoved(key))) return;
        const record = latest ?? newRecord({
          site: 'youtube',
          bvid: item.videoId,
          title: item.title,
          owner: item.owner,
          ownerUrl: item.ownerUrl,
          cover: item.cover,
          duration: item.duration,
          url: `https://www.youtube.com/watch?v=${item.videoId}`,
        });
        record.library ??= { saved: latest ? inLibrary(latest) : false };
        await this.repo.upsert(applyYouTubeHistoryItem(record, item));
      });
    }
  }

  private async watermark(mid: number): Promise<number> {
    const saved = (await this.store.get([WATERMARK_KEY]))[WATERMARK_KEY] as { mid?: number; viewAt?: number } | undefined;
    // 换了账号就当作从没同步过，否则新账号较早的历史会被旧账号的水位挡住。
    return saved?.mid === mid ? Number(saved.viewAt) || 0 : 0;
  }

  private async merge(items: BiliListVideo[], job: Job): Promise<void> {
    this.keysByBvid ??= new Map((await this.repo.list()).map((record) => [record.bvid, record.key]));
    const keys = this.keysByBvid;
    for (const item of items) {
      if (!item.bvid.startsWith('BV')) continue;
      // 当前库读取与逐条合并，避免同视频在历史/点赞/收藏出现时丢失其余来源。
      const known = item.cid ? undefined : keys.get(item.bvid);
      let entry = item;
      if (!known && !item.cid) {
        let info;
        try {
          info = await this.client.view(item.bvid);
        } catch (error) {
          if (!(error instanceof ApiError) || !GONE_CODES.has(Number(error.code))) throw error;
          if (!job.warnings.includes('部分已失效的视频未收入')) job.warnings.push('部分已失效的视频未收入');
          continue;
        }
        entry = {
          ...item,
          cid: info.cid,
          aid: item.aid || info.aid,
          cover: item.cover || info.cover,
          duration: item.duration || info.duration,
        };
      }
      const key = known ?? `${entry.bvid}:${entry.cid}`;
      await this.lock(key, async () => {
        const latest = await this.repo.get(key);
        if (!latest && (await this.repo.wasRemoved(key))) return;
        const record = latest ?? newRecord({ ...entry, url: `https://www.bilibili.com/video/${entry.bvid}/` });
        record.library ??= { saved: latest ? inLibrary(latest) : false };
        const saved = await this.repo.upsert(applyArchiveItem(record, entry));
        if (!keys.has(saved.bvid)) keys.set(saved.bvid, saved.key);
      });
    }
  }
}
