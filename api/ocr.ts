// Vercel Serverless Function：PaddleOCR 同源代理（解决浏览器 CORS）
//
// PaddleOCR 云 API 不返回 Access-Control-Allow-Origin，浏览器直连必被拦
// （见 docs/known-issues-cors.md）。本函数把整条 OCR 链路转发到同源：
//   POST /api/ocr/jobs              提交任务（multipart 原样转发）
//   GET  /api/ocr/jobs              列表探测（设置页 Token 测试用）
//   GET  /api/ocr/jobs/:jobId       轮询任务状态
//   GET  /api/ocr/result?url=<enc>  下载结果 JSONL / 结果图片
//
// 鉴权双层：Authorization: Bearer <BANK_KEY> 管代理本身（防开放代理被滥用，
// fail-closed 与 bank/docs 一致）；x-ocr-token 管用户自身的 PaddleOCR Token，
// 由本函数补成上游的 Authorization 后转发，Token 本身不落服务端存储。
// result 转发目标由客户端提供，故额外做 SSRF 防护：仅 https 且拒绝
// 私网/回环/链路本地/云元数据地址段。PDF 上传受 Vercel 函数请求体上限
// （约 4.5MB）约束，大于此限制的 PDF 需在桌面端处理。

import type { IncomingMessage, ServerResponse } from 'http'

interface VercelRequest extends IncomingMessage {
  query: Record<string, string | string[] | undefined>
}

interface VercelResponse extends ServerResponse {
  status: (code: number) => VercelResponse
  json: (body: unknown) => VercelResponse
}

export const config = { runtime: 'nodejs' }

const UPSTREAM = 'https://paddleocr.aistudio-app.com'
const JOBS_PATH = '/api/v2/ocr/jobs'
const MAX_BODY_BYTES = 20 * 1024 * 1024

function setCors(res: VercelResponse) {
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Ocr-Token')
}

/** 校验代理鉴权（BANK_KEY 必配，fail-closed）：与 bank/docs 一致 */
function checkAuth(req: VercelRequest, res: VercelResponse): boolean {
  const key = process.env.BANK_KEY
  if (!key) {
    res
      .status(503)
      .json({ error: '服务端未配置 BANK_KEY，OCR 代理已禁用，请在 Vercel 环境变量中设置' })
    return false
  }
  if (String(req.headers['authorization'] || '') !== `Bearer ${key}`) {
    res.status(401).json({ error: '未授权：密钥不匹配' })
    return false
  }
  return true
}

async function passthrough(res: VercelResponse, upstream: Response): Promise<void> {
  const buf = Buffer.from(await upstream.arrayBuffer())
  res.status(upstream.status)
  res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/octet-stream')
  res.setHeader('Content-Length', String(buf.length))
  res.end(buf)
}

/** SSRF 防护：目标必须是公网 https 地址，拒绝私网/回环/链路本地（含云元数据 169.254.169.254） */
function isPublicHttpsUrl(raw: string): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol !== 'https:') return false
  const host = url.hostname.toLowerCase()
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host === '::1' ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    host.startsWith('169.254.') ||
    host.startsWith('172.')
  ) {
    // 172.16.0.0/12 之外还有公网 172.32+，逐段判断避免误杀
    if (host.startsWith('172.')) {
      const second = Number(host.split('.')[1])
      if (!(second >= 16 && second <= 31)) return true
    }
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
    const pathname = new URL(req.url || '/', 'http://localhost').pathname
    const token = String(req.headers['x-ocr-token'] || '')

    // 结果/图片下载：目标 URL 由客户端提供（OCR 服务回传的 resultUrl 与图片直链）
    if (req.method === 'GET' && pathname === '/api/ocr/result') {
      const target = typeof req.query?.url === 'string' ? req.query.url : ''
      if (!isPublicHttpsUrl(target)) {
        res.status(400).json({ error: '非法的结果下载地址' })
        return
      }
      const upstream = await fetch(target)
      return await passthrough(res, upstream)
    }

    const jobMatch = pathname.match(/^\/api\/ocr\/jobs(?:\/([A-Za-z0-9_-]+))?$/)
    if (!jobMatch || !token) {
      // 无 jobId 的探测（设置页 Token 测试）同样需要 Token 才能向上游验证
      res.status(400).json({ error: '请求路径或 x-ocr-token 不合法' })
      return
    }
    const upstreamUrl = jobMatch[1]
      ? `${UPSTREAM}${JOBS_PATH}/${jobMatch[1]}`
      : `${UPSTREAM}${JOBS_PATH}`
    const authHeader = { Authorization: `bearer ${token}` }

    if (req.method === 'GET') {
      const upstream = await fetch(upstreamUrl, { headers: authHeader })
      return await passthrough(res, upstream)
    }
    if (req.method === 'POST' && !jobMatch[1]) {
      // multipart 原样转发：不解析 body，仅收集原始字节并保留 boundary
      const chunks: Buffer[] = []
      let total = 0
      for await (const chunk of req) {
        const c = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
        chunks.push(c)
        total += c.length
        if (total > MAX_BODY_BYTES) {
          res.status(413).json({ error: '上传文件超过 20MB 限制' })
          return
        }
      }
      const upstream = await fetch(upstreamUrl, {
        method: 'POST',
        headers: {
          ...authHeader,
          'Content-Type': String(req.headers['content-type'] || 'multipart/form-data'),
        },
        body: Buffer.concat(chunks),
      })
      return await passthrough(res, upstream)
    }
    res.status(405).json({ error: 'method not allowed' })
  } catch (e) {
    console.error('[ocr] handler error', e)
    res.status(500).json({ error: 'OCR 代理错误' })
  }
}
