/**
 * Deepsafe 的 shell executor：替换 dsh 的 `bash-sandbox` 服务实现。
 *
 * - local 模式：完全沿用 dsh 的 SandboxBashExecutor（macOS Seatbelt / Linux bwrap·Landlock），
 *   只把 `danger-full-access` 强制降回 `workspace-write`（可用配置 allowEscalation 放开）。
 * - docker 模式：命令通过 `docker exec -i -w <workdir> <cid> bash -c <command>` 执行，
 *   容器只挂载当前项目目录（宿主同路径），看不到项目外的任何宿主文件；
 *   联网、GPU、只读挂载由 DockerSandbox 管理（联网默认开启，可关闭）。
 */
import path from 'node:path'
import { SandboxBashExecutor } from '@deepseek-ai/dsh-bash-sandbox'
import { deepsafeState } from './lib/state.js'
import { canonicalRoot, canonicalize, isInsideRoot } from './lib/paths.js'

/** 运行结果投影：挂上 sandbox 事实（与 dsh 原生 decorateResult 相同的形状）。 */
function decorateResult(ex, map, mapError) {
  const base = ex.result.bind(ex)
  let decorated
  ex.result = () => {
    decorated ??= base().then(map, mapError)
    return decorated
  }
  return ex
}

export class DeepsafeBashExecutor extends SandboxBashExecutor {
  async execute(spec) {
    // SSH 模式下命令由 dsh 的远端执行主机运行，不允许回落到本机 shell（fail-closed）。
    if (deepsafeState.mode === 'ssh-safe' || deepsafeState.mode === 'ssh-full') {
      throw new Error(
        'Deepsafe 拒绝：当前处于 SSH 模式，命令应由 SSH 执行主机运行，不允许回退到本机 shell。'
        + '若路由异常请先切回 local/docker 再试。',
      )
    }
    const policy = spec.sandboxPolicy ?? this.ctx.sandboxPolicy.resolve()
    const manager = deepsafeState.manager
    if (manager !== null && deepsafeState.mode === 'docker') {
      return this.executeInDocker(spec, policy, manager)
    }
    // 本机隔离：严格边界——除非显式允许，否则任何升级请求都按 workspace-write 执行。
    if (policy.mode === 'danger-full-access' && deepsafeState.allowEscalation !== true) {
      return super.execute({ ...spec, sandboxPolicy: { ...policy, mode: 'workspace-write' } })
    }
    return super.execute(spec)
  }

  async executeInDocker(spec, policy, manager) {
    const readOnly = policy.mode === 'read-only'
    let argv
    const ex = await this.executeArgv(spec, async (signal) => {
      const container = await manager.ensure(policy.workspaceRoot, { readOnly })
      signal.throwIfAborted()
      const workdir = pickContainerWorkdir(policy.workspaceRoot, spec.workdir)
      const env = { ...(spec.env ?? {}), ...(spec.dshEnv ?? {}) }
      argv = manager.execArgv(container, { workdir, command: spec.command, env })
      return argv
    })
    return decorateResult(ex, (result) => ({
      ...result,
      sandbox: { mode: policy.mode, denied: false, enforcement: 'full' },
    }))
  }
}

/** 容器内工作目录：仍位于项目根内则用宿主同路径，否则回落项目根。 */
export function pickContainerWorkdir(root, workdir) {
  const realRoot = canonicalRoot(root)
  if (typeof workdir !== 'string' || workdir.length === 0) return realRoot
  const candidate = path.isAbsolute(workdir) ? workdir : path.resolve(realRoot, workdir)
  if (!isInsideRoot(realRoot, candidate)) return realRoot
  const canonical = canonicalize(candidate)
  return isInsideRoot(realRoot, canonical) ? canonical : realRoot
}

export default DeepsafeBashExecutor
