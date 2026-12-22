import { db, uid } from '@/db'
import type { ExamSession, ExamConfig, ExamStatus } from '@/types'

export const examSessionsRepo = {
  async create(config: ExamConfig, questionIds: string[]): Promise<ExamSession> {
    const s: ExamSession = {
      id: uid('exam_'),
      config,
      questionIds,
      startTime: Date.now(),
      endTime: null,
      answers: {},
      score: null,
      status: 'in_progress',
    }
    await db.examSessions.put(s)
    return s
  },

  async updateAnswers(
    id: string,
    answers: Record<string, string | string[]> | undefined,
    subjective?: ExamSession['subjective'],
  ): Promise<void> {
    // 状态守卫：已结束/已废弃的会话不接受答案回写（防双标签页互相覆盖）
    const current = await db.examSessions.get(id)
    if (!current || current.status !== 'in_progress') return
    await db.examSessions.update(id, {
      ...(answers !== undefined ? { answers } : {}),
      ...(subjective !== undefined ? { subjective } : {}),
    })
  },

  async finish(
    id: string,
    opts: { answers: Record<string, string | string[]>; score: number | null; status?: ExamStatus },
  ): Promise<void> {
    // 状态守卫：仅进行中可终结，防止已 abandoned 的会话被再次覆盖分数/状态
    const current = await db.examSessions.get(id)
    if (!current || current.status !== 'in_progress') return
    await db.examSessions.update(id, {
      answers: opts.answers,
      score: opts.score,
      endTime: Date.now(),
      status: opts.status || 'finished',
    })
  },

  async abandon(id: string): Promise<void> {
    await db.examSessions.update(id, { status: 'abandoned', endTime: Date.now() })
  },

  async get(id: string): Promise<ExamSession | undefined> {
    return db.examSessions.get(id)
  },

  /** 最近一场进行中的考试（用于恢复） */
  async findInProgressExam(): Promise<ExamSession | undefined> {
    const arr = await db.examSessions.where('status').equals('in_progress').toArray()
    return arr
      .filter((s) => s.config.subMode !== 'practice')
      .sort((a, b) => b.startTime - a.startTime)[0]
  },

  /** 最近一场进行中的自测（用于恢复） */
  async findInProgressPractice(): Promise<ExamSession | undefined> {
    const arr = await db.examSessions.where('status').equals('in_progress').toArray()
    return arr
      .filter((s) => s.config.subMode === 'practice')
      .sort((a, b) => b.startTime - a.startTime)[0]
  },

  async listInProgressPractice(limit = 20): Promise<ExamSession[]> {
    const arr = await db.examSessions.where('status').equals('in_progress').toArray()
    return arr
      .filter((s) => s.config.subMode === 'practice')
      .sort((a, b) => b.startTime - a.startTime)
      .slice(0, limit)
  },

  async listRecent(limit = 20): Promise<ExamSession[]> {
    const arr = await db.examSessions.where('status').equals('finished').toArray()
    return arr.sort((a, b) => (b.endTime || 0) - (a.endTime || 0)).slice(0, limit)
  },
}
