/**
 * 项目内自动分类整理：按扩展名把文件移入分类子目录，支持预览(plan)/执行(apply)/撤销(undo)。
 * 所有路径都经 `resolveStrict` 校验，只动当前项目目录第一层的普通文件，不递归、不碰隐藏文件。
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { canonicalRoot, resolveStrict } from './paths.js'
import { appDataDir } from './appdirs.js'

/** 分类表：目录名 → 扩展名（小写，含点）。 */
export const CATEGORIES = [
  { dir: 'Images', exts: ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.bmp', '.tiff', '.tif', '.svg', '.raw', '.psd', '.ico'] },
  { dir: 'Documents', exts: ['.pdf', '.doc', '.docx', '.txt', '.md', '.rtf', '.odt', '.pages', '.tex', '.epub', '.mobi'] },
  { dir: 'Spreadsheets', exts: ['.xls', '.xlsx', '.csv', '.tsv', '.ods', '.numbers'] },
  { dir: 'Presentations', exts: ['.ppt', '.pptx', '.key', '.odp'] },
  { dir: 'Audio', exts: ['.mp3', '.wav', '.flac', '.aac', '.m4a', '.ogg', '.wma', '.aiff', '.opus'] },
  { dir: 'Video', exts: ['.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v', '.wmv', '.flv', '.mpg', '.mpeg'] },
  { dir: 'Archives', exts: ['.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.xz', '.tgz', '.zst'] },
  { dir: 'Code', exts: ['.py', '.js', '.mjs', '.cjs', '.ts', '.jsx', '.tsx', '.java', '.c', '.h', '.cpp', '.hpp', '.rs', '.go', '.rb', '.php', '.swift', '.kt', '.sh', '.bash', '.zsh', '.html', '.css', '.scss', '.json', '.yaml', '.yml', '.toml', '.xml', '.sql', '.ipynb'] },
  { dir: 'Installers', exts: ['.dmg', '.pkg', '.exe', '.msi', '.deb', '.rpm', '.appimage', '.apk'] },
  { dir: 'Fonts', exts: ['.ttf', '.otf', '.woff', '.woff2', '.ttc'] },
  { dir: 'Data', exts: ['.db', '.sqlite', '.sqlite3', '.parquet', '.feather', '.h5', '.hdf5', '.npy', '.npz', '.pkl', '.pickle', '.mat', '.sav', '.dta', '.sas7bdat'] },
]

export const FALLBACK_CATEGORY = 'Other'
export const CONFLICT_POLICIES = ['rename', 'skip', 'fail']

function normalizeConflict(value) {
  const conflict = value === undefined || value === null ? 'rename' : value
  if (!CONFLICT_POLICIES.includes(conflict)) {
    throw new Error(`DeepSafe 整理：未知的冲突策略：${String(conflict)}（可选 rename / skip / fail）`)
  }
  return conflict
}

const EXT_TO_CATEGORY = new Map()
for (const { dir, exts } of CATEGORIES) {
  for (const ext of exts) EXT_TO_CATEGORY.set(ext, dir)
}

/** 根据文件名返回分类目录名。 */
export function classifyName(filename) {
  const ext = path.extname(filename).toLowerCase()
  return EXT_TO_CATEGORY.get(ext) ?? FALLBACK_CATEGORY
}

/** dsh 数据目录（与 dsh 的 DSH_HOME 约定一致；默认落在平台应用数据目录，不写用户主目录）。 */
export function dshHome(env = process.env, platform = process.platform, homedir = os.homedir()) {
  return env.DSH_HOME && env.DSH_HOME.trim().length > 0
    ? path.resolve(env.DSH_HOME)
    : path.join(appDataDir({ platform, env, homedir }), 'dsh-home')
}

export function undoStorePath(home = dshHome()) {
  return path.join(home, 'deepsafe', 'organize-undo.json')
}

function toPosix(rel) {
  return rel.split(/[\\/]+/).join('/')
}

/** 项目根比较键：Windows 文件系统大小写不敏感。 */
function rootKey(p) {
  const resolved = path.resolve(p)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** 同一目录下避免覆盖的名字：`name (1).ext`。 */
async function freeName(dirAbs, filename) {
  let candidate = filename
  let counter = 1
  for (;;) {
    try {
      await fsp.lstat(path.join(dirAbs, candidate))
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

/** 扫描目标目录第一层的普通文件（跳过隐藏文件与符号链接）。 */
async function scanFiles(absDir, rootRel) {
  const entries = await fsp.readdir(absDir, { withFileTypes: true })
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

/**
 * 生成整理计划（不落盘、不改动文件）。
 * @returns {Promise<{root:string, dir:string, items:Array<{from:string,to:string,category:string}>, skipped:number}>}
 */
export async function planOrganize(root, dir = '') {
  const { abs: absDir, rel } = dir === '' || dir === '.'
    ? { abs: resolveStrict(root, '.', 'organize.dir').abs, rel: '.' }
    : resolveStrict(root, dir, 'organize.dir')
  const stat = await fsp.stat(absDir)
  if (!stat.isDirectory()) throw new Error(`不是目录：${dir || '.'}`)
  const files = await scanFiles(absDir, rel)
  const items = []
  for (const file of files) {
    const category = classifyName(file.name)
    const to = toPosix(rel === '.' ? path.join(category, file.name) : path.join(rel, category, file.name))
    items.push({ from: file.fromRel, to, category })
  }
  return { root, dir: rel === '.' ? '' : toPosix(rel), items, skipped: 0 }
}

/** 读取撤销栈。 */
async function loadUndo(store) {
  try {
    const text = await fsp.readFile(store, 'utf8')
    const data = JSON.parse(text)
    return Array.isArray(data.batches) ? data.batches : []
  } catch (err) {
    if (err.code === 'ENOENT') return []
    throw err
  }
}

async function saveUndo(store, batches) {
  await fsp.mkdir(path.dirname(store), { recursive: true })
  await fsp.writeFile(store, JSON.stringify({ batches: batches.slice(-20) }, null, 2))
}

/** 按计划执行移动，并记录一批可撤销操作。conflict: rename（默认）|skip|fail。 */
export async function applyOrganize(root, dir = '', options = {}) {
  const store = options.undoStore ?? undoStorePath(options.home)
  const conflict = normalizeConflict(options.conflict)
  const realRoot = canonicalRoot(root)
  const computed = await planOrganize(root, dir)
  const planned = computed.items.map((item) => {
    const src = resolveStrict(root, item.from, 'organize.from')
    const dstDir = resolveStrict(root, path.posix.dirname(item.to), 'organize.to')
    return { item, src, dstDir, targetAbs: path.join(dstDir.abs, path.posix.basename(item.to)) }
  })
  const exists = async (abs) => {
    try {
      await fsp.lstat(abs)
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
    await fsp.mkdir(entry.dstDir.abs, { recursive: true })
    const targetName = conflict === 'rename'
      ? await freeName(entry.dstDir.abs, path.posix.basename(entry.item.to))
      : path.posix.basename(entry.item.to)
    const targetAbs = path.join(entry.dstDir.abs, targetName)
    await fsp.rename(entry.src.abs, targetAbs)
    moves.push({
      from: entry.item.from,
      // targetAbs 是经过 realpath 的绝对路径，计算相对路径必须用同一个规范根。
      // 否则在 macOS /tmp -> /private/tmp 等符号链接根下会记录成 ../../private/...，
      // undo 再校验时就会被当作越界路径拒绝。
      to: toPosix(path.relative(realRoot, targetAbs)),
    })
  }
  if (moves.length > 0) {
    const batches = await loadUndo(store)
    batches.push({
      root: realRoot,
      time: new Date().toISOString(),
      moves,
    })
    await saveUndo(store, batches)
  }
  return { ...computed, moved: moves.length, moves, skipped: skippedItems.length, skippedItems }
}

/** 撤销当前项目最近一批整理。 */
export async function undoOrganize(root, options = {}) {
  const store = options.undoStore ?? undoStorePath(options.home)
  const batches = await loadUndo(store)
  const rawRoot = path.resolve(root)
  const realRoot = canonicalRoot(root)
  let index = -1
  for (let i = batches.length - 1; i >= 0; i -= 1) {
    // 新记录保存规范根；旧版记录保存的可能是符号链接别名根，两者都要匹配。
    if (rootKey(batches[i].root) === rootKey(realRoot) || rootKey(batches[i].root) === rootKey(rawRoot)) {
      index = i
      break
    }
  }
  if (index === -1) return { restored: 0, skipped: 0, moves: [] }
  const [batch] = batches.splice(index, 1)
  const restored = []
  let skipped = 0
  for (const move of [...batch.moves].reverse()) {
    const current = resolveStrict(root, move.to, 'undo.to')
    const originalDir = resolveStrict(root, path.posix.dirname(move.from), 'undo.from')
    try {
      await fsp.lstat(current.abs)
    } catch (err) {
      if (err.code === 'ENOENT') {
        skipped += 1
        continue
      }
      throw err
    }
    await fsp.mkdir(originalDir.abs, { recursive: true })
    const originalName = path.posix.basename(move.from)
    const targetName = await freeName(originalDir.abs, originalName)
    await fsp.rename(current.abs, path.join(originalDir.abs, targetName))
    restored.push({ from: move.to, to: toPosix(path.relative(realRoot, path.join(originalDir.abs, targetName))) })
  }
  await saveUndo(store, batches)
  return { restored: restored.length, skipped, moves: restored }
}

/** 生成给模型/用户看的计划文本。 */
export function formatPlan(result) {
  if (result.items.length === 0) {
    return `项目内没有需要整理的文件${result.dir === '' ? '（根目录）' : `（${result.dir}）`}。`
  }
  const lines = result.items.map((item) => `- ${item.from} → ${item.to}`)
  return [
    `共 ${result.items.length} 个文件待整理：`,
    ...lines,
  ].join('\n')
}
