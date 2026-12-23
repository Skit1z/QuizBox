// Vercel Serverless Function：题目附件图片跨设备同步（内容寻址存储）
//
// 存储布局（独立命名空间，不碰 quizbox/ 与 docs/）：
//   attachments/<sha256-hex>   附件二进制本体（private，客户端 hash 即内容 SHA-256）
//
// 接口（均需 Bearer BANK_KEY，与 bank/docs 同一共享密钥，fail-closed）：
//   GET  /api/attachments?list=1        → { hashes: string[] } 远端附件清单
//   GET  /api/attachments?hash=<hex>    → 二进制本体
//   POST /api/attachments?hash=<hex>    → 上传本体（raw body，上限 4MB，服务端复算哈希校验）
//
// 内容寻址使同步退化为集合对账：客户端比对清单与本地引用集，
// 缺哪边补哪边，无版本合并问题；哈希复算防止以假 hash 写入任意内容。

import { BlobNotFoundError, get, list, put } from '@vercel/blob'
import type { IncomingMessage, ServerResponse } from 'http'

interface VercelRequest extends IncomingMessage {
  query: Record<string, string | string[] | undefined>
}

interface VercelResponse extends ServerResponse {
  status: (code: number) => VercelResponse
  json: (body: unknown) => VercelResponse
}

export const config = { runtime: 'nodejs' }

const PREFIX = 'attachments/'
const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024
const HASH_RE = /^[0-9a-f]{64}$/

async function sha256Hex(buf: Buffer): Promise<string> {
  const copy = new Uint8Array(buf.length)
  copy.set(buf)
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer)
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

function setCors(res: VercelResponse) {
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization')
}

/** 校验鉴权（BANK_KEY 必配，fail-closed）：与 bank/docs 一致 */
function checkAuth(req: VercelRequest, res: VercelResponse): boolean {
  const key = process.env.BANK_KEY
  if (!key) {
    res
      .status(503)
      .json({ error: '服务端未配置 BANK_KEY，附件同步已禁用，请在 Vercel 环境变量中设置' })
    return false
  }
  if (String(req.headers['authorization'] || '') !== `Bearer ${key}`) {
    res.status(401).json({ error: '未授权：密钥不匹配' })
    return false
  }
  return true
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  setCors(res)
  if (req.method === 'OPTIONS') {
    res.status(204).end()
    return
  }
  if (!checkAuth(req, res)) return

  try {
    if (req.method === 'GET') return await handleGet(req, res)
    if (req.method === 'POST') return await handlePost(req, res)
    res.status(405).json({ error: 'method not allowed' })
  } catch (e) {
    console.error('[attachments] handler error', e)
    res.status(500).json({ error: '附件存储错误' })
  }
}

async function handleGet(req: VercelRequest, res: VercelResponse) {
  const q = req.query || {}

  if (q.list === '1') {
    const hashes: string[] = []
    let cursor: string | undefined
    do {
      const page = await list({ prefix: PREFIX, limit: 1000, cursor })
      for (const blob of page.blobs) {
        const hash = blob.pathname.slice(PREFIX.length)
        if (HASH_RE.test(hash)) hashes.push(hash)
      }
      cursor = page.hasMore ? page.cursor : undefined
    } while (cursor)
    res.status(200).json({ ok: true, hashes })
    return
  }

  const hash = typeof q.hash === 'string' ? q.hash : ''
  if (!HASH_RE.test(hash)) {
    res.status(400).json({ error: '非法的附件哈希' })
    return
  }
  const blob = await get(`${PREFIX}${hash}`, { access: 'private' }).catch((e: unknown) => {
    if (e instanceof BlobNotFoundError) return null
    throw e
  })
  if (!blob?.stream) {
    res.status(404).json({ error: '附件不存在' })
    return
  }
  const buf = Buffer.from(await new Response(blob.stream).arrayBuffer())
  res.status(200)
  res.setHeader('Content-Type', blob.headers.get('content-type') || 'application/octet-stream')
  res.setHeader('Content-Length', String(buf.length))
  res.end(buf)
}

async function handlePost(req: VercelRequest, res: VercelResponse) {
  const hash = typeof req.query?.hash === 'string' ? req.query.hash : ''
  if (!HASH_RE.test(hash)) {
    res.status(400).json({ error: '非法的附件哈希' })
    return
  }
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const c = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
    chunks.push(c)
    total += c.length
    if (total > MAX_ATTACHMENT_BYTES) {
      res.status(413).json({ error: '附件超过 4MB 限制' })
      return
    }
  }
  const buf = Buffer.concat(chunks)
  if (buf.length === 0) {
    res.status(400).json({ error: '附件内容为空' })
    return
  }
  // 内容寻址校验：声明的 hash 必须与实际内容一致，否则拒绝入库
  if ((await sha256Hex(buf)) !== hash) {
    res.status(400).json({ error: '附件哈希与内容不一致' })
    return
  }
  await put(`${PREFIX}${hash}`, buf, {
    access: 'private',
    contentType: String(req.headers['content-type'] || 'application/octet-stream'),
    allowOverwrite: true,
    addRandomSuffix: false,
  })
  res.status(200).json({ ok: true, hash })
}
