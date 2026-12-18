import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, inject, name } from '../index.js'
import { deepSafeState } from '../lib/state.js'
import { PATH_DENIED_CODE } from '../lib/paths.js'

function makeFakeCtx(root) {
  const registered = []
  const guards = []
  const disposers = []
  const ctx = {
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
      resolve() {
        return { mode: 'workspace-write', workspaceRoot: root }
      },
    },
    effect(fn, _label) {
      disposers.push(fn())
    },
  }
  return { ctx, registered, guards, disposers }
}

test('组合包元数据：可被插件列表识别，含中英文显示信息与图标', () => {
  const manifestPath = new URL('../package.json', import.meta.url)
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  assert.equal(manifest.dsh.bundle.listedByDefault, true)
  assert.equal(manifest.engines.dsh, '^0.3.0-rc.3')
  assert.equal(manifest.exports['./locale/*.json'], './locale/*.json')
  assert.equal(manifest.exports['./icon'], './icon.svg')
  assert.equal(manifest.exports['./bash/locale/*.json'], './bash/locale/*.json')
  assert.equal(manifest.exports['./bash/icon'], './bash/icon.svg')
  for (const lang of ['en', 'zh']) {
    const meta = JSON.parse(fs.readFileSync(new URL(`../locale/${lang}.json`, import.meta.url), 'utf8')).meta
    assert.equal(meta.title, 'DeepSafe Harness')
    assert.match(meta.description, /organize_files/)
    assert.match(meta.description, /scan_clutter/)
    assert.match(meta.description, /deepsafe_sandbox/)
    const bashMeta = JSON.parse(fs.readFileSync(new URL(`../bash/locale/${lang}.json`, import.meta.url), 'utf8')).meta
    assert.equal(typeof bashMeta.title, 'string')
    assert.ok(bashMeta.title.length > 0)
    assert.equal(typeof bashMeta.description, 'string')
    assert.ok(bashMeta.description.length > 0)
  }
  for (const icon of ['icon.svg', 'bash/icon.svg']) {
    const svg = fs.readFileSync(new URL(`../${icon}`, import.meta.url), 'utf8')
    assert.match(svg, /<svg[^>]+viewBox="0 0 36 36"/)
    assert.equal(svg.includes('<text'), false)
  }
})

test('插件入口元数据与组合包 apply：注册两个工具和全局护栏', () => {
  assert.equal(name, 'deepsafe-harness')
  assert.deepEqual(inject, ['tools', 'sandboxPolicy'])
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-plugin-')))
  const { ctx, registered, guards, disposers } = makeFakeCtx(root)
  apply(ctx, { mode: 'local', network: true, gpu: 'auto' })
  assert.deepEqual(registered.map((d) => d.name).sort(), ['consult_cloud', 'deepsafe_humanize', 'deepsafe_ondevice', 'deepsafe_sandbox', 'deepsafe_session_cleanup', 'deepsafe_transcribe_audio', 'organize_files', 'scan_clutter'])
  assert.equal(guards.length, 2)
  assert.equal(deepSafeState.mode, 'local')
  assert.equal(deepSafeState.manager.network, true)
  assert.equal(deepSafeState.allowEscalation, false)

  // 全局护栏接线
  assert.ok(guards[0]({ name: 'read', arguments: { file_path: '/etc/passwd' } }))
  assert.equal(guards[0]({ name: 'read', arguments: { file_path: 'a.txt' } }), undefined)

  // 停用清理（含端云协作与 humanizer 的 guidance effect）
  assert.equal(disposers.length, 3)
})

test('端云协作 worker 安全边界：禁止提权/切换模式，danger-full-access 会被降回 workspace-write', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-worker-guard-')))
  const { ctx, guards } = makeFakeCtx(root)
  const handlers = []
  const appends = []
  const session = { append(type, payload) { appends.push([type, payload]) } }
  ctx.on = (event, handler) => { handlers.push([event, handler]); return () => {} }
  ctx.get = (name) => name === 'agentPresets'
    ? { presetForSession: (s) => (s === session ? 'ondevice-worker' : 'standard') }
    : undefined
  ctx.sandboxPolicy.resolve = () => ({ mode: 'danger-full-access', workspaceRoot: root })
  apply(ctx, {})

  const created = handlers.find(([event]) => event === 'agent/created')
  assert.ok(created, '应监听 agent/created')
  created[1]({ agent: { session } })
  assert.deepEqual(appends.at(-1).map((v) => v), ['sandbox/mode', { mode: 'workspace-write' }])

  const workerGuard = guards[1]
  const workerExec = (name, args) => ({ name, arguments: args, agent: { session } })
  assert.ok(workerGuard(workerExec('bash', { command: 'ls', sandbox_permissions: 'danger-full-access' })))
  assert.equal(workerGuard(workerExec('bash', { command: 'ls' })), undefined)
  assert.ok(workerGuard(workerExec('deepsafe_sandbox', { action: 'use', mode: 'ssh-full' })))
  assert.equal(workerGuard(workerExec('deepsafe_sandbox', { action: 'status' })), undefined)
  assert.ok(workerGuard(workerExec('plugin_manager', { action: 'list_bundles' })))
  assert.ok(workerGuard(workerExec('cua_run_code', { code: 'x' })))
  assert.equal(workerGuard(workerExec('read', { file_path: 'a.txt' })), undefined)

  // 远端会话不在 worker preset 时，这两个护栏都不介入
  assert.equal(guards[1]({ name: 'bash', arguments: { command: 'ls', sandbox_permissions: 'x' }, agent: { session: {} } }), undefined)
})

test('organize_files 工具：plan / apply / undo 全流程', async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-tool-')))
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-tool-home-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    fs.writeFileSync(path.join(root, 'a.png'), 'a')
    fs.writeFileSync(path.join(root, 'b.txt'), 'b')
    const { ctx, registered } = makeFakeCtx(root)
    apply(ctx, {})
    const tool = registered.find((d) => d.name === 'organize_files')
    const exec = { agent: { session: {} } }

    const planned = await tool.execute({ action: 'plan' }, exec)
    assert.equal(planned.action, 'plan')
    assert.match(planned.summary, /Images\/a\.png/)
    assert.equal(fs.existsSync(path.join(root, 'a.png')), true)

    const applied = await tool.execute({ action: 'apply' }, exec)
    assert.match(applied.summary, /已整理 2 个文件/)
    assert.equal(fs.existsSync(path.join(root, 'Images', 'a.png')), true)
    assert.equal(fs.existsSync(path.join(root, 'Documents', 'b.txt')), true)

    // render 输出与 summary 一致
    const rendered = tool.output.render({}, applied)
    assert.equal(rendered[0].text, applied.summary)

    const undone = await tool.execute({ action: 'undo' }, exec)
    assert.match(undone.summary, /还原 2 个文件/)
    assert.equal(fs.existsSync(path.join(root, 'a.png')), true)
    assert.equal(fs.existsSync(path.join(root, 'b.txt')), true)
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
  }
})

test('scan_clutter 工具：只读扫描、报告落 app-data、roots 校验', async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-scan-tool-')))
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-scan-tool-home-'))
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-scan-tool-app-'))
  fs.mkdirSync(path.join(home, 'Downloads'), { recursive: true })
  fs.writeFileSync(path.join(home, 'Downloads', 'setup.dmg'), 'dmg')
  fs.writeFileSync(path.join(home, 'loose.txt'), 'loose')
  const { ctx, registered } = makeFakeCtx(root)
  apply(ctx, { scan: { homedir: home, appDir, now: new Date('2026-12-17T00:00:00Z') } })
  const tool = registered.find((d) => d.name === 'scan_clutter')
  const exec = { agent: { session: {} } }

  const scanned = await tool.execute({ report: true }, exec)
  assert.equal(scanned.action, 'scan')
  assert.equal(scanned.clutterCount, 2)
  assert.ok(scanned.reportPath.startsWith(path.join(appDir, 'reports')))
  assert.ok(scanned.inventoryPath.startsWith(path.join(appDir, 'reports')))
  assert.equal(fs.existsSync(scanned.reportPath), true)
  assert.equal(fs.existsSync(scanned.inventoryPath), true)
  assert.equal(fs.existsSync(path.join(home, 'Downloads', 'setup.dmg')), true)
  assert.equal(fs.existsSync(path.join(home, 'loose.txt')), true)
  assert.equal(fs.existsSync(path.join(home, '.deepsafe')), false)
  assert.equal(tool.output.render({}, scanned)[0].text, scanned.summary)

  const limited = await tool.execute({ roots: 'downloads', report: false }, exec)
  assert.equal(limited.clutterCount, 1)
  assert.equal(limited.reportPath, undefined)

  await assert.rejects(() => tool.execute({ roots: 'etc' }, exec), /未知扫描根/)
})

test('deepsafe_sandbox 工具：组件默认未安装时拒绝 docker，安装开启后 use / network / status / start 失败路径', async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-sb-')))
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-sb-app-'))
  const componentCalls = []
  const componentExec = async (command, args) => {
    componentCalls.push([command, ...args])
    if (command === 'docker') {
      if (args[0] === 'info') return { stdout: '{}', stderr: '' }
      if (args[0] === 'pull') return { stdout: 'pulled', stderr: '' }
      throw Object.assign(new Error('no such image'), { code: 1 })
    }
    throw Object.assign(new Error(`spawn ${command} ENOENT`), { code: 'ENOENT' })
  }
  const { ctx, registered } = makeFakeCtx(root)
  apply(ctx, { mode: 'local', network: true, components: { appDir, execFile: componentExec } })
  const tool = registered.find((d) => d.name === 'deepsafe_sandbox')
  const exec = { agent: { session: {} } }

  // 无 docker 环境：注入 ENOENT 的 execFile，保证 status 结果确定
  deepSafeState.manager.execFile = async () => {
    throw Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' })
  }
  deepSafeState.manager.infoCache = undefined

  const status = await tool.execute({ action: 'status' }, exec)
  assert.equal(status.action, 'status')
  assert.match(status.summary, /本机隔离/)
  assert.match(status.summary, /未安装/)
  assert.match(status.summary, /联网：开启（完整联网）/)
  assert.match(status.summary, /Linux 子系统（Docker）：未安装/)
  assert.match(status.summary, /Windows 虚拟机（QEMU）：未安装/)

  // 组件默认不存在：未在控制台下载镜像并安装开启前，拒绝切到 docker
  await assert.rejects(
    () => tool.execute({ action: 'use', mode: 'docker' }, exec),
    /Linux 子系统尚未安装或未开启/,
  )
  await assert.rejects(
    () => tool.execute({ action: 'start' }, exec),
    /Linux 子系统尚未安装或未开启/,
  )
  assert.equal(deepSafeState.mode, 'local')

  // 在组件管理器完成「下载镜像 + 安装并开启」（不联网、不真 docker）
  const components = deepSafeState.components
  await components.downloadImage('linux')
  await components.install('linux')
  assert.ok(componentCalls.some((call) => call[0] === 'docker' && call[1] === 'pull' && call[2] === 'python:3.12-slim'))

  const use = await tool.execute({ action: 'use', mode: 'docker' }, exec)
  assert.equal(deepSafeState.mode, 'docker')
  assert.match(use.summary, /Linux Docker 沙箱/)

  await assert.rejects(() => tool.execute({ action: 'use', mode: 'bad' }, exec))

  const net = await tool.execute({ action: 'network', enabled: false }, exec)
  assert.equal(deepSafeState.manager.network, false)
  assert.match(net.summary, /已关闭/)
  await assert.rejects(() => tool.execute({ action: 'network' }, exec))
  await tool.execute({ action: 'network', enabled: true }, exec)
  assert.equal(deepSafeState.manager.network, true)

  await assert.rejects(() => tool.execute({ action: 'start' }, exec), /未找到 docker 命令/)

  const stop = await tool.execute({ action: 'stop' }, exec)
  assert.equal(deepSafeState.mode, 'local')
  assert.match(stop.summary, /切回本机隔离/)
})

test('organize_files 工具：conflict=skip 跳过冲突、conflict=fail 报错不移动', async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-conflict-')))
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-conflict-home-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    fs.mkdirSync(path.join(root, 'Images'))
    fs.writeFileSync(path.join(root, 'Images', 'a.png'), 'old')
    fs.writeFileSync(path.join(root, 'a.png'), 'new')
    fs.writeFileSync(path.join(root, 'b.txt'), 'b')
    const { ctx, registered } = makeFakeCtx(root)
    apply(ctx, {})
    const tool = registered.find((d) => d.name === 'organize_files')
    const exec = { agent: { session: {} } }

    await assert.rejects(
      () => tool.execute({ action: 'apply', conflict: 'fail' }, exec),
      /整理冲突/,
    )
    assert.equal(fs.existsSync(path.join(root, 'Documents', 'b.txt')), false)

    const skipped = await tool.execute({ action: 'apply', conflict: 'skip' }, exec)
    assert.match(skipped.summary, /已整理 1 个文件，跳过 1 个冲突文件/)
    assert.equal(fs.readFileSync(path.join(root, 'Images', 'a.png'), 'utf8'), 'old')
    assert.equal(fs.existsSync(path.join(root, 'a.png')), true)
    assert.equal(fs.existsSync(path.join(root, 'Images', 'a (1).png')), false)
    assert.equal(fs.existsSync(path.join(root, 'Documents', 'b.txt')), true)
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
  }
})
