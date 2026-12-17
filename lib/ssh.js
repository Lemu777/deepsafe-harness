/**
 * SSH 模式支持：远端路径护栏 + 在 SSH 执行主机上运行的远程函数（prepare / organize）。
 *
 * 复用 dsh 原生执行主机体系（dsh-exec-host + dsh-exec-host-ssh + dsh-tool-exec-host），
 * 不另造 SSH 文件系统：工具调用经 exec.host 路由后，由 dsh 在远端守护进程执行。
 *
 * 注意：传给 `ctx.execHosts.define(fn)` 的函数会以 `fn.toString()` 发往远端，
 * 必须自包含（只引用参数、env 与 JS 内建），不得引用模块级常量/闭包。
 */
import path from 'node:path'
import { PATH_DENIED_CODE } from './paths.js'

export const DEFAULT_SSH_HANDLE = 'deepsafe-ssh'
export const DEFAULT_SSH_QUARANTINE = '~/deepsafe-quarantine'

export function isSshMode(mode) {
  return mode === 'ssh-safe' || mode === 'ssh-full'
}

/** 远端路径是否 Windows 风格（盘符或 UNC）。 */
export function isWindowsRemotePath(p) {
  return typeof p === 'string' && (/^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\'))
}

/** 根据远端 home/root 选择远端路径风格（Linux/macOS 用 posix，Windows 用 win32）。 */
function remotePathModule(sample) {
  return isWindowsRemotePath(sample) ? path.win32 : path.posix
}

/** 把 `~/x` 展开为远端 home 下的绝对路径（自动适配 POSIX / Windows 远端）。 */
export function expandRemotePath(input, home) {
  if (typeof input !== 'string' || input.trim().length === 0) {
    throw new Error('DeepSafe SSH：远端目录配置不能为空')
  }
  const trimmed = input.trim()
  if (trimmed.includes('\0')) throw new Error('DeepSafe SSH：远端目录不能含 NUL 字节')
  if (typeof home !== 'string' || home.trim().length === 0) {
    throw new Error('DeepSafe SSH：无法确定远端 home 目录')
  }
  const homeText = home.trim()
  const pm = remotePathModule(homeText)
  let out = trimmed
  if (trimmed === '~') out = homeText
  else if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    out = pm.join(homeText, trimmed.slice(2))
  }
  if (!pm.isAbsolute(out) || /^[A-Za-z]:[^\\/]/.test(out)) {
    throw new Error(`DeepSafe SSH：远端目录必须是绝对路径或以 ~/ 开头：${input}`)
  }
  return pm.resolve(out)
}

function deny(message) {
  return {
    reason: message,
    info: { name: 'DeepSafePathDenied', code: PATH_DENIED_CODE },
  }
}

function looksAbsolute(input) {
  return /^[A-Za-z]:/.test(input) || input.startsWith('/') || input.startsWith('\\')
}

function remoteInside(root, candidate, pm) {
  const realRoot = pm.resolve(root)
  const abs = pm.resolve(candidate)
  const rel = pm.relative(realRoot, abs)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${pm.sep}`) && !pm.isAbsolute(rel))
}

/**
 * SSH 安全模式的远端路径解析：相对路径必须留在隔离区 root 内；
 * allowAbsolute 为 true 时允许传隔离区内的绝对路径（用于 workdir/path 类参数）。
 * 同时适配 POSIX 远端与 Windows 远端（按 root 的形态自动选择路径规则）。
 */
export function resolveRemoteStrict(root, input, label, { allowAbsolute = false } = {}) {
  if (typeof input !== 'string') throw new Error(`DeepSafe 拒绝：${label} 必须是字符串路径`)
  if (input.includes('\0')) throw new Error(`DeepSafe 拒绝：${label} 含 NUL 字节`)
  const trimmed = input.trim()
  if (trimmed.length === 0) throw new Error(`DeepSafe 拒绝：${label} 不能为空`)
  if (trimmed.startsWith('~')) {
    throw new Error(`DeepSafe 拒绝：${label} 不能使用 ~：${input}`)
  }
  const pm = remotePathModule(root)
  if (looksAbsolute(trimmed)) {
    if (/^[A-Za-z]:/.test(trimmed) && !/^[A-Za-z]:[\\/]/.test(trimmed)) {
      throw new Error(`DeepSafe 拒绝：${label} 不能使用盘符相对路径：${input}`)
    }
    if (!allowAbsolute) {
      throw new Error(`DeepSafe 拒绝：${label} 不能是绝对路径，只能使用隔离区内相对路径：${input}`)
    }
    if (pm === path.posix && !path.posix.isAbsolute(trimmed)) {
      throw new Error(`DeepSafe 拒绝：${label} 不是合法的远端绝对路径：${input}`)
    }
    const abs = pm.resolve(trimmed)
    if (!remoteInside(root, abs, pm)) {
      throw new Error(`DeepSafe 拒绝：${label} 越出 SSH 隔离区：${input}`)
    }
    return abs
  }
  if (trimmed.split(/[\\/]+/).includes('..')) {
    throw new Error(`DeepSafe 拒绝：${label} 不能包含 ".."（越出 SSH 隔离区）：${input}`)
  }
  const abs = pm.resolve(root, trimmed)
  if (!remoteInside(root, abs, pm)) {
    throw new Error(`DeepSafe 拒绝：${label} 越出 SSH 隔离区：${input}`)
  }
  return abs
}

function checkPatchPaths(input, root) {
  if (typeof input !== 'string') return
  for (const line of input.split(/\r?\n/)) {
    const match = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/.exec(line)
    if (match === null) continue
    resolveRemoteStrict(root, match[1].trim(), 'patch path')
  }
}

/**
 * SSH 安全模式的工具参数护栏：镜像本地 guard 的分支，但路径一律按远端隔离区 root 校验。
 * 返回 undefined 表示放行，否则返回与本地 guard 相同形状的拒绝对象。
 */
export function checkRemoteToolCall(name, rawArgs, root) {
  const args = rawArgs !== null && typeof rawArgs === 'object' ? rawArgs : {}
  try {
    const fileKeys = {
      read: ['file_path'],
      write: ['file_path'],
      edit: ['file_path'],
      read_image: ['file_path'],
      str_replace_editor: ['path'],
    }[name]
    if (fileKeys !== undefined) {
      for (const key of fileKeys) {
        if (args[key] === undefined) continue
        resolveRemoteStrict(root, args[key], `${name}.${key}`)
      }
      return undefined
    }
    switch (name) {
      case 'glob':
        if (args.pattern !== undefined) {
          if (typeof args.pattern !== 'string') throw new Error('DeepSafe 拒绝：pattern 必须是字符串路径')
          const trimmed = args.pattern.trim()
          if (trimmed.startsWith('~') || looksAbsolute(trimmed)) {
            throw new Error(`DeepSafe 拒绝：glob.pattern 不能是绝对路径：${args.pattern}`)
          }
          if (trimmed.split(/[\\/]+/).includes('..')) {
            throw new Error(`DeepSafe 拒绝：glob.pattern 不能包含 ".."：${args.pattern}`)
          }
        }
        if (args.path !== undefined) resolveRemoteStrict(root, args.path, 'glob.path', { allowAbsolute: true })
        return undefined
      case 'grep':
        if (args.path !== undefined) resolveRemoteStrict(root, args.path, 'grep.path', { allowAbsolute: true })
        return undefined
      case 'apply_patch':
        checkPatchPaths(args.input, root)
        return undefined
      case 'organize_files':
        if (args.dir !== undefined && args.dir !== '') resolveRemoteStrict(root, args.dir, 'organize_files.dir')
        return undefined
      case 'bash':
        if (args.workdir !== undefined) resolveRemoteStrict(root, args.workdir, 'bash.workdir', { allowAbsolute: true })
        return undefined
      default:
        return undefined
    }
  } catch (err) {
    return deny(err instanceof Error ? err.message : `DeepSafe 拒绝：${String(err)}`)
  }
}

/**
 * 远端函数：确保目标目录存在并返回其规范绝对路径（realpath）。
 * args: { path: string }，env: ExecHostContext（fs + path + cwd）。
 */
export async function sshPrepare(args, env) {
  const target = env.path.resolve(env.cwd, args.path)
  await env.fs.mkdir(target, { recursive: true })
  const stats = await env.fs.stat(target)
  if (!stats.isDirectory()) throw new Error(`不是目录：${target}`)
  let real = await env.fs.realpath(target)
  if (env.path.sep === '\\') {
    if (real.startsWith('\\\\?\\UNC\\')) real = `\\\\${real.slice(8)}`
    else if (real.startsWith('\\\\?\\')) real = real.slice(4)
  }
  return { path: real }
}

/**
 * 远端函数：在 SSH 主机的指定 root 内执行自动分类整理（plan / apply / undo）。
 * 自包含实现（不能引用模块级常量），写入撤销栈 <root>/.deepsafe/organize-undo.json。
 * args: { action: 'plan'|'apply'|'undo', root: string, dir: string }
 */
export async function sshOrganize(args, env) {
  const fs = env.fs
  const path = env.path
  const CATEGORIES = {
    Images: ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.bmp', '.tiff', '.tif', '.svg', '.raw', '.psd', '.ico'],
    Documents: ['.pdf', '.doc', '.docx', '.txt', '.md', '.rtf', '.odt', '.pages', '.tex', '.epub', '.mobi'],
    Spreadsheets: ['.xls', '.xlsx', '.csv', '.tsv', '.ods', '.numbers'],
    Presentations: ['.ppt', '.pptx', '.key', '.odp'],
    Audio: ['.mp3', '.wav', '.flac', '.aac', '.m4a', '.ogg', '.wma', '.aiff', '.opus'],
    Video: ['.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v', '.wmv', '.flv', '.mpg', '.mpeg'],
    Archives: ['.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.xz', '.tgz', '.zst'],
    Code: ['.py', '.js', '.mjs', '.cjs', '.ts', '.jsx', '.tsx', '.java', '.c', '.h', '.cpp', '.hpp', '.rs', '.go', '.rb', '.php', '.swift', '.kt', '.sh', '.bash', '.zsh', '.html', '.css', '.scss', '.json', '.yaml', '.yml', '.toml', '.xml', '.sql', '.ipynb'],
    Installers: ['.dmg', '.pkg', '.exe', '.msi', '.deb', '.rpm', '.appimage', '.apk'],
    Fonts: ['.ttf', '.otf', '.woff', '.woff2', '.ttc'],
    Data: ['.db', '.sqlite', '.sqlite3', '.parquet', '.feather', '.h5', '.hdf5', '.npy', '.npz', '.pkl', '.pickle', '.mat', '.sav', '.dta', '.sas7bdat'],
  }
  const FALLBACK = 'Other'
  const EXT = new Map()
  for (const dir of Object.keys(CATEGORIES)) {
    for (const ext of CATEGORIES[dir]) EXT.set(ext, dir)
  }
  const stripLong = (p) => {
    if (path.sep !== '\\' || typeof p !== 'string') return p
    if (p.startsWith('\\\\?\\UNC\\')) return `\\\\${p.slice(8)}`
    if (p.startsWith('\\\\?\\')) return p.slice(4)
    return p
  }
  const toPosix = (rel) => rel.split(/[\\/]+/).join('/')
  const root = path.resolve(stripLong(args.root))
  const rootKey = (p) => {
    const resolved = path.resolve(stripLong(p))
    return path.sep === '\\' ? resolved.toLowerCase() : resolved
  }
  const inRoot = (candidate) => {
    const rel = path.relative(root, candidate)
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  }
  const canonical = async (p) => {
    let current = path.resolve(p)
    const rest = []
    for (;;) {
      try {
        const real = stripLong(await fs.realpath(current))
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
  const safeRelative = (input, label) => {
    if (typeof input !== 'string') throw new Error(`DeepSafe 拒绝：${label} 必须是字符串路径`)
    if (input.includes('\0')) throw new Error(`DeepSafe 拒绝：${label} 含 NUL 字节`)
    const trimmed = input.trim()
    if (
      trimmed.startsWith('~')
      || path.isAbsolute(trimmed)
      || /^[A-Za-z]:/.test(trimmed)
      || trimmed.startsWith('\\\\')
    ) {
      throw new Error(`DeepSafe 拒绝：${label} 不能是绝对路径、带盘符或 ~：${input}`)
    }
    if (trimmed.split(/[\\/]+/).includes('..')) {
      throw new Error(`DeepSafe 拒绝：${label} 不能包含 ".."：${input}`)
    }
    return trimmed
  }
  const strict = async (input, label) => {
    if (input === '' || input === '.') return { abs: root, rel: '.' }
    const rel = safeRelative(input, label)
    const candidate = path.resolve(root, rel)
    if (!inRoot(candidate)) throw new Error(`DeepSafe 拒绝：${label} 越出目录：${input}`)
    const real = await canonical(candidate)
    if (!inRoot(real)) throw new Error(`DeepSafe 拒绝：${label} 经符号链接指向目录外：${input}`)
    return { abs: real, rel: path.relative(root, real) || '.' }
  }
  const classify = (filename) => {
    const ext = path.extname(filename).toLowerCase()
    return EXT.get(ext) ?? FALLBACK
  }
  const freeName = async (dirAbs, filename) => {
    let candidate = filename
    let counter = 1
    for (;;) {
      try {
        await fs.lstat(path.join(dirAbs, candidate))
        const ext = path.extname(filename)
        const base = filename.slice(0, filename.length - ext.length)
        candidate = `${base} (${counter})${ext}`
        counter += 1
      } catch (err) {
        if (err.code === 'ENOENT') return candidate
        throw err
      }
    }
  }
  const scanFiles = async (absDir, rootRel) => {
    const entries = await fs.readdir(absDir, { withFileTypes: true })
    const files = []
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      if (!entry.isFile()) continue
      files.push({
        name: entry.name,
        fromRel: toPosix(rootRel === '.' ? entry.name : path.join(rootRel, entry.name)),
      })
    }
    files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    return files
  }
  const plan = async (dirInput) => {
    const target = await strict(dirInput, 'organize.dir')
    const stats = await fs.stat(target.abs)
    if (!stats.isDirectory()) throw new Error(`不是目录：${dirInput || '.'}`)
    const files = await scanFiles(target.abs, target.rel)
    const items = []
    for (const file of files) {
      const category = classify(file.name)
      const to = toPosix(target.rel === '.' ? path.join(category, file.name) : path.join(target.rel, category, file.name))
      items.push({ from: file.fromRel, to, category })
    }
    return { root, dir: target.rel === '.' ? '' : toPosix(target.rel), items, skipped: 0 }
  }
  const store = path.join(root, '.deepsafe', 'organize-undo.json')
  const loadUndo = async () => {
    try {
      const data = JSON.parse(await fs.readFile(store, 'utf8'))
      return Array.isArray(data.batches) ? data.batches : []
    } catch (err) {
      if (err.code === 'ENOENT') return []
      throw err
    }
  }
  const saveUndo = async (batches) => {
    await fs.mkdir(path.dirname(store), { recursive: true })
    await fs.writeFile(store, JSON.stringify({ batches: batches.slice(-20) }, null, 2))
  }
  if (args.action === 'plan') return plan(args.dir ?? '')
  if (args.action === 'apply') {
    const conflict = args.conflict ?? 'rename'
    if (conflict !== 'rename' && conflict !== 'skip' && conflict !== 'fail') {
      throw new Error(`DeepSafe 整理：未知的冲突策略：${String(conflict)}（可选 rename / skip / fail）`)
    }
    const computed = await plan(args.dir ?? '')
    const planned = []
    for (const item of computed.items) {
      const src = await strict(item.from, 'organize.from')
      const dstDir = await strict(path.posix.dirname(item.to), 'organize.to')
      planned.push({ item, src, dstDir, targetAbs: path.join(dstDir.abs, path.posix.basename(item.to)) })
    }
    const exists = async (target) => {
      try {
        await fs.lstat(target)
        return true
      } catch (err) {
        if (err.code === 'ENOENT') return false
        throw err
      }
    }
    const conflicts = []
    if (conflict !== 'rename') {
      for (const entry of planned) {
        if (await exists(entry.targetAbs)) conflicts.push(entry)
      }
      if (conflict === 'fail' && conflicts.length > 0) {
        throw new Error(`整理冲突：目标已存在 ${conflicts.length} 个文件（${conflicts.map((c) => c.item.to).join('、')}）；未移动任何文件`)
      }
    }
    const conflictSet = new Set(conflicts.map((entry) => entry.item.from))
    const moves = []
    const skippedItems = []
    for (const entry of planned) {
      if (conflict === 'skip' && conflictSet.has(entry.item.from)) {
        skippedItems.push({
          from: entry.item.from,
          to: entry.item.to,
          category: entry.item.category,
          reason: 'exists',
        })
        continue
      }
      await fs.mkdir(entry.dstDir.abs, { recursive: true })
      const targetName = conflict === 'rename'
        ? await freeName(entry.dstDir.abs, path.posix.basename(entry.item.to))
        : path.posix.basename(entry.item.to)
      const targetAbs = path.join(entry.dstDir.abs, targetName)
      await fs.rename(entry.src.abs, targetAbs)
      moves.push({ from: entry.item.from, to: toPosix(path.relative(computed.root, targetAbs)) })
    }
    if (moves.length > 0) {
      const batches = await loadUndo()
      batches.push({ root, time: new Date().toISOString(), moves })
      await saveUndo(batches)
    }
    return { ...computed, moved: moves.length, moves, skipped: skippedItems.length, skippedItems }
  }
  if (args.action === 'undo') {
    const batches = await loadUndo()
    let index = -1
    for (let i = batches.length - 1; i >= 0; i -= 1) {
      if (rootKey(batches[i].root) === rootKey(root)) {
        index = i
        break
      }
    }
    if (index === -1) return { restored: 0, skipped: 0, moves: [] }
    const batch = batches.splice(index, 1)[0]
    const restored = []
    let skipped = 0
    for (const move of [...batch.moves].reverse()) {
      const current = await strict(move.to, 'undo.to')
      const originalDir = await strict(path.posix.dirname(move.from), 'undo.from')
      try {
        await fs.lstat(current.abs)
      } catch (err) {
        if (err.code === 'ENOENT') {
          skipped += 1
          continue
        }
        throw err
      }
      await fs.mkdir(originalDir.abs, { recursive: true })
      const originalName = path.posix.basename(move.from)
      const targetName = await freeName(originalDir.abs, originalName)
      await fs.rename(current.abs, path.join(originalDir.abs, targetName))
      restored.push({ from: move.to, to: toPosix(path.relative(root, path.join(originalDir.abs, targetName))) })
    }
    await saveUndo(batches)
    return { restored: restored.length, skipped, moves: restored }
  }
  throw new Error(`未知的 organize action：${String(args.action)}`)
}
