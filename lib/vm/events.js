/**
 * 追加式 JSONL 事件日志与敏感字段脱敏（借鉴 OpenHands 的 action/observation 事件流，独立实现）。
 * 日志只能写到项目内 artifactDir/runs/<runId>/events.jsonl；runId/file 禁止路径分隔符与 `..`。
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { resolveStrict } from '../paths.js'

const SENSITIVE_KEY = /authorization|password|passwd|secret|token|api[_-]?key|private[_-]?key|ssh[_-]?key|cookie|set-cookie/i
const SAFE_NAME = /^[A-Za-z0-9._-]+$/

function cleanString(text) {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, '[REDACTED]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED]')
}

/** 递归脱敏：敏感 key 整体替换，Buffer 不留字节，字符串剥离常见凭据形态。 */
export function sanitizeEvent(value, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return cleanString(value)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'function' || typeof value === 'symbol') return undefined
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return `[binary ${value.byteLength} bytes]`
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Error) {
    return { name: value.name, message: cleanString(value.message), code: value.code }
  }
  if (typeof value !== 'object') return cleanString(String(value))
  if (seen.has(value)) return '[circular]'
  if (depth > 12) return '[max-depth]'
  seen.add(value)
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeEvent(item, seen, depth + 1))
  }
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    out[key] = SENSITIVE_KEY.test(key) ? '[REDACTED]' : sanitizeEvent(item, seen, depth + 1)
  }
  return out
}

function assertSafeName(name, label) {
  if (typeof name !== 'string' || name.length === 0 || name === '.' || name === '..' || !SAFE_NAME.test(name)) {
    throw new Error(`DeepSafe 事件日志：${label} 只能包含字母、数字、点、下划线、连字符`)
  }
}

export function createEventLog({
  root,
  artifactDir = '.deepsafe/vm',
  runId = 'default',
  file = 'events.jsonl',
  now = () => new Date().toISOString(),
} = {}) {
  if (typeof root !== 'string' || root.length === 0) throw new Error('DeepSafe 事件日志：缺少项目根目录 root')
  assertSafeName(runId, 'runId')
  assertSafeName(file, 'file')
  const base = resolveStrict(root, artifactDir, 'vm.artifactDir')
  const relPath = path.posix.join(
    base.rel === '.' ? '' : base.rel,
    'runs',
    runId,
    file,
  )
  const target = resolveStrict(root, relPath, 'vm.eventLog')
  const filePath = target.abs
  const dirPath = path.dirname(filePath)

  let seq = 0
  let queue = Promise.resolve()

  function append(event = {}) {
    if (event === null || typeof event !== 'object' || Array.isArray(event)) {
      return Promise.reject(new Error('DeepSafe 事件日志：event 必须是对象'))
    }
    seq += 1
    const record = { ...sanitizeEvent(event), seq, ts: now() }
    const line = `${JSON.stringify(record)}\n`
    const write = queue.then(async () => {
      await fsp.mkdir(dirPath, { recursive: true })
      await fsp.appendFile(filePath, line, 'utf8')
    })
    queue = write.catch(() => {})
    return write.then(() => record)
  }

  async function read() {
    try {
      const text = await fsp.readFile(filePath, 'utf8')
      return text.split('\n').filter((line) => line.length > 0).map((line) => JSON.parse(line))
    } catch (err) {
      if (err.code === 'ENOENT') return []
      throw err
    }
  }

  return {
    filePath,
    relPath: target.rel,
    append,
    read,
    sanitize: sanitizeEvent,
  }
}
