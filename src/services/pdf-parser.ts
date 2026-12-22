/**
 * PDF 文件解析：调用飞桨 PaddleOCR 云 API（异步任务模式）。
 * 流程：上传 PDF → 轮询任务状态 → 下载 JSONL 结果 → 拼接 Markdown + 图片。
 */

import { sha256 } from '@/utils/hash'
import { fetchWithTimeout } from '@/utils/http'
import type { ParsedImage } from './docx-images'

const JOB_URL = 'https://paddleocr.aistudio-app.com/api/v2/ocr/jobs'
const MODEL = 'PaddleOCR-VL-1.6'
const POLL_INTERVAL = 5000
const MAX_POLL_COUNT = 120 // 最多 10 分钟

export interface PdfParseResult {
  text: string
  html: string
  images: ParsedImage[]
  /** 解析不完整时的告警（如坏行被跳过、图片下载失败被移除），无则为空数组 */
  warnings?: string[]
}

export interface PdfParseProgress {
  state: 'pending' | 'running' | 'done' | 'failed'
  totalPages?: number
  extractedPages?: number
}

export async function parsePdf(
  file: File,
  token: string,
  onProgress?: (p: PdfParseProgress) => void,
): Promise<PdfParseResult> {
  if (!token) {
    throw new Error('未配置 PaddleOCR Token，请在设置中填写')
  }

  const jobId = await submitJob(file, token)
  const jsonlUrl = await pollUntilDone(jobId, token, onProgress)
  return await fetchResults(jsonlUrl)
}

async function submitJob(file: File, token: string): Promise<string> {
  const form = new FormData()
  form.append('file', file)
  form.append('model', MODEL)
  form.append(
    'optionalPayload',
    JSON.stringify({
      useDocOrientationClassify: false,
      useDocUnwarping: false,
      useChartRecognition: false,
    }),
  )

  const res = await fetchWithTimeout(
    JOB_URL,
    {
      method: 'POST',
      headers: { Authorization: `bearer ${token}` },
      body: form,
    },
    120000,
  )

  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new Error(`OCR 提交失败 (${res.status}): ${detail.slice(0, 200)}`)
  }

  const data = await res.json()
  const jobId = data?.data?.jobId
  if (!jobId) throw new Error('OCR 返回异常：缺少 jobId')
  return jobId
}

async function pollUntilDone(
  jobId: string,
  token: string,
  onProgress?: (p: PdfParseProgress) => void,
): Promise<string> {
  for (let i = 0; i < MAX_POLL_COUNT; i++) {
    await sleep(POLL_INTERVAL)

    const res = await fetchWithTimeout(`${JOB_URL}/${jobId}`, {
      headers: { Authorization: `bearer ${token}` },
    })
    if (!res.ok) throw new Error(`OCR 状态查询失败 (${res.status})`)

    const { data } = await res.json()
    const state: string = data.state

    if (state === 'pending') {
      onProgress?.({ state: 'pending' })
    } else if (state === 'running') {
      onProgress?.({
        state: 'running',
        totalPages: data.extractProgress?.totalPages,
        extractedPages: data.extractProgress?.extractedPages,
      })
    } else if (state === 'done') {
      onProgress?.({
        state: 'done',
        extractedPages: data.extractProgress?.extractedPages,
      })
      const jsonlUrl = data.resultUrl?.jsonUrl
      if (!jsonlUrl) throw new Error('OCR 完成但缺少结果链接')
      return jsonlUrl
    } else if (state === 'failed') {
      throw new Error(`OCR 识别失败: ${data.errorMsg || '未知错误'}`)
    }
  }
  throw new Error('OCR 超时，请稍后重试')
}

async function fetchResults(jsonlUrl: string): Promise<PdfParseResult> {
  const res = await fetchWithTimeout(jsonlUrl, {}, 120000)
  if (!res.ok) throw new Error(`下载 OCR 结果失败 (${res.status})`)

  const text = await res.text()
  const lines = text.trim().split('\n').filter(Boolean)

  const allTextParts: string[] = []
  const allImages: ParsedImage[] = []
  const imgTasks: Promise<{ idx: number; hash: string; blob: Blob } | null>[] = []
  const warnings: string[] = []
  let imgIdx = 0
  let failedLines = 0

  for (const line of lines) {
    // 逐行容错：一行坏 JSONL（截断/空行变体）不应让前面所有页成果全丢
    let parsed: {
      result?: {
        layoutParsingResults?: Array<{
          markdown?: { text?: string; images?: Record<string, unknown> }
        }>
      }
    }
    try {
      parsed = JSON.parse(line) as typeof parsed
    } catch {
      failedLines++
      continue
    }
    const { result } = parsed
    if (!result?.layoutParsingResults) continue

    for (const layout of result.layoutParsingResults) {
      const md = layout.markdown
      if (!md) continue

      let pageText = md.text || ''

      // 收集图片下载任务，稍后并行执行
      if (md.images && typeof md.images === 'object') {
        for (const [imgPath, imgUrl] of Object.entries(md.images)) {
          const placeholder = `[IMG_${imgIdx}]`
          pageText = pageText.replaceAll(`![](${imgPath})`, placeholder)
          pageText = pageText.replaceAll(imgPath, placeholder)

          const idx = imgIdx++
          imgTasks.push(
            fetchWithTimeout(imgUrl as string, {}, 60000)
              .then(async (r) => {
                if (!r.ok) return null
                const blob = await r.blob()
                const hash = await sha256(blob)
                return { idx, hash, blob } as const
              })
              .catch(() => null),
          )
        }
      }

      allTextParts.push(pageText)
    }
  }

  // 并行下载所有图片
  const imgResults = await Promise.all(imgTasks)
  const missingImages = imgResults.filter((r) => !r).length
  if (failedLines > 0) warnings.push(`${failedLines} 页 OCR 结果损坏，已跳过`)
  if (missingImages > 0) {
    warnings.push(`${missingImages} 张图片下载失败，对应题目图示将缺失`)
  }
  const remap = new Map<number, number>()
  for (const r of imgResults) {
    if (!r) continue
    remap.set(r.idx, allImages.length)
    allImages.push({ hash: r.hash, blob: r.blob })
  }

  const finalText = allTextParts.join('\n\n').replace(/\[IMG_(\d+)\]/g, (_, rawIdx: string) => {
    const nextIdx = remap.get(Number(rawIdx))
    return nextIdx === undefined ? '' : `[IMG_${nextIdx}]`
  })
  if (warnings.length) console.warn('[pdf-parser]', warnings.join('；'))
  return {
    text: finalText,
    html: finalText,
    images: allImages,
    warnings,
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}
