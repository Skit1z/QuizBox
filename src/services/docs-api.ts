import { useSettingsStore } from '@/stores/settings'
import { fetchWithTimeout } from '@/utils/http'
import type { DocMeta, DocRecord, DocsManifest } from '@/types'

/**
 * 文档资料云端 API 客户端。
 * 路由:/api/docs(文档 CRUD)+ /api/docs?action=upload-image(图片上传)。
 * 全部操作(含 GET 清单/正文)都带 BANK_KEY(Authorization: Bearer),
 * 复用 settings.bankSync.key(服务端已改为必配 fail-closed,GET 不再开放)。
 */

const DOCS_ENDPOINT = '/api/docs'
// 图片走同一函数 + query 分流:Vercel 文件路由下 /api/docs.ts 只匹配 /api/docs,
// 子路径 /api/docs/img 无对应函数入口会 404,故用 query 参数在同一函数内分流。
const IMG_ENDPOINT = '/api/docs?action=upload-image'

/** 获取鉴权头;未配置 BANK_KEY 时返回空对象(服务端会以 503 拒绝,错误信息会提示去设置页配置) */
function authHeaders(): Record<string, string> {
  const s = useSettingsStore()
  return s.bankSync.key ? { Authorization: `Bearer ${s.bankSync.key}` } : {}
}

/** 判断是否已配置写操作所需密钥(用于 UI 禁用上传按钮) */
export function hasWriteAuth(): boolean {
  const s = useSettingsStore()
  // 若服务端未设 BANK_KEY 则无需本地 key;但客户端无法预知,统一要求有 key 才允许写
  return !!s.bankSync.key
}

async function readError(res: Response): Promise<string> {
  const data = await res.json().catch(() => null)
  return data?.error || data?.message || res.statusText || `HTTP ${res.status}`
}

/** 上传单张图片,返回 public URL(服务端按 hash 去重,客户端无需算 hash) */
export async function uploadImage(img: Blob): Promise<string> {
  const form = new FormData()
  form.append('file', img, `img.${guessExt(img.type)}`)
  const res = await fetchWithTimeout(IMG_ENDPOINT, {
    method: 'POST',
    headers: authHeaders(),
    body: form,
  })
  if (!res.ok) throw new Error(await readError(res))
  const data = await res.json()
  return data.url as string
}

/** 上传文档主体:已渲染 HTML + meta(带清单复查:服务端清单写入非原子,条目被并发覆盖时重试一次) */
export async function uploadDoc(meta: DocMeta, html: string): Promise<DocMeta> {
  const post = async (): Promise<DocMeta> => {
    const res = await fetchWithTimeout(
      DOCS_ENDPOINT,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ meta, html }),
      },
      60000,
    )
    if (!res.ok) throw new Error(await readError(res))
    const data = await res.json()
    return data.doc as DocMeta
  }
  const doc = await post()
  // 复查清单里是否真的有这一条：并发上传时后写者的清单可能覆盖先写者的条目。
  const manifest = await listDocs().catch(() => null)
  if (manifest && !manifest.docs.some((d) => d.id === meta.id)) {
    await post()
  }
  return doc
}

/** 读清单 */
export async function listDocs(): Promise<DocsManifest> {
  const res = await fetchWithTimeout(DOCS_ENDPOINT, { headers: authHeaders() })
  if (!res.ok) throw new Error(await readError(res))
  const data = await res.json()
  return data.manifest as DocsManifest
}

/** 读单个文档主体 */
export async function fetchDoc(id: string): Promise<DocRecord> {
  const res = await fetchWithTimeout(`${DOCS_ENDPOINT}?id=${encodeURIComponent(id)}`, {
    headers: authHeaders(),
  })
  if (!res.ok) throw new Error(await readError(res))
  const data = await res.json()
  return data.doc as DocRecord
}

/** 删除文档 */
export async function deleteDoc(id: string): Promise<void> {
  const res = await fetchWithTimeout(`${DOCS_ENDPOINT}?id=${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: authHeaders(),
  })
  if (!res.ok) throw new Error(await readError(res))
}

function guessExt(mime: string): string {
  if (mime.includes('png')) return 'png'
  if (mime.includes('jpeg') || mime.includes('jpg')) return 'jpg'
  if (mime.includes('gif')) return 'gif'
  if (mime.includes('webp')) return 'webp'
  if (mime.includes('svg')) return 'svg'
  return 'png'
}
