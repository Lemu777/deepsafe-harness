import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'
import { DeepSafeBashExecutor } from '../bash.js'
import { deepSafeState } from '../lib/state.js'
import {
  checkRemoteToolCall,
  expandRemotePath,
  resolveRemoteStrict,
  sshOrganize,
  sshPrepare,
} from '../lib/ssh.js'

function tempDir(prefix = 'deepsafe-ssh-') {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
}

function localEnv(cwd) {
  return { fs: fsp, path, cwd, platform: process.platform }
}

function makeSession() {
  const appends = []
  const session = {
    appends,
    append(event, payload) {
      appends.push({ event, payload })
    },
  }
  return session
}

function makeSshCtx(root, remoteHome) {
  const registered = []
  const guards = []
  const remoteRuns = []
  const selections = []
  const sessionModes = new WeakMap()
  const execHosts = {
    handle(id) {
      return { id }
    },
    async capabilities(handle) {
      return { platform: 'linux', cwd: remoteHome, home: remoteHome, handle }
    },
    define(fn, { result }) {
      return async (handle, args, options) => {
        remoteRuns.push({ handle, args, options })
        const value = await fn(args, localEnv(remoteHome))
        const parsed = result.safeParse(value)
        if (!parsed.success) throw new Error(parsed.error.message)
        return parsed.data
      }
    },
  }
  const toolExecHosts = {
    async set(session, selection) {
      selections.push({ session, selection })
      if (selection === undefined) return undefined
      return selection
    },
  }
  const ctx = {
    execHosts,
    toolExecHosts,
    tools: {
      register(def) {
        registered.push(def)
        return () => {}
      },
      guard(fn) {
        guards.push(fn)
        return () => {}
      },
    },
    sandboxPolicy: {
      resolve({ session } = {}) {
        return {
          mode: session === undefined ? 'workspace-write' : (sessionModes.get(session) ?? 'workspace-write'),
          workspaceRoot: root,
        }
      },
    },
    get(serviceName) {
      if (serviceName === 'execHosts') return execHosts
      if (serviceName === 'toolExecHosts') return toolExecHosts
      return undefined
    },
    inject(deps, callback) {
      // 该伪造 ctx 只提供 execHosts；webServer 的注入回调在真实宿主里才会触发。
      if (deps.includes('execHosts')) callback(ctx)
    },
    effect(fn) {
      fn()
    },
  }
  // 镜像 dsh session 的 sandbox/mode 事件折叠
  const originalResolve = ctx.sandboxPolicy.resolve
  ctx.sandboxPolicy.resolve = (args) => {
    const session = args?.session
    if (session !== undefined) {
      for (const entry of session.appends) {
        if (entry.event === 'sandbox/mode') sessionModes.set(session, entry.payload.mode)
      }
    }
    return originalResolve(args)
  }
  return { ctx, registered, guards, selections, remoteRuns, execHosts }
}

test('expandRemotePath: 展开 ~ 与 ~/，拒绝相对路径', () => {
  assert.equal(expandRemotePath('~/deepsafe-quarantine', '/home/u'), '/home/u/deepsafe-quarantine')
  assert.equal(expandRemotePath('~', '/home/u'), '/home/u')
  assert.equal(expandRemotePath('/srv/work', '/home/u'), '/srv/work')
  assert.throws(() => expandRemotePath('relative', '/home/u'), /绝对路径/)
  assert.throws(() => expandRemotePath('', '/home/u'), /不能为空/)

  // Windows 远端 home：按 win32 语义展开并保持反斜杠
  assert.equal(expandRemotePath('~/deepsafe-quarantine', 'C:\\Users\\u'), 'C:\\Users\\u\\deepsafe-quarantine')
  assert.equal(expandRemotePath('~', 'C:\\Users\\u'), 'C:\\Users\\u')
  assert.equal(expandRemotePath('D:\\work', 'C:\\Users\\u'), 'D:\\work')
  assert.throws(() => expandRemotePath('relative', 'C:\\Users\\u'), /绝对路径/)
})

test('SSH 安全模式远端护栏：Windows 远端隔离区按 win32 规则校验', () => {
  const root = 'C:\\Users\\u\\deepsafe-quarantine'
  assert.equal(checkRemoteToolCall('read', { file_path: 'a\\b.txt' }, root), undefined)
  assert.equal(checkRemoteToolCall('read', { file_path: 'a/b.txt' }, root), undefined)
  assert.ok(checkRemoteToolCall('read', { file_path: '/etc/passwd' }, root))
  assert.ok(checkRemoteToolCall('read', { file_path: '\\\\server\\share\\x' }, root))
  assert.ok(checkRemoteToolCall('write', { file_path: '..\\escape.txt' }, root))
  assert.ok(checkRemoteToolCall('read', { file_path: 'C:relative' }, root))
  assert.ok(checkRemoteToolCall('read', { file_path: 'D:\\data\\x' }, root))
  assert.equal(
    checkRemoteToolCall('bash', { workdir: 'C:\\Users\\u\\deepsafe-quarantine\\sub' }, root),
    undefined,
  )
  assert.ok(checkRemoteToolCall('bash', { workdir: 'C:\\Users\\u' }, root))
  assert.ok(checkRemoteToolCall('organize_files', { dir: 'C:\\Windows' }, root))
  assert.equal(resolveRemoteStrict(root, '.', 'x'), root)
  assert.equal(resolveRemoteStrict(root, 'sub', 'x'), 'C:\\Users\\u\\deepsafe-quarantine\\sub')
})

test('SSH 安全模式远端护栏：相对路径放行，绝对/../~/patch 越界拒绝', () => {
  const root = '/home/u/deepsafe-quarantine'
  assert.equal(checkRemoteToolCall('read', { file_path: 'a/b.txt' }, root), undefined)
  assert.equal(checkRemoteToolCall('write', { file_path: './x.txt' }, root), undefined)
  assert.ok(checkRemoteToolCall('read', { file_path: '/etc/passwd' }, root))
  assert.ok(checkRemoteToolCall('write', { file_path: '../escape.txt' }, root))
  assert.ok(checkRemoteToolCall('read', { file_path: '~/secret' }, root))
  assert.ok(checkRemoteToolCall('glob', { pattern: '/etc/*' }, root))
  assert.ok(checkRemoteToolCall('glob', { pattern: '../../*' }, root))
  assert.ok(checkRemoteToolCall('apply_patch', { input: '*** Begin Patch\n*** Update File: ../../outside\n*** End Patch' }, root))
  assert.equal(checkRemoteToolCall('apply_patch', { input: '*** Begin Patch\n*** Add File: sub/new.txt\n*** End Patch' }, root), undefined)
  assert.equal(checkRemoteToolCall('bash', { workdir: '/home/u/deepsafe-quarantine/sub' }, root), undefined)
  assert.ok(checkRemoteToolCall('bash', { workdir: '/home/u' }, root))
  assert.ok(checkRemoteToolCall('bash', { workdir: '../x' }, root))
  assert.equal(checkRemoteToolCall('organize_files', { dir: '' }, root), undefined)
  assert.ok(checkRemoteToolCall('organize_files', { dir: '/tmp' }, root))
  assert.equal(resolveRemoteStrict(root, '/home/u/deepsafe-quarantine', 'x', { allowAbsolute: true }), root)
})

test('sshPrepare / sshOrganize 远程函数：创建隔离区并按类型整理、冲突改名、可撤销', async () => {
  const home = tempDir('deepsafe-ssh-home-')
  const env = localEnv(home)
  const prepared = await sshPrepare({ path: path.join(home, 'deepsafe-quarantine') }, env)
  const root = prepared.path
  assert.equal(root, path.join(home, 'deepsafe-quarantine'))
  assert.equal(fs.statSync(root).isDirectory(), true)

  // 隔离区外的目录不应被 sshOrganize 触碰
  const outside = path.join(home, 'outside')
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret')

  fs.writeFileSync(path.join(root, 'a.png'), 'a')
  fs.writeFileSync(path.join(root, 'b.txt'), 'b')
  fs.writeFileSync(path.join(root, 'c.unknown'), 'c')
  fs.mkdirSync(path.join(root, 'sub'))
  fs.writeFileSync(path.join(root, 'sub', 'd.pdf'), 'd')

  const planned = await sshOrganize({ action: 'plan', root, dir: '' }, env)
  assert.deepEqual(planned.items.map((i) => `${i.from}->${i.to}`), [
    'a.png->Images/a.png',
    'b.txt->Documents/b.txt',
    'c.unknown->Other/c.unknown',
  ])

  // 已存在同名分类文件时应用自动改名
  fs.mkdirSync(path.join(root, 'Images'))
  fs.writeFileSync(path.join(root, 'Images', 'a.png'), 'old')
  const applied = await sshOrganize({ action: 'apply', root, dir: '' }, env)
  assert.equal(applied.moved, 3)
  assert.equal(fs.existsSync(path.join(root, 'Images', 'a.png')), true)
  assert.equal(fs.existsSync(path.join(root, 'Images', 'a (1).png')), true)
  assert.equal(fs.existsSync(path.join(root, 'Documents', 'b.txt')), true)
  assert.equal(fs.existsSync(path.join(root, 'Other', 'c.unknown')), true)
  assert.equal(fs.existsSync(path.join(root, 'sub', 'd.pdf')), true)
  assert.equal(fs.existsSync(path.join(outside, 'secret.txt')), true)

  // 子目录整理
  const subApplied = await sshOrganize({ action: 'apply', root, dir: 'sub' }, env)
  assert.equal(subApplied.moved, 1)
  assert.equal(fs.existsSync(path.join(root, 'sub', 'Documents', 'd.pdf')), true)

  const undoneSub = await sshOrganize({ action: 'undo', root, dir: '' }, env)
  assert.equal(undoneSub.restored, 1)
  assert.equal(fs.existsSync(path.join(root, 'sub', 'd.pdf')), true)

  const undone = await sshOrganize({ action: 'undo', root, dir: '' }, env)
  assert.equal(undone.restored, 3)
  assert.equal(fs.existsSync(path.join(root, 'b.txt')), true)
  assert.equal(fs.existsSync(path.join(root, 'c.unknown')), true)
  assert.equal(fs.existsSync(path.join(root, 'Images', 'a (1).png')), false)

  // 越界 dir 被拒绝
  await assert.rejects(() => sshOrganize({ action: 'plan', root, dir: '../outside' }, env), /越出|\.\./)
  await assert.rejects(() => sshOrganize({ action: 'plan', root, dir: outside }, env), /绝对路径/)
})

test('deepsafe_sandbox SSH 安全/完全模式：远端选择、sandbox 模式、护栏切换、远端整理', async () => {
  const localRoot = tempDir('deepsafe-ssh-local-')
  const remoteHome = tempDir('deepsafe-ssh-remote-')
  const quarantine = path.join(remoteHome, 'deepsafe-quarantine')
  fs.writeFileSync(path.join(localRoot, 'local.txt'), 'local')
  const { ctx, registered, guards, selections, remoteRuns } = makeSshCtx(localRoot, remoteHome)
  apply(ctx, { mode: 'local', network: true })
  const tool = registered.find((d) => d.name === 'deepsafe_sandbox')
  const organizeTool = registered.find((d) => d.name === 'organize_files')
  const session = makeSession()
  const exec = { agent: { session } }
  const guard = guards[0]

  // 先做一次本地读写确保基线正常
  assert.equal(guard({ name: 'read', arguments: { file_path: 'a.txt' }, agent: { session } }), undefined)
  assert.ok(guard({ name: 'read', arguments: { file_path: '/etc/passwd' }, agent: { session } }))

  // 进入 SSH 安全模式
  const safe = await tool.execute({ action: 'use', mode: 'ssh-safe' }, exec)
  assert.equal(deepSafeState.mode, 'ssh-safe')
  assert.match(safe.summary, /SSH 安全模式/)
  assert.deepEqual(selections.at(-1).selection, { host: 'deepsafe-ssh', cwd: quarantine })
  assert.equal(fs.statSync(quarantine).isDirectory(), true)
  assert.deepEqual(session.appends.map((a) => [a.event, a.payload.mode]), [['sandbox/mode', 'workspace-write']])

  // 安全模式护栏：只允许远端隔离区内相对路径
  assert.equal(guard({ name: 'read', arguments: { file_path: 'note.txt' }, agent: { session } }), undefined)
  assert.ok(guard({ name: 'read', arguments: { file_path: '/etc/passwd' }, agent: { session } }))
  assert.ok(guard({ name: 'write', arguments: { file_path: '../escape.txt' }, agent: { session } }))

  // SSH 模式下 organize_files 在远端执行
  fs.writeFileSync(path.join(quarantine, 'r.png'), 'remote')
  const plan = await organizeTool.execute({ action: 'plan' }, exec)
  assert.match(plan.summary, /Images\/r\.png/)
  const applied = await organizeTool.execute({ action: 'apply' }, exec)
  assert.match(applied.summary, /已在 SSH 主机整理 1 个文件/)
  assert.equal(fs.existsSync(path.join(quarantine, 'Images', 'r.png')), true)
  assert.ok(remoteRuns.some((r) => r.args.action === 'apply' && r.options.sandbox?.mode === 'workspace-write'))
  assert.equal(fs.existsSync(path.join(localRoot, 'Images')), false)

  // 切到 SSH 完全模式：sandbox 升级为 danger-full-access，护栏放行绝对路径，远端目录为 home
  const full = await tool.execute({ action: 'use', mode: 'ssh-full' }, exec)
  assert.equal(deepSafeState.mode, 'ssh-full')
  assert.match(full.summary, /SSH 完全模式/)
  assert.deepEqual(selections.at(-1).selection, { host: 'deepsafe-ssh', cwd: remoteHome })
  assert.deepEqual(session.appends.at(-1), { event: 'sandbox/mode', payload: { mode: 'danger-full-access' } })
  assert.equal(guard({ name: 'read', arguments: { file_path: '/etc/passwd' }, agent: { session } }), undefined)

  // status 反映 SSH 状态
  deepSafeState.manager.execFile = async () => {
    throw Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' })
  }
  deepSafeState.manager.infoCache = undefined
  const status = await tool.execute({ action: 'status' }, exec)
  assert.match(status.summary, /SSH 完全模式/)
  assert.match(status.summary, new RegExp(remoteHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))

  // 切回本机：取消远端选择 + 恢复进入前 sandbox mode + 护栏回到项目根
  const back = await tool.execute({ action: 'use', mode: 'local' }, exec)
  assert.equal(deepSafeState.mode, 'local')
  assert.match(back.summary, /本机隔离/)
  assert.equal(selections.at(-1).selection, undefined)
  assert.deepEqual(session.appends.at(-1), { event: 'sandbox/mode', payload: { mode: 'workspace-write' } })
  assert.equal(guard({ name: 'read', arguments: { file_path: 'local.txt' }, agent: { session } }), undefined)
  assert.ok(guard({ name: 'read', arguments: { file_path: permanentAbsolute() }, agent: { session } }))
})

test('SSH 模式下 bash executor 拒绝回落到本机 shell', async () => {
  deepSafeState.mode = 'ssh-safe'
  try {
    const instance = Object.create(DeepSafeBashExecutor.prototype)
    instance.ctx = { sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: '/tmp' }) } }
    await assert.rejects(() => instance.execute({ command: 'ls' }), /SSH 模式/)
  } finally {
    deepSafeState.mode = 'local'
    deepSafeState.manager = null
  }
})

test('sshOrganize 冲突策略：fail 预检拒绝、skip 跳过并保留原文件、非法值报错', async () => {
  const home = tempDir('deepsafe-ssh-conflict-')
  const env = localEnv(home)
  const prepared = await sshPrepare({ path: path.join(home, 'deepsafe-quarantine') }, env)
  const root = prepared.path
  fs.writeFileSync(path.join(root, 'a.png'), 'new')
  fs.writeFileSync(path.join(root, 'b.txt'), 'b')
  fs.mkdirSync(path.join(root, 'Images'))
  fs.writeFileSync(path.join(root, 'Images', 'a.png'), 'old')

  await assert.rejects(
    () => sshOrganize({ action: 'apply', root, dir: '', conflict: 'fail' }, env),
    /整理冲突：目标已存在 1 个文件（Images\/a\.png）；未移动任何文件/,
  )
  assert.equal(fs.existsSync(path.join(root, 'b.txt')), true)
  assert.equal(fs.existsSync(path.join(root, 'Documents', 'b.txt')), false)

  const skipped = await sshOrganize({ action: 'apply', root, dir: '', conflict: 'skip' }, env)
  assert.equal(skipped.moved, 1)
  assert.equal(skipped.skipped, 1)
  assert.equal(fs.readFileSync(path.join(root, 'Images', 'a.png'), 'utf8'), 'old')
  assert.equal(fs.existsSync(path.join(root, 'a.png')), true)
  assert.equal(fs.existsSync(path.join(root, 'Images', 'a (1).png')), false)
  assert.equal(fs.existsSync(path.join(root, 'Documents', 'b.txt')), true)

  const undone = await sshOrganize({ action: 'undo', root, dir: '' }, env)
  assert.equal(undone.restored, 1)
  await assert.rejects(
    () => sshOrganize({ action: 'apply', root, dir: '', conflict: 'bad' }, env),
    /未知的冲突策略/,
  )
})

function permanentAbsolute() {
  return '/etc/passwd'
}
