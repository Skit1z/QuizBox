import { db, uid, isDeleted } from '@/db'
import { sha256 } from '@/utils/hash'
import { autoSync } from '@/services/sync'
import type { Question, QuestionType } from '@/types'

export interface QuestionInput {
  subjectId: string
  chapterId?: string | null
  type: QuestionType
  stem: string
  options?: string[]
  answer: string | string[]
  analysis?: string
  attachments?: string[]
  tags?: string[]
  sourceHash?: string
}

/** 规范化题目内容哈希，避免同题干/答案但题型或选项不同的题被误判为重复。 */
export async function questionSourceHash(
  input: Pick<QuestionInput, 'type' | 'stem' | 'options' | 'answer'>,
): Promise<string> {
  const normalized = {
    type: input.type,
    stem: input.stem.trim().replace(/\s+/g, ' '),
    options: (input.options ?? []).map((option) => option.trim().replace(/\s+/g, ' ')),
    answer: Array.isArray(input.answer)
      ? input.answer.map((answer) => String(answer).trim())
      : String(input.answer ?? '').trim(),
  }
  return sha256(JSON.stringify(normalized))
}

/** 单题序列化后不得超过同步分片上限（250KB，留骨架余量取 240KB） */
export const MAX_QUESTION_BYTES = 240 * 1024

function assertQuestionSyncable(input: QuestionInput): void {
  const size = new Blob([JSON.stringify(input)]).size
  if (size > MAX_QUESTION_BYTES) {
    throw new Error(
      `题目「${(input.stem || '').slice(0, 30)}…」内容过大（${Math.round(size / 1024)}KB），超过同步上限，请拆分附件或缩短题干`,
    )
  }
}

export const questionsRepo = {
  /** 按科目查询未删除题目（deletedAt 的 null 存量已在 Dexie v8 归一化为 0） */
  async listBySubject(subjectId: string): Promise<Question[]> {
    const arr = await db.questions.where('[subjectId+deletedAt]').equals([subjectId, 0]).toArray()
    return arr.sort((a, b) => b.updatedAt - a.updatedAt)
  },

  /**
   * 按条件筛选。优先用复合索引缩小范围，剩余条件在内存过滤。
   */
  async filter(opts: {
    subjectId: string
    chapterId?: string
    types?: QuestionType[]
  }): Promise<Question[]> {
    // 选最窄的索引
    let candidates: Question[]
    if (opts.chapterId && (!opts.types || opts.types.length === 1)) {
      candidates = await db.questions
        .where('[subjectId+chapterId]')
        .equals([opts.subjectId, opts.chapterId])
        .toArray()
      candidates = candidates.filter((q) => !isDeleted(q.deletedAt))
    } else {
      candidates = await db.questions.where('subjectId').equals(opts.subjectId).toArray()
      candidates = candidates.filter((q) => !isDeleted(q.deletedAt))
    }

    if (opts.chapterId) candidates = candidates.filter((q) => q.chapterId === opts.chapterId)
    if (opts.types?.length) candidates = candidates.filter((q) => opts.types!.includes(q.type))
    return candidates
  },

  async get(id: string): Promise<Question | undefined> {
    const q = await db.questions.get(id)
    return q && !isDeleted(q.deletedAt) ? q : undefined
  },

  /** 按 id 批量查询未删除题目 */
  async findByIds(ids: string[]): Promise<Question[]> {
    if (ids.length === 0) return []
    const rows = await db.questions.where('id').anyOf(ids).toArray()
    return rows.filter((q) => !isDeleted(q.deletedAt))
  },

  async create(input: QuestionInput): Promise<Question> {
    assertQuestionSyncable(input)
    const now = Date.now()
    const sourceHash = input.sourceHash || (await questionSourceHash(input))
    const q: Question = {
      id: uid('q_'),
      subjectId: input.subjectId,
      chapterId: input.chapterId ?? null,
      type: input.type,
      stem: input.stem,
      options: input.options,
      answer: input.answer,
      analysis: input.analysis,
      attachments: input.attachments,
      tags: input.tags,
      sourceHash,
      updatedAt: now,
      deletedAt: 0, // 0 = 未删除
    }
    await db.questions.put(q)
    autoSync()
    return q
  },

  async createBulk(inputs: QuestionInput[]): Promise<Question[]> {
    if (inputs.length === 0) return []
    // 落库前校验单题大小：超限题目进库后会让每轮云同步整体失败、其余题目永不上云，
    // 必须在写入时就明确报错指出是哪道题（导入侧已有错误提示通道）。
    for (const input of inputs) assertQuestionSyncable(input)
    const now = Date.now()
    const rows: Question[] = await Promise.all(
      inputs.map(async (input) => ({
        id: uid('q_'),
        subjectId: input.subjectId,
        chapterId: input.chapterId ?? null,
        type: input.type,
        stem: input.stem,
        options: input.options,
        answer: input.answer,
        analysis: input.analysis,
        attachments: input.attachments,
        tags: input.tags,
        sourceHash: input.sourceHash || (await questionSourceHash(input)),
        updatedAt: now,
        deletedAt: 0,
      })),
    )
    await db.questions.bulkPut(rows)
    autoSync()
    return rows
  },

  async update(id: string, patch: Partial<QuestionInput>): Promise<void> {
    const existing = await db.questions.get(id)
    if (!existing) return
    const now = Date.now()
    // 任一参与去重的内容变化都重算 sourceHash，避免后续导入误判重复或漏判重复。
    const contentChanged =
      patch.type !== undefined ||
      patch.stem !== undefined ||
      patch.options !== undefined ||
      patch.answer !== undefined
    const sourceHash = contentChanged
      ? await questionSourceHash({
          type: patch.type ?? existing.type,
          stem: patch.stem ?? existing.stem,
          options: patch.options ?? existing.options,
          answer: patch.answer ?? existing.answer,
        })
      : (patch.sourceHash ?? existing.sourceHash)
    await db.questions.update(id, {
      ...patch,
      sourceHash,
      updatedAt: now,
    })
    autoSync()
  },

  async moveToSubject(ids: string[], subjectId: string): Promise<void> {
    const uniqueIds = [...new Set(ids.filter(Boolean))]
    if (!uniqueIds.length) return
    const now = Date.now()
    await db.transaction('rw', db.questions, async () => {
      for (const id of uniqueIds) {
        const existing = await db.questions.get(id)
        if (!existing || isDeleted(existing.deletedAt)) continue
        await db.questions.update(id, {
          subjectId,
          chapterId: null,
          updatedAt: now,
        })
      }
    })
    autoSync()
  },

  async remove(id: string): Promise<void> {
    const now = Date.now()
    await db.questions.update(id, { deletedAt: now, updatedAt: now })
    autoSync()
  },

  async removeBulk(ids: string[]): Promise<void> {
    const uniqueIds = [...new Set(ids.filter(Boolean))]
    if (!uniqueIds.length) return
    const now = Date.now()
    await db.transaction('rw', db.questions, async () => {
      await db.questions.bulkUpdate(
        uniqueIds.map((id) => ({
          key: id,
          changes: { deletedAt: now, updatedAt: now },
        })),
      )
    })
    autoSync()
  },

  /** 去重检测：同 sourceHash 视为重复 */
  async findDuplicate(subjectId: string, hash: string): Promise<Question | undefined> {
    const arr = await db.questions.where('sourceHash').equals(hash).toArray()
    return arr.find((q) => q.subjectId === subjectId && !isDeleted(q.deletedAt))
  },

  async findDuplicateHashes(subjectId: string, hashes: string[]): Promise<Set<string>> {
    const uniqueHashes = [...new Set(hashes.filter(Boolean))]
    if (uniqueHashes.length === 0) return new Set()
    const rows = await db.questions.where('sourceHash').anyOf(uniqueHashes).toArray()
    return new Set(
      rows
        .filter((q) => q.subjectId === subjectId && q.sourceHash && !isDeleted(q.deletedAt))
        .map((q) => q.sourceHash!),
    )
  },

  /** 高效计数：用索引 count 而非拉全表 */
  async countBySubject(subjectId: string): Promise<number> {
    return db.questions.where('[subjectId+deletedAt]').equals([subjectId, 0]).count()
  },

  /** 全库未删除题目总数（单次索引 count，避免 N+1） */
  async countAll(): Promise<number> {
    return db.questions.where('deletedAt').equals(0).count()
  },

  /**
   * 搜索题干（按 stem/选项/解析 模糊匹配）。
   * 用 updatedAt 索引降序遍历，命中即收，最多 100 条，避免全量实例化。
   */
  async search(keyword: string): Promise<Question[]> {
    const kw = keyword.trim().toLowerCase()
    if (!kw) return []
    const results: Question[] = []
    await db.questions
      .orderBy('updatedAt')
      .reverse()
      .until(() => results.length >= 100)
      .each((q) => {
        if (isDeleted(q.deletedAt)) return
        // stem 类型防御：云端坏行已在同步入口过滤，这里再兜底避免搜索整体抛错
        if (
          String(q.stem ?? '')
            .toLowerCase()
            .includes(kw) ||
          (q.analysis || '').toLowerCase().includes(kw) ||
          (q.options || []).some((o) =>
            String(o ?? '')
              .toLowerCase()
              .includes(kw),
          )
        ) {
          results.push(q)
        }
      })
    return results
  },
}
