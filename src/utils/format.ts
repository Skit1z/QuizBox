/**
 * 格式化答案展示文本（判断题 T/F 显示为正确/错误）。
 * 原在 QuestionCard 与 QuizRunner 各一份实现，收敛到 utils。
 */
export function formatAnswerValue(value: string | string[], type: string): string {
  if (type !== 'judge') {
    return Array.isArray(value) ? value.join('、') : value
  }
  const display = (item: string) => {
    const normalized = item.trim().toUpperCase()
    if (normalized === 'T') return '正确'
    if (normalized === 'F') return '错误'
    return item
  }
  return Array.isArray(value) ? value.map(display).join('、') : display(value)
}

/** 格式化字节数为人类可读字符串(B / KB / MB) */
export function fmtSize(bytes: number): string {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
  return (bytes / 1024 / 1024).toFixed(1) + ' MB'
}
