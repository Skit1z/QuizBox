/** 计算字符串/内容的 SHA-256 哈希（用于附件去重、题目去重） */
export async function sha256(data: string | Blob): Promise<string> {
  const buf = typeof data === 'string' ? new TextEncoder().encode(data) : await data.arrayBuffer()
  const digest = await crypto.subtle.digest('SHA-256', buf)
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

// ===== 管理员口令哈希（PBKDF2 + 随机盐） =====
// 存储格式：pbkdf2$<迭代次数>$<salt-base64>$<hash-base64>
// 旧格式（64 位十六进制裸 SHA-256）仅在 verify 时兼容识别：
// 存量口令可继续验证，setPassword 一律写入新格式，下次改密即完成迁移。
// 旧裸 SHA-256 无盐可被彩虹表/GPU 高速破解，新口令的盐+60 万次迭代把离线爆破成本抬高几个数量级。

const PBKDF2_ITERATIONS = 600_000
const PBKDF2_SALT_BYTES = 16
const PBKDF2_KEY_BITS = 256

function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin)
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

async function derivePasswordKey(
  password: string,
  salt: Uint8Array,
  iterations: number,
): Promise<Uint8Array> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  )
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations },
    keyMaterial,
    PBKDF2_KEY_BITS,
  )
  return new Uint8Array(bits)
}

/** 生成新格式口令哈希：pbkdf2$iterations$salt$hash */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(PBKDF2_SALT_BYTES))
  const hash = await derivePasswordKey(password, salt, PBKDF2_ITERATIONS)
  return `pbkdf2$${PBKDF2_ITERATIONS}$${bytesToBase64(salt)}$${bytesToBase64(hash)}`
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

/** 验证口令：新格式走 PBKDF2 重导比对；旧格式（64 hex）走裸 SHA-256（兼容迁移期） */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  if (!stored) return false
  if (stored.startsWith('pbkdf2$')) {
    const parts = stored.split('$')
    if (parts.length !== 4) return false
    const iterations = Number(parts[1])
    if (!Number.isInteger(iterations) || iterations <= 0) return false
    try {
      const expected = base64ToBytes(parts[3])
      const actual = await derivePasswordKey(password, base64ToBytes(parts[2]), iterations)
      return constantTimeEqual(actual, expected)
    } catch {
      return false
    }
  }
  if (/^[0-9a-f]{64}$/.test(stored)) {
    return (await sha256(password)) === stored
  }
  return false
}
