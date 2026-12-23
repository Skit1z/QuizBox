import { db, uid, isDeleted } from '@/db'
import { autoSync } from '@/services/sync'
import { sm2Next, qualityFromResult } from '@/utils/sm2'
import type { WrongItem, WrongStatus } from '@/types'

export const wrongBookRepo = {
  /**
   * 记录一次做题结果，错则加入/更新错题本，对则按 SM-2 更新。
   * 全程事务内读-改-写：双击/双标签并发时事务外读-改-写会双双读到「无记录」
   * 而各 put 一条重复错题，后续 SM-2 状态在重复行间分叉。
   */
  async recordAttempt(opts: {
    questionId: string
    isCorrect: boolean
    selfRating?: number
    reason?: string
  }): Promise<WrongItem | undefined> {
    const result = await db.transaction('rw', db.wrongBook, async () => {
      const existing = await db.wrongBook.where('questionId').equals(opts.questionId).first()
      const now = Date.now()

      if (!opts.isCorrect) {
        if (existing && !isDeleted(existing.deletedAt)) {
          // 答错也走 sm2Next（quality=2）以惩罚 easiness（EF 下调），
          // 但强制立刻重测：interval=1 天、status=pending、nextReviewAt=now。
          const q = qualityFromResult(false)
          const next = sm2Next(existing, q)
          const updated: Partial<WrongItem> = {
            status: 'pending',
            reason: opts.reason || existing.reason,
            lastReviewAt: now,
            nextReviewAt: now,
            easiness: next.easiness,
            interval: next.interval,
            reviewCount: next.reviewCount,
            updatedAt: now,
          }
          await db.wrongBook.update(existing.id, updated)
          return { ...existing, ...updated } as WrongItem
        }
        const item: WrongItem = {
          id: uid('w_'),
          questionId: opts.questionId,
          reason: opts.reason,
          status: 'pending',
          reviewCount: 0,
          lastReviewAt: now,
          nextReviewAt: now,
          easiness: 2.5,
          interval: 0,
          updatedAt: now,
          deletedAt: 0,
        }
        await db.wrongBook.put(item)
        return item
      }

      if (existing && !isDeleted(existing.deletedAt)) {
        const q = qualityFromResult(true, opts.selfRating)
        const next = sm2Next(existing, q)
        const mastered = next.interval >= 21
        const patch: Partial<WrongItem> = {
          easiness: next.easiness,
          interval: next.interval,
          reviewCount: next.reviewCount,
          lastReviewAt: now,
          nextReviewAt: next.nextReviewAt,
          status: (mastered ? 'mastered' : 'pending') as WrongStatus,
          updatedAt: now,
        }
        await db.wrongBook.update(existing.id, patch)
        return { ...existing, ...patch } as WrongItem
      }
      return undefined
    })
    autoSync()
    return result
  },

  /**
   * 待复习错题总数（status=pending 且未删除，全部待复习口径，与 listAll 一致）。
   * 首页统计只需要数字：用 status 索引 count 减去已删 pending 数，不拉全表行。
   */
  async countPendingAll(): Promise<number> {
    const total = await db.wrongBook.where('status').equals('pending').count()
    if (total === 0) return 0
    const deletedPending = await db.wrongBook
      .where('deletedAt')
      .above(0)
      .filter((w) => w.status === 'pending')
      .count()
    return Math.max(0, total - deletedPending)
  },

  /** 到期需复习的错题：用 [status+nextReviewAt] 复合索引 */
  async listPending(): Promise<WrongItem[]> {
    const now = Date.now()
    try {
      // status='pending' 且 nextReviewAt <= now
      const arr = await db.wrongBook
        .where('[status+nextReviewAt]')
        .between(['pending', 0], ['pending', now], true, true)
        .toArray()
      return arr
        .filter((w) => !isDeleted(w.deletedAt))
        .sort((a, b) => (a.nextReviewAt || 0) - (b.nextReviewAt || 0))
    } catch {
      const all = await db.wrongBook.toArray()
      return all
        .filter((w) => !isDeleted(w.deletedAt) && w.status === 'pending')
        .filter((w) => !w.nextReviewAt || w.nextReviewAt <= now)
        .sort((a, b) => (a.nextReviewAt || 0) - (b.nextReviewAt || 0))
    }
  },

  /** 所有待复习错题（不论是否到期） */
  async listAll(): Promise<WrongItem[]> {
    try {
      const arr = await db.wrongBook.where('status').equals('pending').toArray()
      return arr.filter((w) => !isDeleted(w.deletedAt))
    } catch {
      const all = await db.wrongBook.toArray()
      return all.filter((w) => !isDeleted(w.deletedAt) && w.status === 'pending')
    }
  },

  /** 按题目 id 批量取错题记录 */
  async listByQuestionIds(ids: string[]): Promise<WrongItem[]> {
    if (ids.length === 0) return []
    const map = new Map<string, WrongItem>()
    await db.wrongBook
      .where('questionId')
      .anyOf(ids)
      .each((w) => {
        if (!isDeleted(w.deletedAt)) map.set(w.questionId, w)
      })
    return [...map.values()]
  },

  async setStatus(id: string, status: WrongStatus): Promise<void> {
    await db.wrongBook.update(id, {
      status,
      updatedAt: Date.now(),
    })
    autoSync()
  },

  /** 批量更新状态（单次事务，避免 N 次写入）；跳过 tombstone 避免污染同步 */
  async setStatusBulk(ids: string[], status: WrongStatus): Promise<void> {
    const now = Date.now()
    const rows = await db.wrongBook.where('id').anyOf(ids).toArray()
    const aliveIds = rows.filter((r) => !isDeleted(r.deletedAt)).map((r) => r.id)
    if (aliveIds.length === 0) return
    await db.wrongBook.bulkUpdate(
      aliveIds.map((id) => ({
        key: id,
        changes: { status, updatedAt: now },
      })),
    )
    autoSync()
  },

  /** 把所有待复习错题标记为已掌握（单次 modify）；跳过 tombstone 避免污染同步 */
  async markAllMastered(): Promise<void> {
    const now = Date.now()
    await db.wrongBook
      .where('status')
      .equals('pending')
      .modify((row) => {
        // 已软删记录不动，避免改 tombstone
        if (isDeleted(row.deletedAt)) return
        row.status = 'mastered'
        row.updatedAt = now
      })
    autoSync()
  },
}
