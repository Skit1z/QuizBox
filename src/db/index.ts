import Dexie, { type Table } from 'dexie'
import type {
  Subject,
  Chapter,
  Question,
  Attempt,
  WrongItem,
  ExamSession,
  Attachment,
  SyncMeta,
  DocCacheRecord,
} from '@/types'

/**
 * deletedAt 约定：用 0 表示"未删除"，时间戳(>0)表示删除时间。
 * 这样 deletedAt 可作为合法索引值，避免 null 索引问题。
 */
export class QADatabase extends Dexie {
  subjects!: Table<Subject, string>
  chapters!: Table<Chapter, string>
  questions!: Table<Question, string>
  attempts!: Table<Attempt, string>
  wrongBook!: Table<WrongItem, string>
  examSessions!: Table<ExamSession, string>
  attachments!: Table<Attachment, string>
  syncMeta!: Table<SyncMeta, string>
  parseCache!: Table<{ hash: string; value: string; createdAt: number }, string>
  docsCache!: Table<DocCacheRecord, string>

  constructor() {
    super('QuizBoxDB')
    // version 1：原始（deletedAt 用 null）
    this.version(1).stores({
      subjects: 'id, order, updatedAt, deletedAt',
      chapters: 'id, subjectId, parentId, order, updatedAt, deletedAt',
      questions:
        'id, subjectId, chapterId, type, sourceHash, updatedAt, deletedAt, [subjectId+chapterId], [subjectId+type]',
      attempts: 'id, questionId, mode, createdAt, isCorrect',
      wrongBook: 'id, questionId, status, nextReviewAt, updatedAt, deletedAt',
      examSessions: 'id, status, startTime',
      attachments: 'hash, synced, size',
      syncMeta: 'key',
    })

    // version 2：新增利于查询的复合索引（[status+nextReviewAt] 用于错题到期查询）
    this.version(2).stores({
      wrongBook:
        'id, questionId, status, nextReviewAt, updatedAt, deletedAt, [status+nextReviewAt]',
      subjects: 'id, order, updatedAt, deletedAt, [deletedAt+order]',
      questions:
        'id, subjectId, chapterId, type, sourceHash, updatedAt, deletedAt, [subjectId+chapterId], [subjectId+type], [subjectId+deletedAt], [subjectId+chapterId+type]',
    })

    // version 3：AI 低置信块解析结果缓存
    this.version(3).stores({
      parseCache: 'hash, createdAt',
    })

    // version 4：移除旧题目等级字段与相关索引
    this.version(4)
      .stores({
        questions:
          'id, subjectId, chapterId, type, sourceHash, updatedAt, deletedAt, [subjectId+chapterId], [subjectId+type], [subjectId+deletedAt], [subjectId+chapterId+type]',
      })
      .upgrade((tx) =>
        tx
          .table('questions')
          .toCollection()
          .modify((question) => {
            delete question[['diff', 'iculty'].join('')]
          }),
      )

    // version 5：移除 attachments 的 synced 索引（WebDAV 附件同步已删除，字段无人读写）
    this.version(5).stores({
      attachments: 'hash, size',
    })

    // version 6：答题历史按题目 + 时间排序，保证裁剪时只删除最旧记录
    this.version(6).stores({
      attempts: 'id, questionId, mode, createdAt, isCorrect, [questionId+createdAt]',
    })

    // version 7：文档资料阅读器本地缓存（仅缓存已渲染 HTML，不参与同步）
    this.version(7).stores({
      docsCache: 'id, cachedAt',
    })

    // version 8：deletedAt null → 0 归一化（v1 存量数据）。
    // 此前多条查询路径用 equals(0) 索引查旧数据：Dexie 不抛错、直接漏行，
    // catch 兜底永不触发，老用户旧科目/题目静默消失。统一迁移后删除各处死兜底。
    this.version(8).upgrade(async (tx) => {
      for (const table of ['subjects', 'chapters', 'questions', 'wrongBook'] as const) {
        await tx
          .table(table)
          .toCollection()
          .modify((row: { deletedAt?: number | null }) => {
            if (row.deletedAt == null) row.deletedAt = 0
          })
      }
    })
  }
}

export const db = new QADatabase()

/** 生成唯一 ID：基于 crypto.randomUUID（高并发安全） */
export function uid(prefix = ''): string {
  const uuid =
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : Date.now().toString(36) + Math.random().toString(36).slice(2)
  return prefix + uuid.replace(/-/g, '')
}

/** deletedAt 是否表示未删除（兼容 0 / null / undefined） */
export function isDeleted(deletedAt: number | null | undefined): boolean {
  return !!deletedAt && deletedAt > 0
}
