import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  REASON_LABELS,
  defaultScanRoots,
  formatBytes,
  formatReport,
  scanClutter,
  summarizeClutter,
  writeScanReport,
} from '../lib/scan.js'

const NOW = new Date('2026-12-17T00:00:00.000Z')
const DAY = 24 * 60 * 60 * 1000

function setAge(filePath, days) {
  const time = new Date(NOW.getTime() - days * DAY)
  fs.utimesSync(filePath, time, time)
}

function snapshot(dir) {
  const out = []
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(current, entry.name)
      if (entry.isSymbolicLink()) {
        out.push(`link:${path.relative(dir, full)}`)
        continue
      }
      if (entry.isDirectory()) {
        out.push(`dir:${path.relative(dir, full)}`)
        walk(full)
        continue
      }
      const stat = fs.statSync(full)
      out.push(`file:${path.relative(dir, full)}:${stat.size}:${stat.mtimeMs}`)
    }
  }
  walk(dir)
  return out.join('\n')
}

function makeHome() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-scan-home-')))
  const write = (rel, content, ageDays = 0) => {
    const full = path.join(home, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content)
    setAge(full, ageDays)
    return full
  }
  write('loose.txt', 'loose home file')
  write('Desktop/work/notes.md', 'fresh notes')
  write('Desktop/old.log', 'old log', 200)
  write('Desktop/photo.txt', 'old photo', 200)
  write('Desktop/.hidden', 'hidden')
  write('Desktop/node_modules/pkg/index.js', 'dep')
  write('Desktop/copy.txt', 'same-duplicate-content')
  write('Documents/dup.txt', 'same-duplicate-content')
  write('Documents/same-size.txt', 'different-same-size!')
  write('Documents/huge.bin', 'x'.repeat(32))
  write('Downloads/setup.dmg', 'installer bytes', 1)
  write('Downloads/old-video.mp4', 'video', 40)
  write('Downloads/sub/partial.tmp', 'temp', 0)
  write('Downloads/sub/old-sub.txt', 'sub old', 190)
  try {
    fs.symlinkSync(path.join(home, 'loose.txt'), path.join(home, 'Desktop', 'link.txt'))
  } catch {
    // 某些文件系统不可创建符号链接，仍保留其余断言
  }
  return home
}

test('scanClutter：只读扫描默认根、规则命中且不改动任何文件', async () => {
  const home = makeHome()
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-scan-app-'))
  const before = snapshot(home)
  const result = await scanClutter({
    homedir: home,
    platform: 'linux',
    env: {},
    appDir,
    now: NOW,
    largeFileBytes: 24,
  })
  assert.equal(snapshot(home), before, '扫描不得修改被扫描目录')
  assert.equal(result.readOnly, true)
  assert.equal(result.scannedAt, NOW.toISOString())
  assert.deepEqual(result.roots.map((r) => [r.key, r.depth, r.exists]), [
    ['desktop', 'recursive', true],
    ['downloads', 'recursive', true],
    ['documents', 'recursive', true],
    ['home', 'top', true],
  ])

  const byRel = new Map(result.items.map((item) => [item.path.slice(home.length + 1).split(path.sep).join('/'), item]))
  const codes = (key) => byRel.get(key)?.reasons.map((reason) => reason.code).sort()

  assert.deepEqual(codes('loose.txt'), ['loose_at_root'])
  assert.deepEqual(codes('Desktop/work/notes.md'), [])
  assert.deepEqual(codes('Desktop/old.log'), ['loose_at_root', 'stale_file'])
  assert.deepEqual(codes('Desktop/copy.txt'), ['duplicate', 'loose_at_root'])
  assert.deepEqual(codes('Downloads/setup.dmg'), ['installer', 'loose_at_root'])
  assert.deepEqual(codes('Downloads/old-video.mp4'), ['loose_at_root', 'stale_download'])
  assert.deepEqual(codes('Downloads/sub/partial.tmp'), ['temp_leftover'])
  assert.deepEqual(codes('Downloads/sub/old-sub.txt'), ['stale_download'])
  assert.deepEqual(codes('Documents/huge.bin'), ['large_file', 'loose_at_root'])

  // home 仅扫描顶层文件，不递归；隐藏项、符号链接、依赖目录被跳过
  assert.equal(byRel.has('Documents/nested/anything'), false)
  assert.equal(byRel.has('Desktop/.hidden'), false)
  assert.equal(byRel.has('Desktop/link.txt'), false)
  assert.equal(byRel.has('Desktop/node_modules/pkg/index.js'), false)
  assert.ok(result.skipped.hidden >= 1)
  assert.ok(result.skipped.symlinks >= 1)
  assert.ok(result.skipped.excludedDirs >= 1)

  // 重复内容按 sha256 分组，同大小不同内容不误判
  assert.equal(result.duplicates.length, 1)
  assert.equal(result.duplicates[0].count, 2)
  assert.equal(result.duplicates[0].sha256.length, 64)
  const dupFiles = result.duplicates[0].files.map((f) => f.slice(home.length + 1).split(path.sep).join('/')).sort()
  assert.deepEqual(dupFiles, ['Desktop/copy.txt', 'Documents/dup.txt'])
  assert.equal(byRel.get('Documents/same-size.txt').reasons.some((r) => r.code === 'duplicate'), false)

  assert.equal(result.clutterCount, result.items.filter((item) => item.clutter).length)
  assert.equal(result.byReason.duplicate, result.duplicates[0].count)
  assert.equal(result.totalFiles, result.items.length)
  assert.ok(result.clutterBytes > 0)
})

test('formatReport / writeScanReport / summarizeClutter 输出完整且只写指定输出目录', async () => {
  const home = makeHome()
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-scan-report-'))
  const before = snapshot(home)
  const result = await scanClutter({ homedir: home, platform: 'linux', env: {}, appDir, now: NOW, largeFileBytes: 24 })
  const markdown = formatReport(result, { maxItems: 3 })
  assert.match(markdown, /DeepSafe 杂乱文件扫描报告/)
  assert.match(markdown, /只读扫描/)
  assert.match(markdown, /loose_at_root/)
  assert.match(markdown, /安装包/)
  assert.match(markdown, /Desktop\/copy\.txt/)
  assert.match(markdown, /inventory\.json/)

  const outDir = path.join(appDir, 'reports', 'scan-test')
  const written = await writeScanReport(result, outDir)
  assert.equal(written.reportPath, path.join(outDir, 'report.md'))
  assert.equal(written.inventoryPath, path.join(outDir, 'inventory.json'))
  assert.match(fs.readFileSync(written.reportPath, 'utf8'), /重复内容/)
  const inventory = JSON.parse(fs.readFileSync(written.inventoryPath, 'utf8'))
  assert.equal(inventory.readOnly, true)
  assert.equal(inventory.totalFiles, result.totalFiles)
  assert.equal(snapshot(home), before, '写报告不得影响被扫描目录')

  const summary = summarizeClutter(result, written)
  assert.match(summary, /只读扫描完成/)
  assert.match(summary, /原因分布/)
  assert.match(summary, new RegExp(written.reportPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(summary, /未修改任何被扫描目录/)
  assert.ok(Object.keys(REASON_LABELS).includes('stale_download'))
  assert.equal(formatBytes(2048), '2 KB')
})

test('defaultScanRoots：Windows 优先已存在的 OneDrive 目录', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-scan-roots-'))
  const oneDrive = path.join(home, 'OneDrive')
  fs.mkdirSync(path.join(oneDrive, 'Desktop'), { recursive: true })
  const roots = defaultScanRoots({ homedir: home, platform: 'win32', env: { OneDrive: oneDrive } })
  assert.equal(roots.find((r) => r.key === 'desktop').path, path.join(oneDrive, 'Desktop'))
  assert.equal(roots.find((r) => r.key === 'documents').path, path.join(home, 'Documents'))
  assert.equal(roots.find((r) => r.key === 'home').depth, 'top')
})

test('scanClutter：扫描根位于 appDir 内时跳过并报告错误，不写任何文件', async () => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-scan-guard-')))
  const appDir = path.join(home, 'AppData')
  fs.mkdirSync(appDir, { recursive: true })
  fs.writeFileSync(path.join(appDir, 'hidden-state.txt'), 'state')
  const result = await scanClutter({
    homedir: home,
    platform: 'linux',
    env: {},
    appDir,
    roots: [{ key: 'desktop', path: appDir, depth: 'recursive' }],
  })
  assert.equal(result.totalFiles, 0)
  assert.ok(result.errors.some((error) => error.code === 'APP_DATA_ROOT'))
  assert.equal(fs.existsSync(path.join(appDir, 'hidden-state.txt')), true)
})
