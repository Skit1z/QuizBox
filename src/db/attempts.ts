import { db, uid } from '@/db'
import type { Attempt, AttemptMode } from '@/types'

/** 每题最多保留的答题记录数（超过则删最旧的，控制表无限增长） */
const MAX_ATTEMPTS_PER_QUESTION = 50

export const attemptsRepo = {
  async record(input: {
    questionId: string
    mode: AttemptMode
    userAnswer: string | string[]
    isCorrect?: boolean
    aiScore?: number
    aiFeedback?: string
    selfRating?: number
  }): Promise<Attempt> {
    const a: Attempt = {
      id: uid('att_'),
      questionId: input.questionId,
      mode: input.mode,
      userAnswer: input.userAnswer,
      isCorrect: input.isCorrect,
      aiScore: input.aiScore,
      aiFeedback: input.aiFeedback,
      selfRating: input.selfRating,
      createdAt: Date.now(),
    }
    await db.attempts.put(a)
    // 写入后裁剪：每题保留最近 N 条，删最旧的（不阻塞答题流程）
    void pruneAttempts(input.questionId, a.id)
    return a
  },

  async getAttemptedQuestionIds(questionIds: string[]): Promise<Set<string>> {
    if (questionIds.length === 0) return new Set()
    // 只取 questionId 索引键，不加载整行（避免反序列化 aiFeedback 等长文本）
    const keys = await db.attempts.where('questionId').anyOf(questionIds).keys()
    return new Set(keys as string[])
  },
}

/**
 * 裁剪指定题目的答题记录，保留最近 MAX_ATTEMPTS_PER_QUESTION 条。
 * 排除本次刚写入的记录：同毫秒时间戳次序不可靠（随机主键决定），
 * 直接按索引删最旧可能把刚写的那条删掉。
 */
async function pruneAttempts(questionId: string, excludeId?: string): Promise<void> {
  try {
    const rows = await db.attempts.where('questionId').equals(questionId).toArray()
    if (rows.length <= MAX_ATTEMPTS_PER_QUESTION) return
    const excess = rows.length - MAX_ATTEMPTS_PER_QUESTION
    const victims = rows
      .filter((r) => r.id !== excludeId)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      .slice(0, excess)
    if (victims.length) {
      await db.attempts.bulkDelete(victims.map((r) => r.id))
    }
  } catch {
    // 裁剪失败不影响答题
  }
}
