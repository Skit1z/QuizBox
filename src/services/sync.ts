import type { Table } from 'dexie'
import { db, isDeleted } from '@/db'
import { useSettingsStore } from '@/stores/settings'
import { debounce } from '@/utils/debounce'
import { fetchWithTimeout } from '@/utils/http'
import { sha256 } from '@/utils/hash'
import type {
  SyncRecord,
  Question,
  WrongItem,
  BankManifest,
  ShardEntry,
  MetaShard,
  QuestionShard,
} from '@/types'

/** 防抖自动同步（云端题库分片同步）。
 *  拉长到 2 分钟：写操作频繁时合并为一次同步，降低 Vercel Blob 计费操作次数。 */
export const autoSync = debounce(() => {
  void syncBank()
}, 120000)

/** 启动时拉取 */
export async function syncOnStartup() {
  const s = useSettingsStore()
  await s.load()
  if (s.bankSync.enabled) await syncBank()
}

// ===== 云端题库同步（部署自带的 /api/bank，跨设备共享） =====
// v2：按科目分片 + 哈希增量同步。
//   - 拉取：仅下载 manifest（~1 KB）+ 哈希变化的分片
//   - 推送：仅上传本地变更的分片（基于 lastBankSyncAt 检测）

function bankEndpoint(): string {
  return '/api/bank'
}

function bankAuthHeaders(): Record<string, string> {
  const s = useSettingsStore()
  return s.bankSync.key ? { Authorization: `Bearer ${s.bankSync.key}` } : {}
}

const MANIFEST_KEY = 'bank_manifest'
const FORCE_SYNC_TOKEN_KEY = 'bank_force_sync_token'
const FORCE_SYNC_ACK_KEY = 'bank_force_sync_ack'
const SHARD_MAX_BYTES = 250 * 1024
/** 墓碑保留期：超过该时长且已同步成功的软删记录不再导出上云，并从本地硬清除 */
const TOMBSTONE_TTL_MS = 90 * 24 * 3600 * 1000
/** 记录是否已超出保留期可被回收（deletedAt 为删除时间） */
function isPurgeableTombstone(row: SyncRecord, now: number): boolean {
  return isDeleted(row.deletedAt) && now - row.deletedAt > TOMBSTONE_TTL_MS
}

interface BankSnapshotMeta {
  exists?: boolean
  pathname?: string
  size?: number
  uploadedAt?: string | null
  tableCounts?: Record<string, number>
}

let bankSyncing: Promise<BankSyncResult> | null = null
/** 同步进行中又被触发时置位，为 true 时本轮结束后自动尾随重跑一轮，
 *  不吞掉同步期间的新编辑（否则要等下一次偶然触发才上云）。 */
let bankSyncDirty = false
/** 拉取合并时本地在 updatedAt 平局中胜出的记录数（需强制推送检测，否则云端版本不更新） */
let tieWinDirty = false

/**
 * LWW 比较：updatedAt 大者胜；平局用内容 JSON 字典序做确定性裁决，
 * 两端一致、与拉/推方向无关（旧 `>=` 让远端在平局无条件覆盖本地未推送编辑）。
 * 本地胜出（返回 false）时由调用方登记 tieWinDirty 触发强制推送检测。
 */
function isRemoteNewer(remote: SyncRecord, local: SyncRecord): boolean {
  // 时钟钳制：某台设备时钟拨快时其记录会带着未来时间戳永久压过其它设备
  // 的正常编辑；比较前把两端时间戳钳到「本机现在 + 5 分钟」内，超出的
  // 未来部分不参与胜负（源设备自身时钟错误期间的表现不保证，仅保证
  // 正常时钟设备之间不被未来时间戳毒化）。存储值保持原样，避免与
  // 服务端按原始内容算的分片哈希不一致。
  const cap = Date.now() + 5 * 60 * 1000
  const rt = Math.min(remote.updatedAt || 0, cap)
  const lt = Math.min(local.updatedAt || 0, cap)
  if (rt !== lt) return rt > lt
  return JSON.stringify(remote) >= JSON.stringify(local)
}

/** 记录的合法性（云端坏数据防御）：字段类型不对的行跳过而非毒化整片合并 */
function isValidQuestionRow(r: unknown, subjectId: string): r is Question {
  if (!r || typeof r !== 'object') return false
  const q = r as Question
  return (
    typeof q.id === 'string' &&
    typeof q.stem === 'string' &&
    typeof q.updatedAt === 'number' &&
    q.subjectId === subjectId
  )
}

function isValidSyncRow(r: unknown): boolean {
  if (!r || typeof r !== 'object') return false
  return (
    'id' in r && typeof r.id === 'string' && 'updatedAt' in r && typeof r.updatedAt === 'number'
  )
}

export interface BankSyncResult {
  pulled: number
  pushed: number
  ok: boolean
  error?: string
  /** 拉取的分片数 */
  shardsPulled?: number
  /** 推送的分片数 */
  shardsPushed?: number
  /** 本轮上传的附件数（内容寻址同步，失败不影响 ok，仅下轮重试） */
  attachmentsUploaded?: number
  /** 本轮下载的附件数 */
  attachmentsDownloaded?: number
}

async function readErrorMessage(res: Response): Promise<string> {
  const data = await res.json().catch(() => null)
  return data?.error || data?.message || res.statusText || `HTTP ${res.status}`
}

// ----- 本地 manifest 缓存 -----

async function getLocalManifest(): Promise<BankManifest | null> {
  const meta = await db.syncMeta.get(MANIFEST_KEY)
  if (!meta) return null
  try {
    return JSON.parse(meta.value) as BankManifest
  } catch {
    return null
  }
}

async function saveLocalManifest(manifest: BankManifest) {
  await db.syncMeta.put({ key: MANIFEST_KEY, value: JSON.stringify(manifest) })
}

async function getForceSyncToken(): Promise<string> {
  const meta = await db.syncMeta.get(FORCE_SYNC_TOKEN_KEY)
  return meta?.value || ''
}

async function getForceSyncAck(): Promise<string> {
  const meta = await db.syncMeta.get(FORCE_SYNC_ACK_KEY)
  return meta?.value || ''
}

async function getLastBankSyncAt(): Promise<number> {
  const meta = await db.syncMeta.get('lastBankSyncAt')
  return meta ? Number(meta.value) : 0
}

// ----- 远端请求 -----

async function fetchRemoteManifest(): Promise<BankManifest | null> {
  const res = await fetchWithTimeout(`${bankEndpoint()}?manifest=1`, {
    headers: bankAuthHeaders(),
  })
  if (!res.ok) throw new Error(`manifest 拉取失败：${await readErrorMessage(res)} (${res.status})`)
  const data = await res.json().catch(() => null)
  return data?.manifest || null
}

async function fetchShard(path: string, expectedHash?: string): Promise<QuestionShard> {
  const res = await fetchWithTimeout(`${bankEndpoint()}?shard=${encodeURIComponent(path)}`, {
    headers: bankAuthHeaders(),
  })
  if (!res.ok) throw new Error(`分片拉取失败：${await readErrorMessage(res)} (${res.status})`)
  const shard = (await res.json()) as QuestionShard
  // 按清单哈希验算分片内容：服务端「先写内容后写清单」的崩溃窗口会让
  // 清单 hash 与 Blob 内容背离，不验算时各设备按旧 hash 跳过拉取、与云端永久分叉。
  // 不符时清除本地 manifest 缓存并抛错，下轮将全量重拉。
  if (expectedHash) {
    const actual = await sha256(JSON.stringify(shard))
    if (actual !== expectedHash) {
      await db.syncMeta.delete(MANIFEST_KEY)
      throw new Error(`分片哈希校验失败：${path}（已清除本地清单缓存，下轮将全量重拉）`)
    }
  }
  return shard
}

async function putShards(body: {
  version: 2
  baseManifestUpdatedAt: number
  meta?: MetaShard
  shards?: Array<{ path: string; content: QuestionShard }>
  deletePaths?: string[]
}): Promise<BankManifest> {
  const res = await fetchWithTimeout(
    bankEndpoint(),
    {
      method: 'PUT',
      headers: { ...bankAuthHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    60000,
  )
  if (!res.ok) {
    const err = new Error(`推送失败：${await readErrorMessage(res)} (${res.status})`) as Error & {
      status?: number
    }
    err.status = res.status
    throw err
  }
  const data = await res.json()
  const manifest = data.manifest as BankManifest
  // 服务端 Read-Check-Write 竞态复查：对方在我们 PUT 期间写了清单，
  // 本次推送的分片条目可能已被对方清单覆盖丢失（表面 200，实际未上云）。
  // PUT 后多拉一次清单（~1KB）核对条目哈希，不在则按 409 抛给重试层合并重推。
  if (body.shards?.length) {
    const after = await fetchRemoteManifest().catch(() => null)
    if (after) {
      const byPath = new Map(after.shards.map((s) => [s.path, s.hash]))
      for (const s of body.shards) {
        const expected = await sha256(JSON.stringify(s.content))
        if (byPath.get(s.path) !== expected) {
          const err = new Error(`推送条目丢失：${s.path}（疑似并发覆盖，按冲突重试）`) as Error & {
            status?: number
          }
          err.status = 409
          throw err
        }
      }
      return after
    }
  }
  return manifest
}

/**
 * 推送并在 409（manifest 被其他设备抢先更新）时「重拉远端 + 合并新分片/meta + 重新检测本地变更」后重试。
 * 多设备并发推送会撞乐观锁，单次推送必然失败；这里做有界重试让本地变更最终能推上去。
 * @param build 给定最新远端 manifest，返回本次要推送的 body 与是否还有变更
 */
async function putShardsWithRetry(
  build: (remote: BankManifest | null) => Promise<{
    body: Parameters<typeof putShards>[0]
    hasChanges: boolean
  }>,
  initialRemote: BankManifest | null,
  localManifest: BankManifest | null,
  maxAttempts = 4,
): Promise<BankManifest | null> {
  let remote = initialRemote
  let base = localManifest
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const { body, hasChanges } = await build(remote)
    if (!hasChanges) return remote
    try {
      return await putShards(body)
    } catch (e: unknown) {
      const status =
        e && typeof e === 'object' && 'status' in e && typeof e.status === 'number'
          ? e.status
          : undefined
      if (status !== 409 || attempt === maxAttempts - 1) throw e
      // 409：远端被其他设备更新 → 重拉 manifest，合并新增/变化的 meta 与分片，再基于最新状态重试
      const fresh = await fetchRemoteManifest()
      if (fresh) {
        if (isMetaChanged(base, fresh)) {
          const metaRes = await fetchWithTimeout(
            `${bankEndpoint()}?shard=${encodeURIComponent(fresh.meta.path)}`,
            { headers: bankAuthHeaders() },
          )
          if (metaRes.ok) {
            await mergeMetaToLocal(
              (await metaRes.json()) as MetaShard,
              new Set((base?.shards ?? []).map((s) => s.subjectId)),
            )
          }
        }
        for (const entry of diffManifestShards(base, fresh)) {
          const shard = await fetchShard(entry.path, entry.hash).catch(() => null)
          if (shard) await mergeShardToLocal(shard)
        }
      }
      base = fresh
      remote = fresh
    }
  }
  return remote
}

export async function requestBankForceSync(): Promise<BankManifest> {
  const s = useSettingsStore()
  if (!s.loaded) await s.load()
  if (!s.bankSync.enabled) throw new Error('请先启用云端题库同步')
  const syncUpperBound = Date.now() - 1
  const remoteManifest = await fetchRemoteManifest()
  const localManifest = await getLocalManifest()
  // 整轮复用同一个 force token，保证 409 重试后云端 token 与本地 ACK 一致
  const forceToken = `force_${Date.now()}`
  const newManifest = await putShardsWithRetry(
    async (remote) => {
      const changes = await detectLocalChanges(remote)
      const meta = await exportMetaShard(forceToken)
      return {
        hasChanges: true, // 强制同步：始终推 meta（带新 force token 广播给其它设备）
        body: {
          version: 2 as const,
          baseManifestUpdatedAt: remote?.updatedAt || 0,
          meta,
          shards: changes.shards.map((c) => ({
            path: shardPath(c.subjectId, c.index),
            content: c.content,
          })),
          deletePaths: changes.deletePaths,
        },
      }
    },
    remoteManifest,
    localManifest,
  )
  if (newManifest) await saveLocalManifest(newManifest)
  await db.syncMeta.put({ key: 'lastBankSyncAt', value: String(syncUpperBound) })
  await db.syncMeta.put({ key: FORCE_SYNC_ACK_KEY, value: forceToken })
  return newManifest as BankManifest
}

// ----- 分片工具 -----

function shardPath(subjectId: string, index: number): string {
  return `quizbox/shard_sub_${subjectId}_${index}.json`
}

/**
 * 将一个科目的题目按 250KB 上限拆分为多个分片。
 * 题目按 updatedAt 升序排列，使新修改的题目集中在最后分片，旧分片哈希保持稳定。
 */
function splitIntoShards(subjectId: string, questions: Record<string, Question>): QuestionShard[] {
  const sorted = Object.values(questions).sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0))
  const shards: QuestionShard[] = []
  let current: Record<string, Question> = {}
  // 分片骨架（空 questions 时）的字节数，作为增量估算的基数；
  // 逐题只测一次单题 JSON 累加估算整片大小，避免每加一题全量展开+整片序列化（O(n²)）。
  const overhead =
    new Blob([JSON.stringify({ subjectId, index: 0, questions: {} } satisfies QuestionShard)])
      .size - 2 // 减 {} 的两个字符，逐题以「"id":q」条目计入
  let currentSize = overhead
  let currentCount = 0

  const flush = (index: number) => {
    if (currentCount > 0) {
      shards.push({ subjectId, index, questions: { ...current } })
      current = {}
      currentSize = overhead
      currentCount = 0
    }
  }

  let index = 0
  for (const q of sorted) {
    const entrySize =
      new Blob([JSON.stringify(q)]).size + JSON.stringify(q.id).length + 1 /*冒号*/ + 1 /*逗号*/
    if (entrySize + overhead > SHARD_MAX_BYTES) {
      throw new Error(
        `题目「${(q.stem || '').slice(0, 30)}…」(${q.id}) 超过单分片 250KB 限制，请压缩题干内容或拆分附件`,
      )
    }
    if (currentCount > 0 && currentSize + entrySize > SHARD_MAX_BYTES) {
      flush(index)
      index++
    }
    current[q.id] = q
    currentSize += entrySize
    currentCount++
  }
  flush(index)
  return shards
}

/** 找出本地缓存 manifest 与远端 manifest 之间哈希变化的分片 */
function diffManifestShards(local: BankManifest | null, remote: BankManifest): ShardEntry[] {
  if (!local) return remote.shards
  const localByPath = new Map(local.shards.map((s) => [s.path, s]))
  return remote.shards.filter((rs) => {
    const ls = localByPath.get(rs.path)
    return !ls || ls.hash !== rs.hash
  })
}

/** meta 分片是否变化（哈希不同） */
function isMetaChanged(local: BankManifest | null, remote: BankManifest): boolean {
  if (!local) return true
  return local.meta.hash !== remote.meta.hash
}

// ----- 本地数据导出（按科目） -----

async function exportMetaShard(forceSyncToken?: string): Promise<MetaShard> {
  const [subjects, chapters, wrongItems] = await Promise.all([
    db.subjects.toArray(),
    db.chapters.toArray(),
    db.wrongBook.toArray(),
  ])
  const now = Date.now()
  const subjectMap: Record<string, any> = {}
  // 与题目分片一致：超过保留期的墓碑不再上云，避免 meta 被死记录撑大；
  // 本地由 purgeSyncedTombstones 在同步成功后硬清除
  for (const s of subjects) if (!isPurgeableTombstone(s, now)) subjectMap[s.id] = s
  const chapterMap: Record<string, any> = {}
  for (const c of chapters) if (!isPurgeableTombstone(c, now)) chapterMap[c.id] = c
  const wrongBookMap: Record<string, any> = {}
  for (const w of wrongItems) if (!isPurgeableTombstone(w, now)) wrongBookMap[w.id] = w
  // 管理员密码哈希随 meta 分片同步到云端，实现跨设备共享
  const { useAdminStore } = await import('@/stores/admin')
  const adminStore = useAdminStore()
  // 必须先加载，否则 getHash() 返回空串会把云端已有密码覆盖成空
  await adminStore.load()
  const token = forceSyncToken || (await getForceSyncToken())
  if (forceSyncToken) {
    await db.syncMeta.put({ key: FORCE_SYNC_TOKEN_KEY, value: forceSyncToken })
  }
  return {
    subjects: subjectMap,
    chapters: chapterMap,
    wrongBook: wrongBookMap,
    adminPwdHash: adminStore.getHash(),
    forceSyncToken: token,
  }
}

async function exportSubjectQuestions(subjectId: string): Promise<Record<string, any>> {
  const rows = await db.questions.where('subjectId').equals(subjectId).toArray()
  const map: Record<string, any> = {}
  const now = Date.now()
  for (const q of rows) {
    // 墓碑清理：删除标记超过保留期（90 天）的题目不再导出上云，避免分片被死记录撑大逼近 250KB。
    // 代价：90 天未拉取过该删除的离线设备可能把存活副本重新推上云（复活）——
    // 个人低频多设备场景可接受；本地 tombstone 同步成功后由 purgeSyncedTombstones 硬清除。
    if (isPurgeableTombstone(q, now)) continue
    map[q.id] = q
  }
  return map
}

// ----- 拉取合并 -----

/** 逐条 last-write-wins 合并远端分片到本地 */
async function mergeShardToLocal(shard: QuestionShard): Promise<number> {
  const allRows = Object.values(shard.questions)
  // 坏行跳过并告警：单行类型错误不应让整片 bulkPut 抛错、每轮同步反复失败同一坏分片。
  const rows = allRows.filter((r) => isValidQuestionRow(r, shard.subjectId))
  if (rows.length !== allRows.length) {
    console.warn(
      `[bank-sync] 分片含 ${allRows.length - rows.length} 条不合法题目记录，已跳过（${shard.subjectId}）`,
    )
  }
  if (!rows.length) return 0
  const ids = rows.map((r) => r.id)
  const existing = await db.questions.bulkGet(ids)
  let pulled = 0
  const toPut: Question[] = []
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    const ex = existing[i]
    if (!ex || isRemoteNewer(r, ex)) {
      toPut.push(r)
      pulled++
    } else if (ex && (r.updatedAt || 0) === (ex.updatedAt || 0)) {
      // 平局本地胜出：云端版本与本地不一致，后续需强制推送检测把本地胜出版推上云
      tieWinDirty = true
    }
  }
  if (toPut.length) await db.questions.bulkPut(toPut)
  return pulled
}

/**
 * 合并远端 meta（subjects/chapters）到本地，逐条 last-write-wins。
 * @param prevCloudSubjectIds 上轮本地缓存 manifest 中的科目集合：
 * 孤儿清理只清理「曾在云端 manifest 中出现、现被云端删除」的科目，避免时钟回拨时误杀本机新建科目。
 */
async function mergeMetaToLocal(
  meta: MetaShard,
  prevCloudSubjectIds?: Set<string>,
): Promise<number> {
  let pulled = 0
  const rawSubjects = Object.values(meta.subjects || {})
  const rawChapters = Object.values(meta.chapters || {})
  const subjects = rawSubjects.filter(isValidSyncRow)
  const chapters = rawChapters.filter(isValidSyncRow)
  if (subjects.length !== rawSubjects.length || chapters.length !== rawChapters.length) {
    console.warn('[bank-sync] meta 含不合法记录，已跳过坏行')
  }
  if (subjects.length) {
    const existing = await db.subjects.bulkGet(subjects.map((s) => s.id))
    const toPut = subjects.filter((r, i) => {
      const ex = existing[i]
      if (!ex || isRemoteNewer(r, ex)) return true
      if ((r.updatedAt || 0) === (ex.updatedAt || 0)) tieWinDirty = true
      return false
    })
    if (toPut.length) {
      await db.subjects.bulkPut(toPut)
      pulled += toPut.length
    }
  }
  if (chapters.length) {
    const existing = await db.chapters.bulkGet(chapters.map((c) => c.id))
    const toPut = chapters.filter((r, i) => {
      const ex = existing[i]
      if (!ex || isRemoteNewer(r, ex)) return true
      if ((r.updatedAt || 0) === (ex.updatedAt || 0)) tieWinDirty = true
      return false
    })
    if (toPut.length) {
      await db.chapters.bulkPut(toPut)
      pulled += toPut.length
    }
  }
  // 错题本随 meta 同步（旧云端 meta 无 wrongBook 字段时按空处理，不清空本地）：
  // 与 subjects/chapters 同为逐条 LWW
  const rawWrongBook = meta.wrongBook ? Object.values(meta.wrongBook) : []
  const wrongItems = rawWrongBook.filter(
    (r): r is WrongItem => isValidSyncRow(r) && typeof (r as WrongItem).questionId === 'string',
  )
  if (wrongItems.length !== rawWrongBook.length) {
    console.warn('[bank-sync] meta wrongBook 含不合法记录，已跳过坏行')
  }
  if (wrongItems.length) {
    const existing = await db.wrongBook.bulkGet(wrongItems.map((w) => w.id))
    const toPut = wrongItems.filter((r, i) => {
      const ex = existing[i]
      if (!ex || isRemoteNewer(r, ex)) return true
      if ((r.updatedAt || 0) === (ex.updatedAt || 0)) tieWinDirty = true
      return false
    })
    if (toPut.length) {
      await db.wrongBook.bulkPut(toPut)
      pulled += toPut.length
    }
  }
  // 云端权威：清理「别处已删、tombstone 已被清理」的孤儿题库。
  // 本地存活、但云端 meta 完全不存在的 subject：
  //   - updatedAt ≤ lastBankSyncAt 且曾出现在上轮云端 manifest → 判定远端已删 → 本地软删 + 级联
  //   - 其余（本机新建未推送 / 从未上云 / 时钟回拨）→ 保留，等下一轮推送
  // 限定域是「曾经上云」的科目（prevCloudSubjectIds），无此证据时不清理。
  // 软删而非硬删：下一轮推送会把这些 tombstone 重新带上云，传播给其它漏掉删除的旧设备。
  const cloudSubjectIds = new Set(Object.keys(meta.subjects || {}))
  const lastSync = await getLastBankSyncAt()
  const localSubjects = await db.subjects.toArray()
  const orphanIds = localSubjects
    .filter(
      (s) =>
        !isDeleted(s.deletedAt) &&
        !cloudSubjectIds.has(s.id) &&
        prevCloudSubjectIds?.has(s.id) &&
        (s.updatedAt || 0) <= lastSync,
    )
    .map((s) => s.id)
  if (orphanIds.length) {
    const now = Date.now()
    const tombstone = <T extends SyncRecord>(rows: T[]): T[] =>
      rows
        .filter((r) => !isDeleted(r.deletedAt))
        .map((r) => ({ ...r, deletedAt: now, updatedAt: now }))
    const subjectRows = (await db.subjects.bulkGet(orphanIds)).filter(
      (s): s is NonNullable<typeof s> => !!s,
    )
    await db.subjects.bulkPut(tombstone(subjectRows))
    const chapterRows = await db.chapters.where('subjectId').anyOf(orphanIds).toArray()
    const deadChapters = tombstone(chapterRows)
    if (deadChapters.length) await db.chapters.bulkPut(deadChapters)
    const questionRows = await db.questions.where('subjectId').anyOf(orphanIds).toArray()
    const deadQuestions = tombstone(questionRows)
    if (deadQuestions.length) await db.questions.bulkPut(deadQuestions)
  }

  // 同步管理员密码哈希：以云端为权威源，跨设备共享同一密码
  const { useAdminStore } = await import('@/stores/admin')
  const adminStore = useAdminStore()
  adminStore.applyRemoteHash(meta.adminPwdHash)
  if (meta.forceSyncToken) {
    await db.syncMeta.put({ key: FORCE_SYNC_TOKEN_KEY, value: meta.forceSyncToken })
  }
  return pulled
}

// ----- 推送检测 -----

interface ChangedShard {
  subjectId: string
  index: number
  content: QuestionShard
  hash: string
}

async function detectLocalChanges(
  remoteManifest: BankManifest | null,
  forceFullScan = false,
): Promise<{ meta: MetaShard | null; shards: ChangedShard[]; deletePaths: string[] }> {
  // 云端尚未初始化时必须全量扫描，不能沿用其它部署留下的本地同步水位。
  // forceFullScan：平局本地胜出时水位已跨过对局记录，须全量扫描谁还没上云，就靠分片 hash 比对兜底。
  const lastSync = forceFullScan ? 0 : remoteManifest ? await getLastBankSyncAt() : 0
  const result: { meta: MetaShard | null; shards: ChangedShard[]; deletePaths: string[] } = {
    meta: null,
    shards: [],
    deletePaths: [],
  }

  // 检查 subjects/chapters/wrongBook 变更
  const [changedSubjects, changedChapters, changedWrongBook] = await Promise.all([
    lastSync ? db.subjects.where('updatedAt').above(lastSync).toArray() : db.subjects.toArray(),
    lastSync ? db.chapters.where('updatedAt').above(lastSync).toArray() : db.chapters.toArray(),
    lastSync ? db.wrongBook.where('updatedAt').above(lastSync).toArray() : db.wrongBook.toArray(),
  ])

  // 管理员密码哈希是否与云端不同（设/改密码后需推送）
  const { useAdminStore } = await import('@/stores/admin')
  const adminStore = useAdminStore()
  // 必须先加载，否则未加载时 getHash() 返回空串，会误判 adminChanged
  // 或在 exportMetaShard 里把云端密码覆盖成空
  await adminStore.load()
  const adminChanged = adminStore.getHash() !== adminStore._remoteHash

  if (changedSubjects.length || changedChapters.length || changedWrongBook.length || adminChanged) {
    const exported = await exportMetaShard()
    // meta 回推抑制：pull 合并时远端记录保留远端 updatedAt，会再被水位判定为本地变更，
    // 无脑回推内容相同的 meta 会让服务端白抬 manifest 版本并诱发其它设备 409。
    // 与远端 meta hash 相同即跳过（题目分片侧已有同样的 hash 比对）。
    if (!remoteManifest || (await sha256(JSON.stringify(exported))) !== remoteManifest.meta.hash) {
      result.meta = exported
    }
  }

  // 检查题目变更（按科目）
  const changedQuestions = lastSync
    ? await db.questions.where('updatedAt').above(lastSync).toArray()
    : await db.questions.toArray()
  const affectedSubjects = new Set(changedQuestions.map((q) => q.subjectId))

  for (const subjectId of affectedSubjects) {
    if (!subjectId) continue
    const questions = await exportSubjectQuestions(subjectId)
    const shards = splitIntoShards(subjectId, questions)
    const newShardCount = shards.length
    for (const shard of shards) {
      const hash = await sha256(JSON.stringify(shard))
      const remoteShard = remoteManifest?.shards.find(
        (s) => s.subjectId === subjectId && s.index === shard.index,
      )
      if (!remoteShard || remoteShard.hash !== hash) {
        result.shards.push({ subjectId, index: shard.index, content: shard, hash })
      }
    }
    // 分片泄漏修复：题量减少但未归零时，远端可能残留 index >= 新分片数的旧分片。
    // 这些分片既不更新也不删除，造成存储泄漏 + 流量浪费。
    // 这里把超出新分片数的远端分片加入 deletePaths，保持云端分片数与本地一致。
    if (remoteManifest && newShardCount === 0) {
      // 远端存在但本地已无该 subjectId 的题目 → 科目可能被删除，删除其全部分片
      for (const s of remoteManifest.shards) {
        if (s.subjectId === subjectId) result.deletePaths.push(s.path)
      }
    } else if (remoteManifest) {
      for (const s of remoteManifest.shards) {
        if (s.subjectId === subjectId && s.index >= newShardCount) {
          result.deletePaths.push(s.path)
        }
      }
    }
  }

  // 本地存在但远端 manifest 中缺失的科目分片（首次推送）
  if (remoteManifest) {
    const remoteSubjects = new Set(remoteManifest.shards.map((s) => s.subjectId))
    const localSubjects = await db.subjects.toArray()
    for (const sub of localSubjects) {
      if (!remoteSubjects.has(sub.id)) {
        const questions = await exportSubjectQuestions(sub.id)
        if (Object.keys(questions).length === 0) continue
        const shards = splitIntoShards(sub.id, questions)
        for (const shard of shards) {
          const hash = await sha256(JSON.stringify(shard))
          result.shards.push({ subjectId: sub.id, index: shard.index, content: shard, hash })
        }
      }
    }
  }

  return result
}

/**
 * 本地墓碑硬清除：仅清除「删除时间 ≤ 本轮同步开始时间（syncUpperBound，
 * 说明该删除已在本轮或更早的成功同步中传播）且超过保留期」的记录。
 * 未同步成功的删除（pushError 时水位未推进、本函数不被调用）不会被清除，
 * 避免删除意图还没上云就被本地抹掉、其它设备永远看不到删除。
 */
async function purgeSyncedTombstones(syncUpperBound: number): Promise<void> {
  const cutoff = Date.now() - TOMBSTONE_TTL_MS
  await Promise.all([
    purgeTombstones(db.questions, cutoff, syncUpperBound),
    purgeTombstones(db.subjects, cutoff, syncUpperBound),
    purgeTombstones(db.chapters, cutoff, syncUpperBound),
    purgeTombstones(db.wrongBook, cutoff, syncUpperBound),
  ])
}

async function purgeTombstones<T extends SyncRecord & { id: string }>(
  table: Table<T, string>,
  cutoff: number,
  syncUpperBound: number,
): Promise<void> {
  const rows = await table
    .where('deletedAt')
    .above(0)
    .filter((r) => r.deletedAt <= cutoff && r.deletedAt <= syncUpperBound)
    .toArray()
  if (rows.length) await table.bulkDelete(rows.map((r) => r.id))
}

/** 单附件上限与服务端一致（Vercel 函数请求体上限约 4.5MB，留余量取 4MB），超限跳过不中断整轮 */
const ATTACHMENT_MAX_BYTES = 4 * 1024 * 1024
const ATTACHMENT_HASH_RE = /^[0-9a-f]{64}$/

/**
 * 附件图片同步：内容寻址（hash=内容 SHA-256）不需版本合并，按集合对账即可。
 * 以上云端清单与本地引用集为双边输入：本地有且被存活题目引用 →
 * 上传缺失项；远端有且被引用、本地缺失 → 下载并验哈希后入库。
 * 未被引用的孤儿附件不上传也不下载。任何失败仅告警，
 * 下轮同步按同样的集合对账重试，不吞题库同步结果。
 */
async function syncAttachments(): Promise<{ uploaded: number; downloaded: number }> {
  let uploaded = 0
  let downloaded = 0
  try {
    const listRes = await fetchWithTimeout('/api/attachments?list=1', {
      headers: bankAuthHeaders(),
    })
    if (!listRes.ok) throw new Error(`附件清单拉取失败 (${listRes.status})`)
    const data = (await listRes.json().catch(() => null)) as { hashes?: unknown } | null
    const remoteHashes = new Set<string>(
      Array.isArray(data?.hashes)
        ? data.hashes.filter(
            (h): h is string => typeof h === 'string' && ATTACHMENT_HASH_RE.test(h),
          )
        : [],
    )
    const referenced = new Set<string>()
    await db.questions
      .where('deletedAt')
      .equals(0)
      .each((q) => {
        for (const h of q.attachments ?? []) referenced.add(h)
      })
    for (const hash of referenced) {
      if (remoteHashes.has(hash) || !ATTACHMENT_HASH_RE.test(hash)) continue
      const row = await db.attachments.get(hash)
      if (!row) continue
      if (row.blob.size > ATTACHMENT_MAX_BYTES) {
        console.warn(`[bank-sync] 附件 ${hash} 超过 4MB 上限，跳过上传（跨设备将缺图）`)
        continue
      }
      const res = await fetchWithTimeout(
        `/api/attachments?hash=${hash}`,
        {
          method: 'POST',
          headers: {
            ...bankAuthHeaders(),
            'Content-Type': row.blob.type || 'application/octet-stream',
          },
          body: row.blob,
        },
        60000,
      )
      if (!res.ok) throw new Error(`附件上传失败 (${res.status})`)
      remoteHashes.add(hash)
      uploaded++
    }
    for (const hash of referenced) {
      if (!remoteHashes.has(hash) || !ATTACHMENT_HASH_RE.test(hash)) continue
      if (await db.attachments.get(hash)) continue
      const res = await fetchWithTimeout(
        `/api/attachments?hash=${hash}`,
        {
          headers: bankAuthHeaders(),
        },
        60000,
      )
      if (!res.ok) {
        console.warn(`[bank-sync] 附件下载失败 ${hash} (${res.status})，下轮重试`)
        continue
      }
      const blob = await res.blob()
      if (blob.size > ATTACHMENT_MAX_BYTES) {
        console.warn(`[bank-sync] 附件 ${hash} 超过 4MB 上限，跳过下载`)
        continue
      }
      if ((await sha256(blob)) !== hash) {
        console.warn(`[bank-sync] 附件 ${hash} 哈希校验失败，已丢弃`)
        continue
      }
      await db.attachments.put({ hash, blob, size: blob.size })
      downloaded++
    }
  } catch (e) {
    console.warn('[bank-sync] attachment sync failed', e)
  }
  return { uploaded, downloaded }
}

/**
 * 云端题库同步：哈希增量同步。
 * 1. 拉取远端 manifest（~1 KB）
 * 2. 对比本地缓存 manifest，仅拉取哈希变化的分片
 * 3. 检测本地变更（基于 lastBankSyncAt），仅推送变化的分片
 * 4. 保存最新 manifest
 *
 * 并发调用复用进行中的结果。
 */
export async function syncBank(): Promise<BankSyncResult> {
  const s = useSettingsStore()
  if (!s.loaded) await s.load()
  if (!s.bankSync.enabled) return { pulled: 0, pushed: 0, ok: false }
  if (bankSyncing) {
    // 本轮在途时又被触发：登记尾随重跑，本轮结束自动再跑一轮，不吞触发
    bankSyncDirty = true
    return bankSyncing
  }

  bankSyncing = (async () => {
    // 成功后只能推进到同步开始前，避免同步过程中产生的本地写入被水位跨过去。
    const syncUpperBound = Date.now() - 1
    let pushFailed = false
    try {
      // 1. 拉取远端 manifest
      let remoteManifest = await fetchRemoteManifest()
      let localManifest = await getLocalManifest()

      let pulled = 0
      let shardsPulled = 0

      if (!remoteManifest) {
        // Vercel Blob 尚未初始化：首次推送本地全量并建立分片格式。
        const changes = await detectLocalChanges(null)
        if (changes.shards.length || changes.meta) {
          const newManifest = await putShards({
            version: 2,
            baseManifestUpdatedAt: 0,
            meta: changes.meta || undefined,
            shards: changes.shards.map((c) => ({
              path: shardPath(c.subjectId, c.index),
              content: c.content,
            })),
            deletePaths: changes.deletePaths,
          })
          await saveLocalManifest(newManifest)
          await db.syncMeta.put({ key: 'lastBankSyncAt', value: String(syncUpperBound) })
          const att = await syncAttachments()
          return {
            pulled,
            pushed: changes.shards.length,
            ok: true,
            shardsPulled,
            shardsPushed: changes.shards.length,
            attachmentsUploaded: att.uploaded,
            attachmentsDownloaded: att.downloaded,
          }
        }
        // 本地也无数据：无需推送
        await db.syncMeta.put({ key: 'lastBankSyncAt', value: String(syncUpperBound) })
        return { pulled, pushed: 0, ok: true, shardsPulled, shardsPushed: 0 }
      }

      // 2. 拉取变化的分片
      let forceSyncToken = ''
      let shouldForcePull = false
      if (isMetaChanged(localManifest, remoteManifest)) {
        const metaRes = await fetchWithTimeout(
          `${bankEndpoint()}?shard=${encodeURIComponent(remoteManifest.meta.path)}`,
          {
            headers: bankAuthHeaders(),
          },
        )
        if (metaRes.ok) {
          const meta = (await metaRes.json()) as MetaShard
          forceSyncToken = meta.forceSyncToken || ''
          shouldForcePull = !!forceSyncToken && forceSyncToken !== (await getForceSyncAck())
          pulled += await mergeMetaToLocal(
            meta,
            new Set((localManifest?.shards ?? []).map((s) => s.subjectId)),
          )
        }
      }
      if (shouldForcePull) {
        localManifest = null
      }

      const changedShards = diffManifestShards(localManifest, remoteManifest)
      for (const entry of changedShards) {
        const shard = await fetchShard(entry.path, entry.hash)
        pulled += await mergeShardToLocal(shard)
        shardsPulled++
      }

      // 3. 检测本地变更并推送（仅当本地确有自上次同步后的变更时才扫描，省 DB 开销）
      const lastSync = await getLastBankSyncAt()
      // 管理员密码变化也算「本地变更」——否则「只改密码、没动题目」时这段扫描被跳过，
      // 密码哈希永远推不上云（setPassword 触发的 syncBank 也会在此被短路）。
      const { useAdminStore } = await import('@/stores/admin')
      const adminStore = useAdminStore()
      await adminStore.load()
      const adminChanged = adminStore.getHash() !== adminStore._remoteHash
      const hasLocalChanges =
        lastSync === 0 ||
        adminChanged ||
        tieWinDirty ||
        (await Promise.all([
          db.subjects.where('updatedAt').above(lastSync).count(),
          db.chapters.where('updatedAt').above(lastSync).count(),
          db.questions.where('updatedAt').above(lastSync).count(),
          db.wrongBook.where('updatedAt').above(lastSync).count(),
        ]).then((cs) => cs.some((c) => c > 0)))

      let pushed = 0
      let shardsPushed = 0
      let pushError = ''
      if (hasLocalChanges) {
        // 乐观并发：409 冲突时由 putShardsWithRetry 重拉合并后重试，避免多设备并发推送活锁
        try {
          const result = await putShardsWithRetry(
            async (remote) => {
              const changes = await detectLocalChanges(remote, tieWinDirty)
              const hasChanges = !!(
                changes.shards.length ||
                changes.meta ||
                changes.deletePaths.length
              )
              pushed = changes.shards.length
              shardsPushed = changes.shards.length
              return {
                hasChanges,
                body: {
                  version: 2 as const,
                  baseManifestUpdatedAt: remote?.updatedAt || 0,
                  meta: changes.meta || undefined,
                  shards: changes.shards.map((c) => ({
                    path: shardPath(c.subjectId, c.index),
                    content: c.content,
                  })),
                  deletePaths: changes.deletePaths,
                },
              }
            },
            remoteManifest,
            localManifest,
          )
          if (result) remoteManifest = result
        } catch (e: any) {
          // 重试仍冲突/失败：保留已拉取的合并结果，但不能推进 lastBankSyncAt。
          // 否则本地未推送成功的 updatedAt 会被下一轮同步跳过。
          console.warn('[bank-sync] push failed after retries', e?.message)
          pushFailed = true
          pushError = e?.message || '云端推送失败'
          pushed = 0
          shardsPushed = 0
        }
      }

      // 4. 保存最新 manifest
      await saveLocalManifest(remoteManifest)
      if (!pushError) {
        await db.syncMeta.put({ key: 'lastBankSyncAt', value: String(syncUpperBound) })
        await purgeSyncedTombstones(syncUpperBound).catch((e) =>
          console.warn('[bank-sync] tombstone purge failed', e),
        )
      }
      if (forceSyncToken) {
        await db.syncMeta.put({ key: FORCE_SYNC_ACK_KEY, value: forceSyncToken })
      }

      const att = await syncAttachments()
      return {
        pulled,
        pushed,
        ok: !pushError,
        error: pushError || undefined,
        shardsPulled,
        shardsPushed,
        attachmentsUploaded: att.uploaded,
        attachmentsDownloaded: att.downloaded,
      }
    } catch (e: any) {
      pushFailed = true
      console.warn('[bank-sync] failed', e)
      return { pulled: 0, pushed: 0, ok: false, error: e?.message || '云端同步失败' }
    } finally {
      bankSyncing = null
      if (!pushFailed) tieWinDirty = false
      if (bankSyncDirty) {
        bankSyncDirty = false
        void syncBank()
      }
    }
  })()
  return bankSyncing
}

/** 用当前配置测试云端题库接口连通性（GET meta 一次） */
export async function testBankSync(config: { key: string }): Promise<BankSnapshotMeta> {
  const headers: Record<string, string> = config.key
    ? { Authorization: `Bearer ${config.key}` }
    : {}
  const res = await fetchWithTimeout('/api/bank?meta=1', { headers })
  if (res.status === 401) throw new Error('密钥不匹配')
  if (!res.ok) throw new Error(`接口不可用：${await readErrorMessage(res)} (${res.status})`)
  return await res.json().catch(() => {
    throw new Error('返回内容异常')
  })
}
