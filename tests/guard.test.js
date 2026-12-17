import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PATH_DENIED_CODE, checkToolCall, createToolGuard, workspaceRootOf } from '../lib/guard.js'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-guard-'))
}

const root = tempDir()
fs.mkdirSync(path.join(root, 'src'))
fs.writeFileSync(path.join(root, 'src', 'a.js'), 'x')
const outside = tempDir()
fs.writeFileSync(path.join(outside, 'secret.txt'), 'x')
fs.symlinkSync(outside, path.join(root, 'escape'))
fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'src', 'evil.txt'))

test('文件类工具：允许项目内相对路径', () => {
  assert.equal(checkToolCall('read', { file_path: 'src/a.js' }, root), undefined)
  assert.equal(checkToolCall('write', { file_path: 'new.txt' }, root), undefined)
  assert.equal(checkToolCall('edit', { file_path: 'src/a.js' }, root), undefined)
  assert.equal(checkToolCall('read_image', { file_path: 'a.png' }, root), undefined)
  assert.equal(checkToolCall('str_replace_editor', { path: 'src/a.js' }, root), undefined)
  assert.equal(checkToolCall('read', {}, root), undefined)
})

test('文件类工具：拒绝绝对路径、~、..、符号链接逃逸', () => {
  for (const [name, args] of [
    ['read', { file_path: '/etc/passwd' }],
    ['write', { file_path: '~/x' }],
    ['edit', { file_path: '../outside.js' }],
    ['read_image', { file_path: '/tmp/a.png' }],
    ['str_replace_editor', { path: 'a/../../b' }],
    ['read', { file_path: 'escape/secret.txt' }],
    ['read', { file_path: 'src/evil.txt' }],
  ]) {
    const denied = checkToolCall(name, args, root)
    assert.ok(denied, `应拒绝 ${name} ${JSON.stringify(args)}`)
    assert.equal(denied.info.code, PATH_DENIED_CODE)
    assert.equal(denied.info.name, 'DeepsafePathDenied')
    assert.match(denied.reason, /Deepsafe 拒绝/)
  }
})

test('glob / grep / organize_files 路径校验', () => {
  assert.equal(checkToolCall('glob', { pattern: '**/*.js' }, root), undefined)
  assert.equal(checkToolCall('glob', { pattern: '**/*.js', path: 'src' }, root), undefined)
  assert.ok(checkToolCall('glob', { pattern: '/etc/*' }, root))
  assert.ok(checkToolCall('glob', { pattern: '**/*.js', path: '..' }, root))
  assert.ok(checkToolCall('glob', { pattern: '**/*', path: 'escape' }, root))
  assert.equal(checkToolCall('grep', { pattern: 'x', path: 'src' }, root), undefined)
  assert.ok(checkToolCall('grep', { pattern: 'x', path: '/etc' }, root))
  assert.equal(checkToolCall('organize_files', { action: 'plan' }, root), undefined)
  assert.equal(checkToolCall('organize_files', { action: 'plan', dir: 'src' }, root), undefined)
  assert.ok(checkToolCall('organize_files', { action: 'plan', dir: '../x' }, root))
})

test('apply_patch 校验所有 *** 路径', () => {
  const ok = [
    '*** Begin Patch',
    '*** Add File: src/new.js',
    '+hi',
    '*** Update File: src/a.js',
    '*** Move to: src/b.js',
    '*** Delete File: src/c.js',
    '*** End Patch',
  ].join('\n')
  assert.equal(checkToolCall('apply_patch', { input: ok }, root), undefined)
  const bad = '*** Begin Patch\n*** Update File: /etc/passwd\n*** End Patch'
  assert.ok(checkToolCall('apply_patch', { input: bad }, root))
  const bad2 = '*** Begin Patch\n*** Add File: escape/x\n*** End Patch'
  assert.ok(checkToolCall('apply_patch', { input: bad2 }, root))
  const bad3 = '*** Begin Patch\n*** Add File: ../x\n*** End Patch'
  assert.ok(checkToolCall('apply_patch', { input: bad3 }, root))
})

test('bash.workdir：允许项目内，拒绝项目外', () => {
  assert.equal(checkToolCall('bash', { command: 'ls' }, root), undefined)
  assert.equal(checkToolCall('bash', { command: 'ls', workdir: 'src' }, root), undefined)
  assert.equal(checkToolCall('bash', { command: 'ls', workdir: path.join(root, 'src') }, root), undefined)
  assert.ok(checkToolCall('bash', { command: 'ls', workdir: '/etc' }, root))
  assert.ok(checkToolCall('bash', { command: 'ls', workdir: '../' }, root))
})

test('未知工具不拦截；createToolGuard 走 sandboxPolicy 并按 session 解析', () => {
  assert.equal(checkToolCall('web_fetch', { url: 'https://x' }, root), undefined)

  let seenSession
  const ctx = {
    sandboxPolicy: {
      resolve(req) {
        seenSession = req.session
        return { mode: 'workspace-write', workspaceRoot: root }
      },
    },
  }
  const session = { id: 's1' }
  const guard = createToolGuard(ctx)
  assert.equal(workspaceRootOf(ctx, { agent: { session } }), root)
  assert.equal(seenSession, session)
  assert.equal(guard({ name: 'read', arguments: { file_path: 'src/a.js' }, agent: { session } }), undefined)
  const denied = guard({ name: 'read', arguments: { file_path: '/etc/passwd' } })
  assert.ok(denied)
  assert.equal(denied.info.code, PATH_DENIED_CODE)
  assert.equal(guard(null), undefined)
})

test('createToolGuard：无法解析项目根时 fail-closed', () => {
  const ctx = { sandboxPolicy: { resolve() { throw new Error('no workspace') } } }
  const guard = createToolGuard(ctx)
  const denied = guard({ name: 'read', arguments: { file_path: 'a.txt' } })
  assert.ok(denied)
  assert.equal(denied.info.code, PATH_DENIED_CODE)
})
