import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  PATH_DENIED_CODE,
  PathDeniedError,
  assertSafeRelative,
  canonicalize,
  isInsideRoot,
  normalizeRealPath,
  resolveStrict,
  resolveWorkdir,
} from '../lib/paths.js'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-paths-'))
}

test('assertSafeRelative 接受普通相对路径与点号', () => {
  assert.equal(assertSafeRelative('a/b.txt'), 'a/b.txt')
  assert.equal(assertSafeRelative('./a.txt'), './a.txt')
  assert.equal(assertSafeRelative('.'), '.')
  assert.equal(assertSafeRelative('  a.txt  '), 'a.txt')
})

test('assertSafeRelative 拒绝绝对路径/~ /.. /NUL/盘符/空', () => {
  const bad = [
    '/etc/passwd', '~/secret', 'a/../b', '..', '../x', 'a\0b', '', '   ',
    'C:\\Windows', 'C:relative', '\\\\?\\C:\\Windows', '\\\\server\\share', '//server/share',
  ]
  for (const input of bad) {
    assert.throws(() => assertSafeRelative(input), (err) => {
      assert.ok(err instanceof PathDeniedError)
      assert.equal(err.code, PATH_DENIED_CODE)
      return true
    }, `应拒绝 ${JSON.stringify(input)}`)
  }
  assert.throws(() => assertSafeRelative(123), PathDeniedError)
})

test('resolveStrict 解析项目内路径并规范成真实路径', () => {
  const root = tempDir()
  fs.mkdirSync(path.join(root, 'sub'))
  fs.writeFileSync(path.join(root, 'sub', 'a.txt'), 'x')
  const r = resolveStrict(root, 'sub/a.txt')
  assert.equal(r.abs, fs.realpathSync.native(path.join(root, 'sub', 'a.txt')))
  assert.equal(r.rel, 'sub/a.txt')
  // 不存在的文件（例如 write 新建）也能解析
  const w = resolveStrict(root, 'sub/new.txt')
  assert.equal(w.rel, 'sub/new.txt')
})

test('resolveStrict 拒绝符号链接逃逸出项目', () => {
  const root = tempDir()
  const outside = tempDir()
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'top secret')
  fs.symlinkSync(outside, path.join(root, 'link'))
  assert.throws(() => resolveStrict(root, 'link/secret.txt'), PathDeniedError)
  assert.throws(() => resolveStrict(root, 'link'), PathDeniedError)
})

test('isInsideRoot / canonicalize / canonicalRoot', () => {
  const root = tempDir()
  const real = fs.realpathSync.native(root)
  assert.equal(isInsideRoot(real, path.join(real, 'a', 'b')), true)
  assert.equal(isInsideRoot(real, real), true)
  assert.equal(isInsideRoot(real, path.dirname(real)), false)
  assert.equal(isInsideRoot(real, `${real}-evil`), false)
  // 以 ".." 开头的合法文件名不应被误判为越界
  assert.equal(isInsideRoot(real, path.join(real, '..foo')), true)
  assert.equal(normalizeRealPath('\\\\?\\C:\\Users\\me', 'win32'), 'C:\\Users\\me')
  assert.equal(normalizeRealPath('\\\\?\\UNC\\srv\\share\\p', 'win32'), '\\\\srv\\share\\p')
  assert.equal(normalizeRealPath('/home/u', 'linux'), '/home/u')
  assert.equal(normalizeRealPath('C:\\Users\\me', 'linux'), 'C:\\Users\\me')
  const notYet = canonicalize(path.join(real, 'no', 'file.txt'))
  assert.equal(notYet, path.join(real, 'no', 'file.txt'))
})

test('resolveWorkdir 允许项目内相对/绝对路径，拒绝项目外', () => {
  const root = tempDir()
  const real = fs.realpathSync.native(root)
  fs.mkdirSync(path.join(real, 'sub'))
  assert.equal(resolveWorkdir(root, undefined), undefined)
  assert.equal(resolveWorkdir(root, ''), undefined)
  assert.equal(resolveWorkdir(root, 'sub'), path.join(real, 'sub'))
  assert.equal(resolveWorkdir(root, path.join(real, 'sub')), path.join(real, 'sub'))
  assert.throws(() => resolveWorkdir(root, '/etc'), PathDeniedError)
  assert.throws(() => resolveWorkdir(root, '../'), PathDeniedError)
  const outside = tempDir()
  fs.symlinkSync(outside, path.join(real, 'escape'))
  assert.throws(() => resolveWorkdir(root, 'escape'), PathDeniedError)
})

test('resolveWorkdir 接受经符号链接别名传入的项目内绝对路径', (t) => {
  const root = tempDir()
  const alias = `${root}-alias`
  try {
    fs.mkdirSync(path.join(root, 'sub'))
    fs.symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (err) {
    t.skip(`当前环境无法创建目录符号链接：${err.message}`)
    return
  }
  try {
    const realSub = path.join(fs.realpathSync.native(root), 'sub')
    assert.equal(resolveWorkdir(root, path.join(alias, 'sub')), realSub)
    assert.equal(resolveWorkdir(alias, path.join(alias, 'sub')), realSub)
  } finally {
    fs.rmSync(alias, { recursive: true, force: true })
  }
})
