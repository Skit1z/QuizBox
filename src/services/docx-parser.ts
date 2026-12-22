import mammoth from 'mammoth'
import { sha256 } from '@/utils/hash'
import type { ParsedImage } from './docx-images'

export interface DocxParseResult {
  /** 纯文本（保留段落，图片位置用 [图] 占位） */
  text: string
  /** HTML 文本（含 img 标签，便于 AI 理解结构） */
  html: string
  images: ParsedImage[]
}

/**
 * 解析 .docx 文件。文本中图片位置以 [IMG_n] 占位，对应 images[n]。
 */
export async function parseDocx(file: File): Promise<DocxParseResult> {
  const arrayBuffer = await file.arrayBuffer()

  let htmlResult
  try {
    htmlResult = await mammoth.convertToHtml({ arrayBuffer })
  } catch {
    // 损坏/非法 docx 统一提示，不让 mammoth 原始错误文本直达上层（与 doc-render 一致）
    throw new Error('Word 文档格式无法解析，请确认文件完整')
  }

  // 从 HTML 中提取 base64 图片
  const images: ParsedImage[] = []
  let html = htmlResult.value
  const placeholders: string[] = []
  let idx = 0
  const matches = [...html.matchAll(/<img[^>]+src="data:([^;]+);base64,([^"]+)"[^>]*\/?>/g)]
  for (const m of matches) {
    const mime = m[1]
    const base64 = m[2]
    const bytes = base64ToBytes(base64)
    const blob = new Blob([bytes], { type: mime })
    const hash = await sha256(blob)
    images.push({ hash, blob })
    placeholders.push(`[IMG_${idx}]`)
    idx++
  }
  let imgIdx = 0
  html = html.replace(
    /<img[^>]+src="data:([^;]+);base64,([^"]+)"[^>]*\/?>/g,
    () => placeholders[imgIdx++] || '',
  )

  // 从 HTML 提取纯文本，避免二次解析
  const text = htmlToText(html)

  return { text, html, images }
}

function htmlToText(html: string): string {
  return (
    html
      // Word 自动编号经 Mammoth 转成 ol/li；若直接剥标签，题号和题目边界都会消失。
      // 每个有序列表项补一个合成题号即可触发规则分块，真实序号不参与最终题目数据。
      .replace(/<ol(?:\s[^>]*)?>\s*<li(?:\s[^>]*)?>/gi, '\n\n1. ')
      .replace(/<\/li>\s*<\/ol>/gi, '\n\n')
      .replace(/<\/?li(?:\s[^>]*)?>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>\s*<p[^>]*>/gi, '\n\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&nbsp;/g, ' ')
      .trim()
  )
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64)
  const len = bin.length
  const bytes = new Uint8Array(len)
  for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}
