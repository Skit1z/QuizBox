// Vercel Serverless Function：云端题库存储（跨设备共享）
//
// v2：按科目分片 + 哈希增量同步。
//   quizbox/manifest.json           (~1 KB, 索引)
//   quizbox/meta.json               (~0.5 KB, subjects + chapters)
//   quizbox/shard_sub_<subjectId>_<index>.json  (<250 KB, 题目分片)
//
// 部署前需在 Vercel 项目里创建一个 Blob store（Storage → Blob → Create），
// 它会自动注入 BLOB_READ_WRITE_TOKEN 环境变量。
// 必须设置 BANK_KEY 作为共享密钥：未设置时服务端 fail-closed（503），
// 因为 Vercel 函数是公网端点，curl 等非浏览器请求不受同源约束，
// 「未设置即可同步」等于任何人可读写整个云端题库。
// 可选设置 ADMIN_PWD_HASH（口令存储哈希）把管理员口令权威钉在服务端：
// 设置后 meta 中不一致的 adminPwdHash 将被拒绝写入（403）。

import { del, get, put, BlobNotFoundError } from '@vercel/blob'
import type { IncomingMessage, ServerResponse } from 'http'

interface VercelRequest extends IncomingMessage {
  query: Record<string, string | string[] | undefined>
  body: any
}

interface VercelResponse extends ServerResponse {
  status: (code: number) => VercelResponse
  json: (data: any) => void
  send: (data: any) => void
}

export const config = { runtime: 'nodejs' }

const PREFIX = 'quizbox/'
const MANIFEST_PATH = `${PREFIX}manifest.json`
const META_PATH = `${PREFIX}meta.json`
const SHARD_PATH_RE = /^quizbox\/shard_sub_[A-Za-z0-9_-]+_\d+\.json$/
const SUBJECT_ID_RE = /^[A-Za-z0-9_-]+$/
const MAX_REQUEST_BYTES = 4 * 1024 * 1024
const MAX_SHARD_BYTES = 250 * 1024

const BLOB_OPTS = {
  access: 'private' as const,
  contentType: 'application/json',
  addRandomSuffix: false,
  // @vercel/blob 2.x 起 put() 默认禁止覆盖已存在的 blob；本服务始终写固定路径
  // （manifest/meta/分片），必须显式允许覆盖，否则每次推送都 500「blob already exists」。
  allowOverwrite: true,
}

// ===== 通用 Blob 读写 =====

async function readJson<T = any>(path: string): Promise<T | null> {
  // 仅「文件不存在」视为空；网络/权限异常必须上抛，
  // 否则清单损坏会被当成「未初始化」，客户端据此全量覆盖云端清单造成数据丢失。
  const blob = await get(path, { access: 'private' }).catch((e: unknown) => {
    if (e instanceof BlobNotFoundError) return null
    throw e
  })
  if (!blob?.stream) return null
  const text = await new Response(blob.stream).text()
  if (!text) return null
  // JSON 损坏同样上抛，不静默当空（与 api/docs.ts 一致）。
  return JSON.parse(text) as T
}

async function writeJson(path: string, body: string) {
  await put(path, body, BLOB_OPTS)
}

// SHA-256（Node Web Crypto，Vercel Node runtime 支持）
async function sha256(text: string): Promise<string> {
  const buf = new TextEncoder().encode(text)
  const digest = await crypto.subtle.digest('SHA-256', buf)
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

// ===== Manifest / Shards =====

interface ShardEntry {
  path: string
  subjectId: string
  index: number
  hash: string
  size: number
  count: number
  updatedAt: number
}

interface BankManifest {
  version: 2
  updatedAt: number
  meta: { path: string; hash: string; size: number }
  shards: ShardEntry[]
}

interface MetaShard {
  subjects: Record<string, any>
  chapters: Record<string, any>
  wrongBook?: Record<string, any>
  adminPwdHash?: string
  forceSyncToken?: string
}

interface QuestionShard {
  subjectId: string
  index: number
  questions: Record<string, any>
}

/** 读取远端 manifest，若不存在返回 null */
async function readManifest(): Promise<BankManifest | null> {
  return await readJson<BankManifest>(MANIFEST_PATH)
}

async function writeManifest(m: BankManifest) {
  await writeJson(MANIFEST_PATH, JSON.stringify(m))
}

async function blobMeta(manifest: BankManifest | null) {
  const meta = manifest ? await readJson<MetaShard>(META_PATH) : null
  return {
    exists: !!manifest,
    pathname: MANIFEST_PATH,
    size: manifest ? JSON.stringify(manifest).length : 0,
    uploadedAt: new Date().toISOString(),
    tableCounts: {
      subjects: Object.keys(meta?.subjects || {}).length,
      chapters: Object.keys(meta?.chapters || {}).length,
      wrongBook: Object.keys(meta?.wrongBook || {}).length,
      questions: manifest?.shards.reduce((sum, shard) => sum + shard.count, 0) || 0,
    },
  }
}

function setCors(res: VercelResponse) {
  // Web/PWA 与 API 同源部署在 Vercel，不开放跨域调用。
  res.setHeader('Access-Control-Allow-Methods', 'GET,PUT,OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization')
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  setCors(res)
  if (req.method === 'OPTIONS') {
    res.status(204).end()
    return
  }

  // BANK_KEY 必配且 fail-closed：未配置时拒绝一切读写（503），
  // 已配置时 GET/PUT 均须携带 Bearer 密钥（含 meta 中的 adminPwdHash 不再对匿名者可见）。
  const key = process.env.BANK_KEY
  if (!key) {
    res
      .status(503)
      .json({ error: '服务端未配置 BANK_KEY，云端题库同步已禁用，请在 Vercel 环境变量中设置' })
    return
  }
  const auth = String(req.headers['authorization'] || '')
  if (auth !== `Bearer ${key}`) {
    res.status(401).json({ error: '未授权：密钥不匹配' })
    return
  }

  try {
    if (req.method === 'GET') {
      return await handleGet(req, res)
    }
    if (req.method === 'PUT') {
      return await handlePut(req, res)
    }
    res.status(405).json({ error: 'method not allowed' })
  } catch (e: any) {
    console.error('[bank] handler error', e)
    // 500 只回通用文案：内部错误细节（路径/库报错）不应直出给客户端。
    res.status(500).json({ error: '云端题库存储错误' })
  }
}

// ===== GET =====

async function handleGet(req: VercelRequest, res: VercelResponse) {
  const q = req.query || {}
  const manifest = await readManifest()

  // ?manifest=1：只返回索引（~1 KB），增量同步核心入口
  if (q.manifest === '1') {
    res.status(200).json({ ok: true, manifest: manifest || null })
    return
  }

  // ?shard=path：返回指定分片内容
  if (typeof q.shard === 'string') {
    const shardPath = q.shard
    // 安全校验：只允许读取 quizbox/shard_* 题目分片，或 meta.json
    // （meta 含 subjects/chapters/admin 密码哈希，是同步必需的元数据分片）
    if (!SHARD_PATH_RE.test(shardPath) && shardPath !== META_PATH) {
      res.status(400).json({ error: '非法的分片路径' })
      return
    }
    const shard = await readJson(shardPath)
    if (!shard) {
      res.status(404).json({ error: '分片不存在' })
      return
    }
    res.status(200).json(shard)
    return
  }

  // ?meta=1：设置页连通性与题量统计
  if (q.meta === '1') {
    res.status(200).json({ ok: true, ...(await blobMeta(manifest)) })
    return
  }

  res.status(400).json({ error: '缺少 manifest、shard 或 meta 查询参数' })
}

// ===== PUT =====

interface BankPutRequest {
  /** 客户端版本标识，2 = 分片增量 */
  version?: number
  /** 客户端基于的远端 manifest.updatedAt，用于乐观并发控制 */
  baseManifestUpdatedAt?: number
  /** 需要更新的 meta（可选，无变化则不传） */
  meta?: MetaShard
  /** 需要更新的分片（仅传变化的） */
  shards?: Array<{ path: string; content: QuestionShard }>
  /** 需要删除的分片路径（科目被删除时） */
  deletePaths?: string[]
}

async function handlePut(req: VercelRequest, res: VercelResponse) {
  const body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {})
  if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) {
    res.status(413).json({ error: '请求体超过 4MB 限制' })
    return
  }
  let parsed: BankPutRequest
  try {
    parsed = JSON.parse(body)
  } catch {
    res.status(400).json({ error: '请求体不是合法 JSON' })
    return
  }

  if (parsed.version !== 2) {
    res.status(400).json({ error: '仅支持 version=2 的 Vercel 分片同步协议' })
    return
  }

  if (parsed.shards !== undefined && !Array.isArray(parsed.shards)) {
    res.status(400).json({ error: 'shards 必须是数组' })
    return
  }
  if (parsed.deletePaths !== undefined && !Array.isArray(parsed.deletePaths)) {
    res.status(400).json({ error: 'deletePaths 必须是数组' })
    return
  }
  if (parsed.meta && (!isRecord(parsed.meta.subjects) || !isRecord(parsed.meta.chapters))) {
    res.status(400).json({ error: 'meta 结构不合法' })
    return
  }
  // 逐条校验 meta 记录：id 与键一致、updatedAt 为数值。
  // 坏记录进云端会毒化所有设备（merge 抛错/被当作 LWW 永久胜者），必须在入库前拦截。
  if (parsed.meta) {
    for (const rec of [
      ...Object.values(parsed.meta.subjects),
      ...Object.values(parsed.meta.chapters),
    ]) {
      if (
        !isRecord(rec) ||
        typeof rec.id !== 'string' ||
        typeof rec.updatedAt !== 'number' ||
        (rec.deletedAt !== undefined && rec.deletedAt !== null && typeof rec.deletedAt !== 'number')
      ) {
        res.status(400).json({ error: 'meta 含不合法的记录（id/updatedAt 类型错误）' })
        return
      }
    }
    for (const [key, rec] of Object.entries(parsed.meta.subjects)) {
      if (!isRecord(rec) || rec.id !== key) {
        res.status(400).json({ error: `meta subject id 与键不一致：${key}` })
        return
      }
    }
    for (const [key, rec] of Object.entries(parsed.meta.chapters)) {
      if (!isRecord(rec) || rec.id !== key) {
        res.status(400).json({ error: `meta chapter id 与键不一致：${key}` })
        return
      }
    }
    // 错题本随 meta 同步：逐条校验 id 与键一致、updatedAt/questionId 类型正确，
    // 坏记录同样不得进云端毒化其它设备。
    if (parsed.meta.wrongBook !== undefined) {
      if (!isRecord(parsed.meta.wrongBook)) {
        res.status(400).json({ error: 'meta wrongBook 结构不合法' })
        return
      }
      for (const [key, rec] of Object.entries(parsed.meta.wrongBook)) {
        if (
          !isRecord(rec) ||
          rec.id !== key ||
          typeof rec.updatedAt !== 'number' ||
          typeof rec.questionId !== 'string'
        ) {
          res.status(400).json({ error: `meta wrongBook 含不合法的记录：${key}` })
          return
        }
      }
    }
  }
  for (const shard of parsed.shards || []) {
    const expectedPath = `quizbox/shard_sub_${shard.content?.subjectId}_${shard.content?.index}.json`
    const shardBody = JSON.stringify(shard.content)
    if (
      !SHARD_PATH_RE.test(shard.path) ||
      !SUBJECT_ID_RE.test(shard.content?.subjectId || '') ||
      !Number.isInteger(shard.content?.index) ||
      shard.content.index < 0 ||
      shard.path !== expectedPath ||
      !isRecord(shard.content?.questions)
    ) {
      res.status(400).json({ error: `分片结构或路径不合法：${shard.path}` })
      return
    }
    if (Buffer.byteLength(shardBody) > MAX_SHARD_BYTES) {
      res.status(413).json({ error: `分片超过 250KB：${shard.path}` })
      return
    }
    // 逐条校验题目记录：id 与键一致、subjectId 与分片一致、updatedAt/stem 类型正确。
    for (const [qid, q] of Object.entries(shard.content.questions)) {
      if (
        !isRecord(q) ||
        q.id !== qid ||
        q.subjectId !== shard.content.subjectId ||
        typeof q.updatedAt !== 'number' ||
        typeof q.stem !== 'string'
      ) {
        res.status(400).json({ error: `分片含不合法的题目记录：${shard.path}` })
        return
      }
    }
  }
  // deletePaths 逐项校验：非法项直接拒绝整请求，避免静默过滤却仍抬高版本号掩盖客户端 bug。
  if (parsed.deletePaths?.some((p) => typeof p !== 'string' || !SHARD_PATH_RE.test(p))) {
    res.status(400).json({ error: 'deletePaths 含非法路径' })
    return
  }

  // ===== v2 增量推送 =====
  // 乐观并发控制：由于 Vercel Blob 当前不支持内置事务锁，此处 handlePut 在 readManifest() 后进行比对，
  // 并在 hasChanges 时 writeManifest()，属于典型的 Read-Check-Write 乐观锁实现，在高并发时存在写覆盖的竞态漏洞。
  // 在当前应用场景中，因多端并发 PUT 概率极低且客户端有 last-write-wins 自主合并，此限制在设计上是可接受的。
  let manifest = await readManifest()

  if (typeof parsed.baseManifestUpdatedAt !== 'number') {
    res.status(400).json({ error: '缺少 baseManifestUpdatedAt' })
    return
  }

  // 乐观并发控制：baseManifestUpdatedAt 不匹配 → 409，要求客户端重拉合并
  if (
    manifest &&
    typeof parsed.baseManifestUpdatedAt === 'number' &&
    parsed.baseManifestUpdatedAt !== manifest.updatedAt
  ) {
    res.status(409).json({
      error: '远端 manifest 已被其他设备更新，请重新拉取合并',
      manifest,
    })
    return
  }

  // 首次推送或不存在 manifest：初始化空结构
  if (!manifest) {
    manifest = {
      version: 2,
      updatedAt: 0,
      meta: { path: META_PATH, hash: '', size: 0 },
      shards: [],
    }
  }

  const shardEntries: ShardEntry[] = manifest.shards

  // 1. 写入 meta 分片
  if (parsed.meta) {
    // 防御：旧版本/无密码客户端推送的 meta 不含（或为空）adminPwdHash，
    // 不能让它把云端已有的管理员密码哈希抹掉。仅当本次带了非空哈希才覆盖，
    // 否则保留云端现有值——与客户端 applyRemoteHash 的「空值不覆盖」对称，
    // 杜绝混版客户端互相清空密码。
    if (!parsed.meta.adminPwdHash) {
      const existingMeta = await readJson<MetaShard>(META_PATH)
      if (existingMeta?.adminPwdHash) parsed.meta.adminPwdHash = existingMeta.adminPwdHash
    }
    // 服务端钉扎管理员口令哈希（可选环境变量 ADMIN_PWD_HASH）：
    // 设置后任何与之不一致的哈希都拒绝写入，持 BANK_KEY 者也不能直接 PUT 改口令接管。
    const pinnedAdminHash = process.env.ADMIN_PWD_HASH
    if (pinnedAdminHash && parsed.meta.adminPwdHash !== pinnedAdminHash) {
      res.status(403).json({ error: '管理员口令与服务端配置不一致，拒绝写入 meta' })
      return
    }
    const metaBody = JSON.stringify(parsed.meta)
    const hash = await sha256(metaBody)
    await writeJson(META_PATH, metaBody)
    manifest.meta = { path: META_PATH, hash, size: Buffer.byteLength(metaBody) }
  }

  // 2. 写入变化的题目分片，更新 manifest 中对应 entry
  if (parsed.shards?.length) {
    for (const s of parsed.shards) {
      if (!SHARD_PATH_RE.test(s.path)) {
        res.status(400).json({ error: `非法的分片路径：${s.path}` })
        return
      }
      const shardBody = JSON.stringify(s.content)
      const hash = await sha256(shardBody)
      await writeJson(s.path, shardBody)
      const questions = s.content?.questions || {}
      const count = Object.keys(questions).length
      const updatedAt = Object.values(questions).reduce(
        (max: number, q: any) => Math.max(max, Number(q?.updatedAt || 0)),
        0,
      )
      const entry: ShardEntry = {
        path: s.path,
        subjectId: s.content.subjectId,
        index: s.content.index,
        hash,
        size: Buffer.byteLength(shardBody),
        count,
        updatedAt,
      }
      const idx = shardEntries.findIndex(
        (e) => e.subjectId === entry.subjectId && e.index === entry.index,
      )
      if (idx >= 0) shardEntries[idx] = entry
      else shardEntries.push(entry)
    }
  }

  // 3. 删除分片（科目被删除时）
  if (parsed.deletePaths?.length) {
    const valid = parsed.deletePaths.filter((p) => SHARD_PATH_RE.test(p))
    if (valid.length) {
      await del(valid).catch(() => {})
      for (const p of valid) {
        const idx = shardEntries.findIndex((e) => e.path === p)
        if (idx >= 0) shardEntries.splice(idx, 1)
      }
    }
  }

  // 4. 写入新 manifest（仅当有实际变更时；无变更则不写，省一次 put）
  // 存在「有效变更」才算数：deletePaths 已保证全合法，shards/meta 非空即有变更。
  const hasChanges = !!parsed.meta || !!parsed.shards?.length || !!parsed.deletePaths?.length
  if (hasChanges) {
    // 版本号单调递增：同毫秒两次写旧实现会得到相同 updatedAt 使乐观锁失效。
    manifest.updatedAt = Math.max(Date.now(), (manifest.updatedAt || 0) + 1)
    manifest.shards = shardEntries.sort((a, b) =>
      a.subjectId < b.subjectId ? -1 : a.subjectId > b.subjectId ? 1 : a.index - b.index,
    )
    await writeManifest(manifest)
  }

  res.status(200).json({ ok: true, manifest })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
