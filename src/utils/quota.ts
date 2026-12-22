export interface TypeStatLike {
  type: string
  available: number
}

/** 题型配额：全量可用数（自测默认全量） */
export function quotasFromAvailable<T extends string>(
  stats: TypeStatLike[],
): Partial<Record<T, number>> {
  const quotas: Partial<Record<T, number>> = {}
  for (const item of stats) quotas[item.type as T] = item.available
  return quotas
}

/** 题型配额：轮询分配 total 个名额（考试默认按题型均分，不超过各题型可用数） */
export function buildDefaultQuotas<T extends string>(
  stats: TypeStatLike[],
  total: number,
): Partial<Record<T, number>> {
  const quotas: Partial<Record<T, number>> = {}
  const totalAvailable = stats.reduce((sum, item) => sum + item.available, 0)
  let remaining = Math.min(total, totalAvailable)
  for (const item of stats) quotas[item.type as T] = 0
  while (remaining > 0) {
    let changed = false
    for (const item of stats) {
      const current = quotas[item.type as T] || 0
      if (current >= item.available) continue
      quotas[item.type as T] = current + 1
      remaining--
      changed = true
      if (remaining <= 0) break
    }
    if (!changed) break
  }
  return quotas
}

/** 配额钳制：不小于 0、不大于可用数 */
export function clampQuota(available: number, value: number): number {
  return Math.max(0, Math.min(available, Math.floor(Number(value)) || 0))
}
