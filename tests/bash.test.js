import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SandboxBashExecutor } from '@deepseek-ai/dsh-bash-sandbox'
import { DeepSafeBashExecutor, pickContainerWorkdir } from '../bash.js'
import { deepSafeState } from '../lib/state.js'

function tempDir() {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-bash-')))
}

function restoreState() {
  deepSafeState.manager = null
  deepSafeState.mode = 'local'
  deepSafeState.allowEscalation = false
}

test('docker 模式下 execute 通过 docker exec argv 走 executeArgv，并投影 sandbox 事实', async () => {
  const root = tempDir()
  fs.mkdirSync(path.join(root, 'sub'))
  const seen = []
  const manager = {
    ensureCalls: [],
    async ensure(r, opts) {
      this.ensureCalls.push({ root: r, opts })
      return 'cid-xyz'
    },
    execArgv(cid, opts) {
      return ['docker', 'exec', '-i', '-w', opts.workdir, cid, 'bash', '-c', opts.command]
    },
  }
  deepSafeState.manager = manager
  deepSafeState.mode = 'docker'

  const instance = Object.create(DeepSafeBashExecutor.prototype)
  instance.ctx = { sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: root }) } }
  instance.executeArgv = async (spec, prepare) => {
    const argv = await prepare(new AbortController().signal)
    seen.push({ argv, spec })
    return { result: async () => ({ exitCode: 0, stdout: { text: 'ok' }, stderr: { text: '' } }) }
  }

  const policy = { mode: 'workspace-write', workspaceRoot: root }
  const ex = await instance.execute({
    command: 'echo hi',
    workdir: path.join(root, 'sub'),
    sandboxPolicy: policy,
    env: { FOO: 'bar' },
  })
  const result = await ex.result()
  assert.deepEqual(seen[0].argv, [
    'docker', 'exec', '-i', '-w', pickContainerWorkdir(root, path.join(root, 'sub')), 'cid-xyz', 'bash', '-c', 'echo hi',
  ])
  assert.deepEqual(manager.ensureCalls, [{ root, opts: { readOnly: false } }])
  assert.deepEqual(result.sandbox, { mode: 'workspace-write', denied: false, enforcement: 'full' })

  // 只读策略会以只读方式 ensure，workdir 越界回落项目根
  await instance.execute({
    command: 'ls',
    workdir: '/etc',
    sandboxPolicy: { mode: 'read-only', workspaceRoot: root },
  })
  assert.deepEqual(manager.ensureCalls[1], { root, opts: { readOnly: true } })
  assert.equal(seen[1].argv[4], pickContainerWorkdir(root, '/etc'))
  restoreState()
})

test('local 模式：默认把 danger-full-access 强制降回 workspace-write；allowEscalation 可放开', async () => {
  const root = tempDir()
  const captured = []
  const parent = Object.getPrototypeOf(DeepSafeBashExecutor.prototype)
  const original = parent.execute
  parent.execute = async function (spec) {
    captured.push(spec.sandboxPolicy)
    return { result: async () => ({ exitCode: 0, stdout: { text: '' }, stderr: { text: '' } }) }
  }
  try {
    deepSafeState.manager = null
    deepSafeState.mode = 'docker' // 无 manager 时应回落到本机分支
    deepSafeState.allowEscalation = false
    const instance = Object.create(DeepSafeBashExecutor.prototype)
    instance.ctx = { sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: root }) } }

    await instance.execute({ command: 'ls', sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: root } })
    assert.equal(captured[0].mode, 'workspace-write')

    deepSafeState.allowEscalation = true
    await instance.execute({ command: 'ls', sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: root } })
    assert.equal(captured[1].mode, 'danger-full-access')

    await instance.execute({ command: 'ls', sandboxPolicy: { mode: 'read-only', workspaceRoot: root } })
    assert.equal(captured[2].mode, 'read-only')
  } finally {
    parent.execute = original
    restoreState()
  }
  assert.ok(SandboxBashExecutor)
})
