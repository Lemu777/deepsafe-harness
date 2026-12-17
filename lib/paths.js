/**
 * DeepSafe 路径护栏（纯 Node 标准库）。
 *
 * 规则（对模型传入的路径参数）：
 * 1. 只能是相对路径；绝对路径、`~`、NUL 一律拒绝。
 * 2. 任何路径分段都不能是 `..`。
 * 3. 解析（含符号链接 realpath）后必须仍位于项目根目录内，否则拒绝。
 *
 * 对内部已受信任的绝对路径（如 shell 的 workdir），提供 `isInsideRoot` 做包含校验。
 */
import fs from 'node:fs'
import path from 'node:path'

export const PATH_DENIED_CODE = 'DEEPSAFE_PATH_DENIED'

export class PathDeniedError extends Error {
  constructor(message) {
    super(message)
    this.name = 'PathDeniedError'
    this.code = PATH_DENIED_CODE
  }
}

/** 校验模型传入的路径字符串：必须是不含 `..` 的相对路径。 */
export function assertSafeRelative(input, label = 'path') {
  if (typeof input !== 'string') {
    throw new PathDeniedError(`DeepSafe 拒绝：${label} 必须是字符串路径`)
  }
  if (input.includes('\0')) {
    throw new PathDeniedError(`DeepSafe 拒绝：${label} 含 NUL 字节`)
  }
  const trimmed = input.trim()
  if (trimmed.length === 0) {
    throw new PathDeniedError(`DeepSafe 拒绝：${label} 不能为空`)
  }
  if (trimmed.startsWith('~')) {
    throw new PathDeniedError(`DeepSafe 拒绝：${label} 不能使用 ~（只允许项目内相对路径）：${input}`)
  }
  if (
    path.isAbsolute(trimmed)
    || /^[A-Za-z]:/.test(trimmed)
    || trimmed.startsWith('\\\\')
    || trimmed.startsWith('//')
  ) {
    throw new PathDeniedError(`DeepSafe 拒绝：${label} 不能是绝对路径或带盘符，只能使用项目内相对路径：${input}`)
  }
  const segments = trimmed.split(/[\\/]+/)
  if (segments.includes('..')) {
    throw new PathDeniedError(`DeepSafe 拒绝：${label} 不能包含 ".."（越界）：${input}`)
  }
  return trimmed
}

/**
 * Windows 的 realpath 可能返回 `\\?\C:\...` / `\\?\UNC\server\share` 长路径前缀；
 * 统一剥离，保证与 sandboxPolicy 提供的普通路径可比较（POSIX 原样返回）。
 */
export function normalizeRealPath(p, platform = process.platform) {
  if (platform !== 'win32' || typeof p !== 'string') return p
  if (p.startsWith('\\\\?\\UNC\\')) return `\\\\${p.slice(8)}`
  if (p.startsWith('\\\\?\\')) return p.slice(4)
  return p
}

/** 把可能不存在的路径规范化：对最深已存在祖先取 realpath，再拼回剩余段。 */
export function canonicalize(p) {
  let current = path.resolve(p)
  const rest = []
  for (;;) {
    try {
      const real = normalizeRealPath(fs.realpathSync.native(current))
      return rest.length === 0 ? real : path.join(real, ...rest.reverse())
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err
      const parent = path.dirname(current)
      if (parent === current) return path.resolve(p)
      rest.push(path.basename(current))
      current = parent
    }
  }
}

/** target 是否位于 root 内（两者均应为绝对路径；Windows 下大小写不敏感由 path.win32 处理）。 */
export function isInsideRoot(root, target) {
  const from = normalizeRealPath(path.resolve(root))
  const to = normalizeRealPath(path.resolve(target))
  const rel = path.relative(from, to)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

/** root 的规范 realpath。 */
export function canonicalRoot(root) {
  if (typeof root !== 'string' || root.length === 0) {
    throw new PathDeniedError('DeepSafe 拒绝：没有可用的项目工作目录')
  }
  return normalizeRealPath(fs.realpathSync.native(path.resolve(root)))
}

/**
 * 在项目根内解析一个模型传入的相对路径，返回 { abs, rel }。
 * abs 为规范化后的真实路径；越界/绝对/`..`/`~`/符号链接逃逸全部抛出 PathDeniedError。
 */
export function resolveStrict(root, input, label = 'path') {
  const rel = assertSafeRelative(input, label)
  const realRoot = canonicalRoot(root)
  const candidate = path.resolve(realRoot, rel)
  if (!isInsideRoot(realRoot, candidate)) {
    throw new PathDeniedError(`DeepSafe 拒绝：${label} 越出项目目录：${input}`)
  }
  const canonical = canonicalize(candidate)
  if (!isInsideRoot(realRoot, canonical)) {
    throw new PathDeniedError(`DeepSafe 拒绝：${label} 经符号链接指向项目外：${input}`)
  }
  const relOut = path.relative(realRoot, canonical).split(path.sep).join('/')
  return { abs: canonical, rel: relOut === '' ? '.' : relOut }
}

/**
 * 校验绝对路径是否位于 root 内（用于 shell workdir 这类宿主侧参数）。
 * 允许模型传相对路径，此时按 root 解析。
 */
export function resolveWorkdir(root, input, label = 'workdir') {
  if (typeof input !== 'string' || input.trim().length === 0) return undefined
  const trimmed = input.trim()
  if (trimmed.includes('\0')) throw new PathDeniedError(`DeepSafe 拒绝：${label} 含 NUL 字节`)
  const realRoot = canonicalRoot(root)
  const abs = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(realRoot, trimmed)
  const canonical = canonicalize(abs)
  // 项目根或传入路径可能经过符号链接（例如 macOS 的 /tmp -> /private/tmp）。
  // 先规范化再比较，否则同一条合法路径会因别名不同被误判为越界。
  if (!isInsideRoot(realRoot, canonical)) {
    throw new PathDeniedError(`DeepSafe 拒绝：${label} 越出项目目录：${input}`)
  }
  return canonical
}
