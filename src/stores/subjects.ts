import { defineStore } from 'pinia'
import { db, uid, isDeleted } from '@/db'
import { autoSync } from '@/services/sync'
import type { Subject } from '@/types'

export const useSubjectsStore = defineStore('subjects', {
  state: () => ({
    list: [] as Subject[],
    loaded: false,
  }),
  actions: {
    /**
     * 加载科目列表（deletedAt=0 表示未删除，null 存量已在 Dexie v8 归一化）。
     * 已加载时直接短路：多个视图反复调用不再全量重查；确需刷新用 reload()。
     */
    async load(force = false) {
      if (this.loaded && !force) return
      this.list = await db.subjects.where('deletedAt').equals(0).sortBy('order')
      this.loaded = true
    },
    async reload() {
      await this.load(true)
    },
    async create(name: string, color?: string) {
      const subject: Subject = {
        id: uid('sub_'),
        name,
        order: this.list.length,
        color,
        updatedAt: Date.now(),
        deletedAt: 0,
      }
      await db.subjects.put(subject)
      this.list.push(subject)
      autoSync()
      return subject
    },
    async remove(id: string) {
      const now = Date.now()
      // 级联软删：科目、其下题目、其下章节都要打 tombstone，
      // 否则删了科目后题目仍存活——countAll 不降、继续上云分片、
      // 孤儿清理也救不了（subject 在云端 meta 里是 tombstone 而非"缺失"）。
      await db.transaction('rw', db.subjects, db.questions, db.chapters, async () => {
        const tombstonePatch = { deletedAt: now, updatedAt: now }
        await db.subjects.update(id, tombstonePatch)
        const liveQuestions = await db.questions.where('subjectId').equals(id).toArray()
        const deadQs = liveQuestions
          .filter((q) => !isDeleted(q.deletedAt))
          .map((q) => ({ ...q, ...tombstonePatch }))
        if (deadQs.length) await db.questions.bulkPut(deadQs)
        const liveChapters = await db.chapters.where('subjectId').equals(id).toArray()
        const deadChapters = liveChapters
          .filter((c) => !isDeleted(c.deletedAt))
          .map((c) => ({ ...c, ...tombstonePatch }))
        if (deadChapters.length) await db.chapters.bulkPut(deadChapters)
      })
      autoSync()
      await this.reload()
    },
    async rename(id: string, name: string) {
      await db.subjects.update(id, { name, updatedAt: Date.now() })
      autoSync()
      await this.reload()
    },
    /** 更新科目：名称、颜色等 */
    async update(id: string, patch: Partial<Pick<Subject, 'name' | 'color'>>) {
      await db.subjects.update(id, { ...patch, updatedAt: Date.now() })
      autoSync()
      await this.reload()
    },
  },
})
