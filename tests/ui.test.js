import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { apply } from '../index.js'
import { snapshotStatus } from '../lib/status.js'

const packageRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

test('snapshotStatus 汇总执行模式、Docker、SSH 与可选组件', async () => {
  const state = {
    mode: 'docker',
    allowEscalation: false,
    ssh: { mode: null, host: null, handle: null, root: null },
    manager: {
      network: false,
      image: 'python:3.12-slim',
      gpu: 'auto',
      info: async () => ({ installed: true, running: true, gpuAvailable: false, detail: 'runtimes=默认' }),
    },
    components: {
      readState: async () => ({
        components: {
          linux: { installed: true, enabled: true, image: 'python:3.12-slim', imageReady: true },
          windowsVm: { installed: false, enabled: false, imagePath: null },
        },
      }),
    },
  }
  const out = await snapshotStatus(state, { sshHost: 'deepsafe-ssh' })
  assert.equal(out.mode, 'docker')
  assert.equal(out.allowEscalation, false)
  assert.deepEqual(out.docker, { installed: true, running: true, gpuAvailable: false, detail: 'runtimes=默认' })
  assert.equal(out.network, false)
  assert.equal(out.image, 'python:3.12-slim')
  assert.equal(out.gpu, 'auto')
  assert.deepEqual(out.ssh, { active: false, mode: null, host: 'deepsafe-ssh', handle: null, root: null })
  assert.equal(out.components.linux.enabled, true)
  assert.equal(out.components.windowsVm.installed, false)
  // JSON 安全：设置页直接 JSON.stringify 后返回
  assert.doesNotThrow(() => JSON.stringify(out))
})

test('snapshotStatus 处理没有 Docker 管理器与 SSH 已激活的情况', async () => {
  const state = {
    mode: 'ssh-safe',
    allowEscalation: true,
    ssh: { mode: 'ssh-safe', host: 'myserver', handle: 'deepsafe-ssh', root: '/home/me/deepsafe-quarantine' },
    manager: null,
    components: null,
  }
  const out = await snapshotStatus(state)
  assert.equal(out.docker.installed, false)
  assert.equal(out.network, null)
  assert.equal(out.ssh.active, true)
  assert.equal(out.ssh.root, '/home/me/deepsafe-quarantine')
  assert.equal(out.components, null)
  assert.equal(out.allowEscalation, true)
})

test('client 模块注册 DeepSafe 设置页，且中英文字典键一致', () => {
  const source = fs.readFileSync(path.join(packageRoot, 'client.js'), 'utf8')
  let loaded
  const sandbox = { window: { __ModuleLoader__: { load(spec) { loaded = spec } } } }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  assert.ok(loaded, 'client.js 应调用 window.__ModuleLoader__.load')
  assert.equal(loaded.id, 'deepsafe-harness')

  const fakeReact = { createElement() { return null }, useState() {}, useEffect() {}, useCallback() {}, useRef() {} }
  const plugin = loaded.factory((name) => {
    if (name === 'react') return fakeReact
    throw new Error(`unexpected require: ${name}`)
  })
  assert.deepEqual(Array.from(plugin.inject), ['slots', 'locale'])

  let dictionaries
  const registrations = []
  const disposers = []
  const ctx = {
    effect(fn) { disposers.push(fn()) },
    locale: {
      register(ns, dict) { dictionaries = { ns, dict }; return () => {} },
      bind() { return key => key },
    },
    slots: {
      inject(_slotName, cb) { return cb() },
      register(options, component) {
        registrations.push({ options, component })
        return () => {}
      },
    },
  }
  plugin.apply(ctx)
  const registration = registrations.find((item) => item.options.name === 'settings.section')
  const toggle = registrations.find((item) => item.options.name === 'conversation.input.model.options')
  assert.ok(dictionaries)
  const { zh, en } = dictionaries.dict
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  for (const key of ['nav', 'statusTitle', 'organizeTitle', 'scanTitle', 'sandboxTitle']) {
    assert.ok(key in zh && key in en, `缺少字典键 ${key}`)
  }
  assert.equal(registration.options.name, 'settings.section')
  assert.equal(registration.options.id, 'deepsafe')
  assert.equal(registration.options.locale, 'deepsafe-harness')
  assert.equal(typeof registration.options.label, 'function')
  assert.equal(typeof registration.component, 'function')
  assert.ok(toggle, '应注册模型菜单里的端云协作开关')
  assert.equal(toggle.options.id, 'deepsafe-ondevice')
  assert.equal(typeof toggle.component, 'function')
  assert.ok(disposers.length >= 1)
})

test('DeepSafeSection 初始 loading 与 ready 状态都能渲染', () => {
  const source = fs.readFileSync(path.join(packageRoot, 'client.js'), 'utf8')
  let loaded
  vm.runInNewContext(source, { window: { __ModuleLoader__: { load(spec) { loaded = spec } } } }, { filename: 'client.js' })

  function collectText(node) {
    if (node === null || node === undefined || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(collectText).join(' ')
    return (node.children || []).map(collectText).join(' ')
  }

  function hasNestedKv(node, inKv = false) {
    if (node === null || node === undefined || typeof node !== 'object') return false
    if (Array.isArray(node)) return node.some(child => hasNestedKv(child, inKv))
    const isKv = node.props && node.props.className === 'dsafe-kv'
    if (inKv && isKv) return true
    return (node.children || []).some(child => hasNestedKv(child, inKv || isKv))
  }

  function render(snapshot) {
    let cursor = 0
    const seeded = snapshot === undefined
      ? undefined
      : [{ phase: 'ready', data: snapshot, error: null, at: 1700000000000 }, 0]
    const fakeReact = {
      createElement(type, props, ...children) { return { type, props: props || {}, children } },
      useState(initial) {
        if (seeded !== undefined) return [seeded[cursor++], () => {}]
        return [typeof initial === 'function' ? initial() : initial, () => {}]
      },
      useEffect() {},
      useCallback(fn) { return fn },
    }
    const plugin = loaded.factory((name) => {
      if (name === 'react') return fakeReact
      throw new Error(`unexpected require: ${name}`)
    })
    const registrations = []
    plugin.apply({
      effect(fn) { fn() },
      locale: { register() { return () => {} }, bind() { return key => key } },
      slots: {
        inject(_name, cb) { return cb() },
        register(options, component) { registrations.push({ options, component }); return () => {} },
      },
    })
    const registration = registrations.find((item) => item.options.name === 'settings.section')
    const tree = registration.component({ t: key => key, close() {} })
    return { tree, text: collectText(tree) }
  }

  const loading = render(undefined)
  assert.match(loading.text, /loading/)
  assert.match(loading.text, /statusTitle/)

  const ready = render({
    mode: 'local',
    allowEscalation: false,
    docker: { installed: false, running: false, gpuAvailable: false, detail: '' },
    network: true,
    image: 'python:3.12-slim',
    gpu: 'auto',
    ssh: { active: false, mode: null, host: 'deepsafe-ssh', handle: null, root: null },
    components: null,
  })
  assert.match(ready.text, /mode_local/)
  assert.match(ready.text, /organizeTitle/)
  assert.match(ready.text, /scanTitle/)
  assert.match(ready.text, /sshIdle/)
  // 每一行自己是 .dsafe-kv 网格；外层不能再套 .dsafe-kv，否则会变成两列（回归）。
  assert.equal(hasNestedKv(ready.tree), false)
  assert.equal(hasNestedKv(loading.tree), false)
})

test('manifest 与 locale 元数据声明了 client 入口', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'))
  assert.equal(manifest.exports['./client'], './client.js')
  assert.ok(manifest.files.includes('client.js'))
  assert.equal(manifest.dsh.client.platform, 'web')
  assert.equal(manifest.dsh.client.immediately, true)
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-locale'))
  for (const lang of ['en', 'zh']) {
    const meta = JSON.parse(fs.readFileSync(path.join(packageRoot, 'locale', `${lang}.json`), 'utf8')).meta
    assert.match(meta.description, /DeepSafe/)
  }
})

test('apply 在 webServer 可用时注册只读状态路由', async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-status-route-')))
  const routes = []
  const ctx = {
    tools: {
      register() { return () => {} },
      guard() { return () => {} },
    },
    sandboxPolicy: {
      resolve() { return { mode: 'workspace-write', workspaceRoot: root } },
    },
    effect(fn) { return fn() },
    inject(deps, callback) {
      if (deps.includes('webServer')) {
        callback({
          webServer: { register(value) { routes.push(value); return () => {} } },
          effect(fn) { fn() },
        })
      }
    },
  }
  apply(ctx, { mode: 'local' })
  const route = routes.find((item) => item.path === '/deepsafe/status')
  assert.ok(route, '应注册 /deepsafe/status 路由')
  assert.equal(route.kind, 'exact')
  assert.equal(route.path, '/deepsafe/status')
  assert.equal(typeof route.resource, 'function')
  const response = await route.resource(new Request('http://127.0.0.1/deepsafe/status'))
  assert.equal(response.status, 200)
  const data = await response.json()
  assert.equal(data.mode, 'local')
  assert.equal(typeof data.docker.installed, 'boolean')
  assert.equal(data.ssh.host, 'deepsafe-ssh')
  const toggle = routes.find((item) => item.path === '/deepsafe/ondevice')
  assert.ok(toggle, '应注册 /deepsafe/ondevice 开关路由')
  assert.equal(typeof toggle.handler, 'function')
  const cleanup = routes.find((item) => item.path === '/deepsafe/session-cleanup')
  assert.ok(cleanup, '应注册 /deepsafe/session-cleanup 会话清理路由')
  assert.equal(typeof cleanup.handler, 'function')
})

test('client 从 Agent 预设 roster 中隐藏 ondevice / ondevice-worker 内部 preset', async () => {
  const source = fs.readFileSync(path.join(packageRoot, 'client.js'), 'utf8')
  let loaded
  vm.runInNewContext(source, { window: { __ModuleLoader__: { load(spec) { loaded = spec } } } }, { filename: 'client.js' })
  const fakeReact = { createElement() { return null }, useState() {}, useEffect() {}, useCallback() {} }
  const plugin = loaded.factory((name) => {
    if (name === 'react') return fakeReact
    throw new Error(`unexpected require: ${name}`)
  })
  const remote = {
    agentPresets: {
      list: async () => ({
        ok: true,
        value: {
          presets: [
            { id: 'ondevice', name: '端云协作' },
            { id: 'standard', name: '标准模式' },
            { id: 'ondevice-worker', name: '端云协作子智能体' },
          ],
        },
      }),
    },
  }
  plugin.apply({
    effect(fn) { fn() },
    locale: { register() { return () => {} }, bind() { return key => key } },
    slots: { inject() {}, register() { return () => {} } },
    inject(deps, cb) { cb({ remote }) },
  })
  const result = await remote.agentPresets.list()
  assert.deepEqual(result.value.presets.map((item) => item.id), ['standard'])
})
