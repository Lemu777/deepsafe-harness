/**
 * 只读杂乱文件扫描：遍历用户授权目录并生成可解释的清单与报告。
 * 本模块绝不修改、移动或删除被扫描的内容；写报告只由调用方显式指定 app-data 下的输出目录。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { classifyName } from './organize.js'
import { appDataDir } from './appdirs.js'

const DAY_MS = 24 * 60 * 60 * 1000
const INSTALLER_EXTS = new Set(['.dmg', '.pkg', '.exe', '.msi', '.deb', '.rpm', '.appimage', '.apk', '.iso', '.img'])
const TEMP_EXTS = new Set(['.tmp', '.temp', '.part', '.partial', '.crdownload', '.download', '.bak', '.old', '.swp', '.swo', '.orig'])
const EXCLUDED_DIR_NAMES = new Set([
  'node_modules', '.git', '.hg', '.svn', '__pycache__', '.cache', '.venv', 'venv',
  'library', 'appdata', '$recycle.bin', 'system volume information', '.trash', '.trashes',
  '.spotlight-v100', '.fseventsd', '.deepsafe',
])

export const REASON_LABELS = {
  loose_at_root: '散落在根层',
  installer: '安装包',
  temp_leftover: '临时/下载残留',
  stale_download: '陈旧下载',
  stale_file: '长期未修改',
  large_file: '大文件',
  duplicate: '重复内容',
}

function toPosix(p) {
  return p.split(/[\\/]+/).join('/')
}

function isPathInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function isTempLeftover(name, ext) {
  if (TEMP_EXTS.has(ext)) return true
  if (name.startsWith('~$') || name.endsWith('~')) return true
  return /^\.~lock\./i.test(name)
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = -1
  do {
    value /= 1024
    unit += 1
  } while (value >= 1024 && unit < units.length - 1)
  return `${value.toFixed(value >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`
}

/**
 * 默认扫描根：Desktop / Downloads / Documents（递归）与 home 顶层（仅文件）。
 * 不跟随符号链接；对 Windows OneDrive 重定向目录做存在性优先选择。
 */
export function defaultScanRoots(options = {}) {
  const homedir = options.homedir ?? os.homedir()
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const home = path.resolve(homedir)
  const pick = (name) => {
    if (platform === 'win32' && typeof env.OneDrive === 'string' && env.OneDrive.trim().length > 0) {
      const candidate = path.join(env.OneDrive, name)
      if (fs.existsSync(candidate)) return candidate
    }
    return path.join(home, name)
  }
  return [
    { key: 'desktop', path: pick('Desktop'), depth: 'recursive' },
    { key: 'downloads', path: pick('Downloads'), depth: 'recursive' },
    { key: 'documents', path: pick('Documents'), depth: 'recursive' },
    { key: 'home', path: home, depth: 'top' },
  ]
}

async function hashFile(filePath) {
  const hash = crypto.createHash('sha256')
  const stream = fs.createReadStream(filePath)
  for await (const chunk of stream) hash.update(chunk)
  return hash.digest('hex')
}

async function statSafe(fullPath) {
  try {
    return { stat: await fsp.lstat(fullPath) }
  } catch (err) {
    return { error: err }
  }
}

/**
 * 执行只读扫描。
 * @param {object} [options]
 * @returns {Promise<object>}
 */
export async function scanClutter(options = {}) {
  const startedAt = Date.now()
  const homedir = options.homedir ?? os.homedir()
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const appDir = path.resolve(options.appDir ?? appDataDir({ platform, env, homedir }))
  const roots = Array.isArray(options.roots) && options.roots.length > 0
    ? options.roots
    : defaultScanRoots({ homedir, env, platform })
  const now = options.now instanceof Date ? options.now.getTime() : (typeof options.now === 'number' ? options.now : Date.now())
  const staleDownloadDays = options.staleDownloadDays ?? 30
  const staleDays = options.staleDays ?? 180
  const largeFileBytes = options.largeFileBytes ?? 1024 ** 3
  const hashDuplicates = options.hashDuplicates !== false
  const maxFiles = options.maxFiles ?? 50000

  const items = []
  const duplicates = []
  const errors = []
  const skipped = { hidden: 0, symlinks: 0, excludedDirs: 0, other: 0 }
  const rootInfo = []
  const seen = new Set()
  let truncated = false

  const addFile = async (root, fullPath, relDir, loose) => {
    if (items.length >= maxFiles) {
      truncated = true
      return
    }
    const key = platform === 'win32' ? fullPath.toLowerCase() : fullPath
    if (seen.has(key)) return
    seen.add(key)
    const { stat, error } = await statSafe(fullPath)
    if (error !== undefined) {
      errors.push({ path: fullPath, code: error.code ?? 'STAT_ERROR', message: error.message })
      return
    }
    if (!stat.isFile()) return
    const name = path.basename(fullPath)
    const ext = path.extname(name).toLowerCase()
    const category = classifyName(name)
    const ageDays = Math.max(0, Math.floor((now - stat.mtimeMs) / DAY_MS))
    const reasons = []
    if (loose) {
      reasons.push({ code: 'loose_at_root', detail: `位于 ${root.key} 根层，未归入子目录` })
    }
    if (INSTALLER_EXTS.has(ext)) {
      reasons.push({ code: 'installer', detail: `安装包/镜像文件 ${ext}` })
    }
    if (isTempLeftover(name, ext)) {
      reasons.push({ code: 'temp_leftover', detail: '临时文件或未完成下载残留' })
    }
    if (root.key === 'downloads' && ageDays >= staleDownloadDays) {
      reasons.push({ code: 'stale_download', detail: `下载目录中已 ${ageDays} 天未修改` })
    } else if (ageDays >= staleDays) {
      reasons.push({ code: 'stale_file', detail: `超过 ${staleDays} 天未修改` })
    }
    if (largeFileBytes > 0 && stat.size >= largeFileBytes) {
      reasons.push({ code: 'large_file', detail: `大于 ${formatBytes(largeFileBytes)}（${formatBytes(stat.size)}）` })
    }
    items.push({
      path: fullPath,
      name,
      root: root.key,
      rootPath: root.path,
      relativeDir: relDir === '' ? '.' : toPosix(relDir),
      relativePath: relDir === '' ? name : toPosix(path.join(relDir, name)),
      size: stat.size,
      mtime: new Date(stat.mtimeMs).toISOString(),
      ageDays,
      ext,
      category,
      loose,
      clutter: false,
      reasons,
    })
  }

  const scanRoot = async (root) => {
    const rootPath = path.resolve(root.path)
    const info = { key: root.key, path: rootPath, depth: root.depth ?? 'recursive', exists: false, files: 0 }
    rootInfo.push(info)
    if (isPathInside(appDir, rootPath)) {
      errors.push({ path: rootPath, code: 'APP_DATA_ROOT', message: '扫描根位于 DeepSafe 数据目录内，已跳过' })
      return
    }
    const rootStat = await statSafe(rootPath)
    if (rootStat.error !== undefined) {
      if (rootStat.error.code !== 'ENOENT') {
        errors.push({ path: rootPath, code: rootStat.error.code ?? 'STAT_ERROR', message: rootStat.error.message })
      }
      return
    }
    if (!rootStat.stat.isDirectory()) {
      errors.push({ path: rootPath, code: 'NOT_DIRECTORY', message: '扫描根不是目录' })
      return
    }
    info.exists = true
    const before = items.length
    if (info.depth === 'top') {
      let entries
      try {
        entries = await fsp.readdir(rootPath, { withFileTypes: true })
      } catch (err) {
        errors.push({ path: rootPath, code: err.code ?? 'READ_ERROR', message: err.message })
        return
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      for (const entry of entries) {
        if (truncated) break
        if (entry.name.startsWith('.')) {
          skipped.hidden += 1
          continue
        }
        if (entry.isSymbolicLink()) {
          skipped.symlinks += 1
          continue
        }
        if (entry.isDirectory()) continue
        if (!entry.isFile()) {
          skipped.other += 1
          continue
        }
        await addFile(root, path.join(rootPath, entry.name), '', true)
      }
    } else {
      const queue = [{ dir: rootPath, relDir: '' }]
      while (queue.length > 0 && !truncated) {
        const current = queue.shift()
        let entries
        try {
          entries = await fsp.readdir(current.dir, { withFileTypes: true })
        } catch (err) {
          errors.push({ path: current.dir, code: err.code ?? 'READ_ERROR', message: err.message })
          continue
        }
        entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        for (const entry of entries) {
          if (truncated) break
          if (entry.name.startsWith('.')) {
            skipped.hidden += 1
            continue
          }
          if (entry.isSymbolicLink()) {
            skipped.symlinks += 1
            continue
          }
          const full = path.join(current.dir, entry.name)
          if (entry.isDirectory()) {
            const lower = entry.name.toLowerCase()
            if (EXCLUDED_DIR_NAMES.has(lower) || isPathInside(appDir, full)) {
              skipped.excludedDirs += 1
              continue
            }
            const relDir = current.relDir === '' ? entry.name : path.join(current.relDir, entry.name)
            queue.push({ dir: full, relDir })
            continue
          }
          if (!entry.isFile()) {
            skipped.other += 1
            continue
          }
          const relDir = current.relDir
          await addFile(root, full, relDir, relDir === '')
        }
      }
    }
    info.files = items.length - before
  }

  for (const root of roots) {
    await scanRoot(root)
    if (truncated) break
  }

  if (hashDuplicates) {
    const bySize = new Map()
    for (const item of items) {
      if (item.size <= 0) continue
      const list = bySize.get(item.size)
      if (list === undefined) bySize.set(item.size, [item])
      else list.push(item)
    }
    for (const [size, group] of [...bySize.entries()].sort((a, b) => a[0] - b[0])) {
      if (group.length < 2) continue
      const byHash = new Map()
      for (const item of group) {
        let digest
        try {
          digest = await hashFile(item.path)
        } catch (err) {
          errors.push({ path: item.path, code: err.code ?? 'HASH_ERROR', message: err.message })
          continue
        }
        const list = byHash.get(digest)
        if (list === undefined) byHash.set(digest, [item])
        else list.push(item)
      }
      for (const [sha256, same] of byHash.entries()) {
        if (same.length < 2) continue
        duplicates.push({
          size,
          sha256,
          count: same.length,
          files: same.map((item) => item.path),
        })
        for (const item of same) {
          item.duplicateGroup = sha256
          item.reasons.push({ code: 'duplicate', detail: `内容重复：共 ${same.length} 份（sha256 ${sha256.slice(0, 12)}…）` })
        }
      }
    }
  }

  const byCategory = {}
  const byReason = {}
  let totalBytes = 0
  let clutterCount = 0
  let clutterBytes = 0
  for (const item of items) {
    item.reasons.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
    item.clutter = item.reasons.length > 0
    totalBytes += item.size
    if (item.clutter) {
      clutterCount += 1
      clutterBytes += item.size
    }
    const category = byCategory[item.category] ?? { count: 0, bytes: 0, clutter: 0 }
    category.count += 1
    category.bytes += item.size
    if (item.clutter) category.clutter += 1
    byCategory[item.category] = category
    for (const reason of item.reasons) {
      byReason[reason.code] = (byReason[reason.code] ?? 0) + 1
    }
  }

  return {
    scannedAt: new Date(now).toISOString(),
    durationMs: Date.now() - startedAt,
    readOnly: true,
    roots: rootInfo,
    totalFiles: items.length,
    totalBytes,
    clutterCount,
    clutterBytes,
    truncated,
    byCategory,
    byReason,
    duplicates,
    items,
    skipped,
    errors,
  }
}

function escapeCell(text) {
  return String(text).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

/**
 * 生成 Markdown 报告。
 */
export function formatReport(result, options = {}) {
  const maxItems = options.maxItems ?? 200
  const lines = []
  lines.push('# DeepSafe 杂乱文件扫描报告', '')
  lines.push(`- 扫描时间：${result.scannedAt}`)
  lines.push(`- 文件总数：${result.totalFiles}（${formatBytes(result.totalBytes)}）`)
  lines.push(`- 判定杂乱：${result.clutterCount}（${formatBytes(result.clutterBytes)}）`)
  lines.push(`- 重复文件组：${result.duplicates.length}`)
  lines.push(`- 只读扫描：未修改任何被扫描目录${result.truncated ? '（已达扫描上限，结果已截断）' : ''}`)
  lines.push('', '## 扫描根', '')
  for (const root of result.roots) {
    lines.push(`- ${root.key}: \`${root.path}\`（${root.depth}，${root.exists ? `${root.files} 个文件` : '不存在或不可读'}）`)
  }
  lines.push('', '## 分类统计', '', '| 类目 | 文件数 | 大小 | 杂乱数 |', '| --- | ---: | ---: | ---: |')
  const categories = Object.entries(result.byCategory).sort((a, b) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : 1))
  for (const [category, stat] of categories) {
    lines.push(`| ${escapeCell(category)} | ${stat.count} | ${formatBytes(stat.bytes)} | ${stat.clutter} |`)
  }
  lines.push('', '## 杂乱原因统计', '', '| 原因 | 文件数 |', '| --- | ---: |')
  const reasons = Object.entries(result.byReason).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
  for (const [code, count] of reasons) {
    lines.push(`| ${escapeCell(REASON_LABELS[code] ?? code)}（${code}） | ${count} |`)
  }
  lines.push('', '## 杂乱文件明细', '')
  const clutter = result.items.filter((item) => item.clutter)
  if (clutter.length === 0) {
    lines.push('未发现符合规则的杂乱文件。')
  } else {
    lines.push('| 路径 | 大小 | 修改时间 | 类目 | 原因 |', '| --- | ---: | --- | --- | --- |')
    for (const item of clutter.slice(0, maxItems)) {
      const reasonText = item.reasons.map((reason) => `${reason.code}: ${reason.detail}`).join('；')
      lines.push(`| ${escapeCell(item.path)} | ${formatBytes(item.size)} | ${item.mtime} | ${escapeCell(item.category)} | ${escapeCell(reasonText)} |`)
    }
    if (clutter.length > maxItems) {
      lines.push('', `… 报告仅展示前 ${maxItems} 个，完整明细见 inventory.json（共 ${clutter.length} 个）。`)
    }
  }
  if (result.duplicates.length > 0) {
    lines.push('', '## 重复内容', '')
    for (const group of result.duplicates.slice(0, 50)) {
      lines.push(`- ${formatBytes(group.size)} × ${group.count} 份（sha256 ${group.sha256.slice(0, 12)}…）`)
      for (const file of group.files) lines.push(`  - \`${file}\``)
    }
    if (result.duplicates.length > 50) lines.push(`- … 其余 ${result.duplicates.length - 50} 组见 inventory.json`)
  }
  const skippedTotal = Object.values(result.skipped).reduce((sum, n) => sum + n, 0)
  lines.push('', '## 跳过与错误', '')
  lines.push(`- 跳过：隐藏项 ${result.skipped.hidden}，符号链接 ${result.skipped.symlinks}，排除目录 ${result.skipped.excludedDirs}，其他 ${result.skipped.other}`)
  if (result.errors.length === 0) {
    lines.push('- 错误：无')
  } else {
    for (const error of result.errors.slice(0, 50)) {
      lines.push(`- ${error.code}: \`${error.path}\`（${error.message}）`)
    }
    if (result.errors.length > 50) lines.push(`- … 其余 ${result.errors.length - 50} 条见 inventory.json`)
  }
  lines.push('', `> 只读扫描共检查 ${result.totalFiles} 个文件，跳过 ${skippedTotal} 项；没有任何文件被移动、改名或删除。`, '')
  return lines.join('\n')
}

/** 写报告与索引到显式指定的输出目录（调用方应传入 app-data 下的路径）。 */
export async function writeScanReport(result, outputDir, options = {}) {
  const dir = path.resolve(outputDir)
  await fsp.mkdir(dir, { recursive: true })
  const reportPath = path.join(dir, 'report.md')
  const inventoryPath = path.join(dir, 'inventory.json')
  await fsp.writeFile(reportPath, formatReport(result, options), 'utf8')
  await fsp.writeFile(inventoryPath, JSON.stringify(result, null, 2), 'utf8')
  return { dir, reportPath, inventoryPath }
}

/** 工具摘要文本。 */
export function summarizeClutter(result, reportPaths, options = {}) {
  const maxItems = options.maxItems ?? 5
  const lines = []
  const suffix = result.truncated ? '（已达扫描上限，结果已截断）' : ''
  lines.push(`只读扫描完成：共 ${result.totalFiles} 个文件（${formatBytes(result.totalBytes)}），发现 ${result.clutterCount} 个杂乱文件（${formatBytes(result.clutterBytes)}）${suffix}。`)
  const reasons = Object.entries(result.byReason).sort((a, b) => b[1] - a[1])
  if (reasons.length > 0) {
    lines.push(`原因分布：${reasons.map(([code, count]) => `${REASON_LABELS[code] ?? code}(${code}) ${count}`).join('，')}`)
  } else {
    lines.push('未命中任何杂乱规则。')
  }
  const clutter = result.items.filter((item) => item.clutter)
  if (clutter.length > 0) {
    lines.push('示例：')
    for (const item of clutter.slice(0, maxItems)) {
      lines.push(`- ${item.path} [${item.category}] ${item.reasons.map((r) => r.code).join(', ')}`)
    }
    if (clutter.length > maxItems) lines.push(`… 其余 ${clutter.length - maxItems} 条见报告。`)
  }
  if (reportPaths !== undefined && reportPaths !== null) {
    lines.push(`报告：${reportPaths.reportPath}`)
    lines.push(`索引：${reportPaths.inventoryPath}`)
  }
  lines.push('未修改任何被扫描目录。')
  return lines.join('\n')
}

export { formatBytes, INSTALLER_EXTS, TEMP_EXTS }
