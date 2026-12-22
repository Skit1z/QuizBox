/**
 * 带超时的 fetch 包装。
 * 浏览器 fetch 没有默认超时：单个请求挂起会让依赖它的流程
 * （如同步的 bankSyncing 闩锁）永远无法 settle。统一在这里加 AbortController 超时，
 * 超时抛普通 Error（保留原始 AbortError 为 cause），外部 signal 传入时合并转发。
 */
export async function fetchWithTimeout(
  input: string | URL,
  init: RequestInit = {},
  timeoutMs = 30000,
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const external = init.signal
  const onExternalAbort = () => controller.abort()
  if (external) {
    if (external.aborted) controller.abort()
    else external.addEventListener('abort', onExternalAbort, { once: true })
  }
  try {
    return await fetch(input, { ...init, signal: controller.signal })
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError' && !external?.aborted) {
      throw new Error(`请求超时（${timeoutMs / 1000}s）`, { cause: e })
    }
    throw e
  } finally {
    clearTimeout(timer)
    external?.removeEventListener('abort', onExternalAbort)
  }
}
