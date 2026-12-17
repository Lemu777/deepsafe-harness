/**
 * DeepSafe Harness 组合包入口（dsh bundle plugin）。
 *
 * 复用 DeepSeek Harness 现有子系统，不另造项目/沙箱模型：
 * - 项目边界 = dsh 会话工作目录 / workspace（ctx.sandboxPolicy.resolve 的 workspaceRoot）。
 * - 严格文件边界 = ctx.tools.guard 全局否决（所有文件类工具只能传项目内相对路径，审批无法绕过）。
 * - 本机隔离 = dsh sandbox-local（macOS Seatbelt / Linux bwrap·Landlock）。
 * - Linux Docker 沙箱 = 由 ./bash 替换 shell executor，容器只挂载当前项目目录；
 *   默认完整联网（Docker bridge），可通过工具或配置关闭（--network none）。
 * - SSH 模式 = 复用 dsh 原生执行主机（exec-host + exec-host-ssh + tool-exec-host）：
 *   ssh-safe 只在远端隔离区运行；ssh-full 授予远端完全访问权限；
 *   两种模式的所有文件/命令工具都由 dsh 路由到 SSH 主机执行。
 * - 自动分门别类 = 新工具 organize_files（plan / apply / undo，落盘撤销栈；SSH 模式下远端执行）。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { DockerSandbox } from './lib/docker.js'
import { createToolGuard, sshStateOf, workspaceRootOf } from './lib/guard.js'
import {
  applyOrganize,
  dshHome,
  formatPlan,
  planOrganize,
  undoOrganize,
} from './lib/organize.js'
import {
  DEFAULT_SSH_HANDLE,
  DEFAULT_SSH_QUARANTINE,
  expandRemotePath,
  isSshMode,
  sshOrganize,
  sshPrepare,
} from './lib/ssh.js'
import { deepSafeState } from './lib/state.js'

export const name = 'deepsafe-harness'
export const inject = ['tools', 'sandboxPolicy']

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', required: true },
    mode: { type: 'string', required: true },
    summary: { type: 'string', required: true },
  },
}

const ANY_RESULT_SCHEMA = {
  safeParse(value) {
    return { success: true, data: value }
  },
}

function renderSummary(_args, value) {
  return [{ type: 'text', text: value.summary }]
}

function modeLabel(mode) {
  if (mode === 'docker') return 'Linux Docker 沙箱'
  if (mode === 'ssh-safe') return 'SSH 安全模式（远端隔离区）'
  if (mode === 'ssh-full') return 'SSH 完全模式（远端完全访问）'
  return '本机隔离（dsh sandbox）'
}

function serviceOf(ctx, serviceName) {
  try {
    if (typeof ctx.get === 'function') return ctx.get(serviceName)
    return ctx[serviceName]
  } catch {
    return undefined
  }
}

function remoteSignal(exec) {
  return exec !== null && typeof exec === 'object' && exec.signal !== undefined
    ? exec.signal
    : new AbortController().signal
}

export function apply(ctx, config = {}) {
  const options = config !== null && typeof config === 'object' ? config : {}
  const manager = new DockerSandbox({
    docker: options.docker,
    image: options.image,
    network: options.network !== false,
    gpu: options.gpu ?? 'auto',
  })
  deepSafeState.manager = manager
  deepSafeState.mode = options.mode === 'docker' ? 'docker' : 'local'
  deepSafeState.allowEscalation = options.allowEscalation === true
  deepSafeState.ssh = { mode: null, handle: null, host: null, root: null }
  deepSafeState.sshSessions = new WeakMap()

  const sshHandle = typeof options.sshHandle === 'string' && options.sshHandle.length > 0
    ? options.sshHandle
    : DEFAULT_SSH_HANDLE
  const sshHost = typeof options.sshHost === 'string' && options.sshHost.length > 0
    ? options.sshHost
    : (process.env.DEEPSAFE_SSH_HOST ?? 'deepsafe-ssh')
  const sshQuarantine = typeof options.sshQuarantine === 'string' && options.sshQuarantine.length > 0
    ? options.sshQuarantine
    : DEFAULT_SSH_QUARANTINE
  const sshCwd = typeof options.sshCwd === 'string' && options.sshCwd.length > 0
    ? options.sshCwd
    : '~'

  // SSH 远程函数注册：等 exec-host 服务就绪后绑定（不阻塞本地/Docker 模式）。
  let sshRuntime = null
  if (typeof ctx.inject === 'function') {
    ctx.inject(['execHosts'], (scope) => {
      const execHosts = scope.execHosts
      const prepare = execHosts.define(sshPrepare, { result: ANY_RESULT_SCHEMA })
      const organize = execHosts.define(sshOrganize, { result: ANY_RESULT_SCHEMA })
      sshRuntime = { execHosts, prepare, organize }
      scope.effect(() => () => {
        if (sshRuntime !== null && sshRuntime.execHosts === execHosts) sshRuntime = null
      }, 'deepsafe-harness-ssh')
    })
  }

  function currentSshState(exec) {
    return sshStateOf(exec)
  }

  async function leaveSshMode(session) {
    const state = session !== undefined && session !== null
      ? deepSafeState.sshSessions.get(session)
      : (deepSafeState.ssh.mode === null ? undefined : deepSafeState.ssh)
    if (state === undefined || state === null) return false
    const toolExecHosts = serviceOf(ctx, 'toolExecHosts')
    if (toolExecHosts !== undefined && toolExecHosts !== null && session !== undefined && session !== null) {
      await toolExecHosts.set(session, undefined)
    }
    if (session !== undefined && session !== null) {
      const prev = state.prevSandboxMode
      if (prev === 'read-only' || prev === 'workspace-write' || prev === 'danger-full-access') {
        setSandboxMode(session, prev)
      }
      deepSafeState.sshSessions.delete(session)
    }
    deepSafeState.ssh = { mode: null, handle: null, host: null, root: null }
    return true
  }

  async function enterSshMode(session, targetMode, exec) {
    if (session === undefined || session === null) {
      throw new Error('DeepSafe SSH：进入 SSH 模式需要会话（session）')
    }
    const runtime = sshRuntime
    const toolExecHosts = serviceOf(ctx, 'toolExecHosts')
    if (runtime === null || toolExecHosts === undefined || toolExecHosts === null) {
      throw new Error(
        'DeepSafe SSH：SSH 执行主机未启用（需要 exec-host、exec-host-ssh、tool-exec-host 组合加载，'
        + `并确认 host=${sshHost} 可达）`,
      )
    }
    const signal = remoteSignal(exec)
    const handle = runtime.execHosts.handle(sshHandle)
    const caps = await runtime.execHosts.capabilities(handle, { signal })
    const home = typeof caps?.home === 'string' && caps.home.length > 0
      ? caps.home
      : caps?.cwd
    const rawTarget = targetMode === 'ssh-safe' ? sshQuarantine : sshCwd
    const remotePath = expandRemotePath(rawTarget, home)
    const prepared = await runtime.prepare(handle, { path: remotePath }, { signal })
    const root = prepared.path
    const existing = deepSafeState.sshSessions.get(session)
    const prevMode = existing !== undefined
      ? existing.prevSandboxMode
      : ctx.sandboxPolicy.resolve({ session }).mode
    const desired = targetMode === 'ssh-safe' ? 'workspace-write' : 'danger-full-access'
    setSandboxMode(session, desired)
    try {
      await toolExecHosts.set(session, { host: sshHandle, cwd: root })
    } catch (err) {
      setSandboxMode(session, prevMode)
      throw err
    }
    const state = { mode: targetMode, handle: sshHandle, host: sshHost, root, prevSandboxMode: prevMode }
    deepSafeState.sshSessions.set(session, state)
    deepSafeState.ssh = state
    deepSafeState.mode = targetMode
    return state
  }

  // 全局最终护栏：文件类工具只接受项目内相对路径；SSH 模式按远端隔离区校验。
  ctx.tools.guard(createToolGuard(ctx))

  async function runOrganize(args, exec, session) {
    const applySummary = (result, prefix) => {
      const skipped = result.skipped ?? 0
      if (result.moved === 0 && skipped === 0) return '没有需要整理的文件。'
      const lines = result.moves.map((m) => `- ${m.from} → ${m.to}`)
      const skippedNote = skipped > 0 ? `，跳过 ${skipped} 个冲突文件` : ''
      const body = lines.length > 0 ? `\n${lines.join('\n')}` : ''
      return `${prefix}整理 ${result.moved} 个文件${skippedNote}：${body}\n可用 organize_files action=undo 撤销本次整理。`
    }
    const sshState = currentSshState(exec)
    if (sshState !== undefined) {
      if (sshRuntime === null) {
        throw new Error('DeepSafe SSH：远程整理函数未就绪（exec-host 不可用）')
      }
      const handle = sshRuntime.execHosts.handle(sshState.handle ?? sshHandle)
      const remoteArgs = {
        action: args.action,
        root: sshState.root,
        dir: args.dir ?? '',
        conflict: args.conflict ?? 'rename',
      }
      const runOptions = { signal: remoteSignal(exec) }
      if (sshState.mode === 'ssh-safe') {
        runOptions.sandbox = { mode: 'workspace-write', workspaceRoot: sshState.root }
      }
      const result = await sshRuntime.organize(handle, remoteArgs, runOptions)
      if (args.action === 'plan') {
        return { action: 'plan', mode: deepSafeState.mode, summary: formatPlan(result) }
      }
      if (args.action === 'apply') {
        return { action: 'apply', mode: deepSafeState.mode, summary: applySummary(result, '已在 SSH 主机') }
      }
      const summary = result.restored === 0 && result.skipped === 0
        ? 'SSH 主机上没有可撤销的整理记录。'
        : `已在 SSH 主机撤销：还原 ${result.restored} 个文件${result.skipped > 0 ? `，跳过 ${result.skipped} 个（原文件已不存在）` : ''}。`
      return { action: 'undo', mode: deepSafeState.mode, summary }
    }
    const root = workspaceRootOf(ctx, exec)
    const dir = args.dir ?? ''
    if (args.action === 'plan') {
      const result = await planOrganize(root, dir)
      return { action: 'plan', mode: deepSafeState.mode, summary: formatPlan(result) }
    }
    if (args.action === 'apply') {
      const result = await applyOrganize(root, dir, {
        home: dshHome(process.env),
        conflict: args.conflict ?? 'rename',
      })
      return { action: 'apply', mode: deepSafeState.mode, summary: applySummary(result, '已') }
    }
    const result = await undoOrganize(root, { home: dshHome(process.env) })
    const summary = result.restored === 0 && result.skipped === 0
      ? '本项目没有可撤销的整理记录。'
      : `已撤销：还原 ${result.restored} 个文件${result.skipped > 0 ? `，跳过 ${result.skipped} 个（原文件已不存在）` : ''}。`
    return { action: 'undo', mode: deepSafeState.mode, summary }
  }

  ctx.tools.register(defineTool({
    name: 'organize_files',
    host: 'independent',
    description:
      '在当前项目内按文件类型自动分门别类整理文件。action=plan 只预览不移动；'
      + 'action=apply 执行移动（目标分类子目录如 图片/文档/表格/代码/其他，重名策略由 conflict 决定）；'
      + 'action=undo 撤销本项目最近一次 apply。dir 为项目内相对目录，省略表示项目根目录。'
      + 'conflict：rename=自动改名 name (1).ext（默认），skip=跳过已存在的目标文件，fail=发现冲突即报错且不移动任何文件。'
      + '只能操作当前项目目录，不递归、不碰隐藏文件。SSH 模式下在 SSH 主机的当前隔离区/工作目录执行。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['plan', 'apply', 'undo'],
        description: 'plan=预览计划，apply=执行整理，undo=撤销最近一次整理',
      },
      dir: {
        type: 'string',
        description: '项目内相对目录（可选，默认项目根目录）',
      },
      conflict: {
        type: 'string',
        enum: ['rename', 'skip', 'fail'],
        description: '目标已存在时的策略：rename=自动改名（默认），skip=跳过冲突文件，fail=报错且不移动任何文件',
      },
    },
    output: { schema: OUTPUT_SCHEMA, render: renderSummary },
    async execute(args, exec) {
      const session = exec !== null && typeof exec === 'object' ? exec.agent?.session : undefined
      return runOrganize(args, exec, session)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'deepsafe_sandbox',
    host: 'independent',
    description:
      '管理命令执行环境：本机隔离模式（dsh sandbox）、Linux Docker 沙箱模式、SSH 安全模式（完全在 SSH 主机隔离区运行）、'
      + 'SSH 完全模式（完全在 SSH 主机运行且拥有完全访问权限）。'
      + 'action=status 查看各模式与运行状态；action=start 启动当前项目的 Linux 沙箱并切换到 docker 模式；'
      + 'action=stop 停止当前项目沙箱并切回本机隔离；'
      + 'action=use 切换执行模式（mode=local/docker/ssh-safe/ssh-full；docker 首次执行命令时自动启动容器；'
      + 'SSH 模式的所有文件与命令工具都会在 SSH 主机上执行，安全模式仅限远端隔离区，完全模式拥有远端完全访问）；'
      + 'action=network 开关 Linux 沙箱联网（默认完整联网；enabled=false 即 --network none，会重建容器）。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['status', 'start', 'stop', 'use', 'network'],
        description: '要执行的管理动作',
      },
      mode: {
        type: 'string',
        enum: ['local', 'docker', 'ssh-safe', 'ssh-full'],
        description: 'action=use 时的目标执行模式',
      },
      enabled: {
        type: 'boolean',
        description: 'action=network 时：true 开启完整联网，false 关闭联网',
      },
    },
    output: { schema: OUTPUT_SCHEMA, render: renderSummary },
    async execute(args, exec) {
      const session = exec !== null && typeof exec === 'object' ? exec.agent?.session : undefined
      const sessionKey = session === undefined ? {} : { session }
      const root = workspaceRootOf(ctx, exec)
      const policy = ctx.sandboxPolicy.resolve(sessionKey)

      if (args.action === 'use') {
        if (args.mode === 'local' || args.mode === 'docker') {
          await leaveSshMode(session)
          if (args.mode === 'docker' && manager === null) {
            throw new Error('DeepSafe：Docker 管理器未初始化')
          }
          deepSafeState.mode = args.mode
          return {
            action: 'use',
            mode: deepSafeState.mode,
            summary: `执行模式已切换为：${modeLabel(deepSafeState.mode)}。`,
          }
        }
        if (isSshMode(args.mode)) {
          const state = await enterSshMode(session, args.mode, exec)
          const note = state.mode === 'ssh-safe'
            ? `所有文件与命令工具均已路由到 SSH 主机（${sshHost}），仅限隔离区 ${state.root}。`
            : `所有文件与命令工具均已路由到 SSH 主机（${sshHost}），拥有远端完全访问权限，工作目录 ${state.root}。`
          return {
            action: 'use',
            mode: state.mode,
            summary: `执行模式已切换为：${modeLabel(state.mode)}。${note}`,
          }
        }
        throw new Error('deepsafe_sandbox action=use 需要 mode 为 local、docker、ssh-safe 或 ssh-full')
      }

      if (args.action === 'network') {
        if (typeof args.enabled !== 'boolean') {
          throw new Error('deepsafe_sandbox action=network 需要布尔参数 enabled')
        }
        await manager.setNetwork(args.enabled)
        return {
          action: 'network',
          mode: deepSafeState.mode,
          summary: manager.network
            ? 'Linux 沙箱联网已开启（完整联网，Docker 默认 bridge）；下次执行命令自动生效。'
            : 'Linux 沙箱联网已关闭（--network none，容器内无法访问网络）；下次执行命令自动生效。',
        }
      }

      if (args.action === 'start') {
        if (isSshMode(deepSafeState.mode)) await leaveSshMode(session)
        const container = await manager.ensure(root, { readOnly: policy.mode === 'read-only' })
        deepSafeState.mode = 'docker'
        return {
          action: 'start',
          mode: deepSafeState.mode,
          summary: `Linux 沙箱已启动（容器 ${container.slice(0, 12)}，项目目录 ${root}，`
            + `联网：${manager.network ? '开启' : '关闭'}）。执行模式已切换为 Linux Docker 沙箱。`,
        }
      }

      if (args.action === 'stop') {
        await leaveSshMode(session)
        await manager.stop(root, { readOnly: false })
        await manager.stop(root, { readOnly: true })
        deepSafeState.mode = 'local'
        return {
          action: 'stop',
          mode: deepSafeState.mode,
          summary: '已停止沙箱/退出 SSH 模式，执行模式已切回本机隔离。',
        }
      }

      // status
      const activeSsh = currentSshState(exec) ?? (session === undefined && deepSafeState.ssh.mode !== null ? deepSafeState.ssh : undefined)
      const info = await manager.info()
      const status = manager.status()
      const dockerLine = info.installed
        ? (info.running ? `可用（${info.detail}）` : `已安装但不可用：${info.detail}`)
        : '未安装（未找到 docker 命令）'
      const lines = [
        `执行模式：${modeLabel(activeSsh?.mode ?? deepSafeState.mode)}`,
        `SSH 执行主机：host=${sshHost}，handle=${sshHandle}（${sshRuntime === null ? 'exec-host 未加载' : 'exec-host 已加载'}）`,
      ]
      if (activeSsh !== undefined && activeSsh !== null) {
        lines.push(
          `SSH 当前远端目录：${activeSsh.root}`
          + (activeSsh.mode === 'ssh-safe' ? '（隔离区；写入与文件工具参数均限制在此目录内）' : '（完全访问权限）'),
        )
      } else {
        lines.push(`SSH 安全模式隔离区：${sshQuarantine}；SSH 完全模式远端工作目录：${sshCwd}`)
      }
      lines.push(
        `Docker：${dockerLine}`,
        `镜像：${manager.image}`,
        `联网：${manager.network ? '开启（完整联网）' : '关闭（--network none）'}`,
        `GPU 设置：${manager.gpu}${info.running ? `（${info.gpuAvailable ? '检测到 nvidia runtime' : '无 nvidia runtime，自动退化为 CPU'}）` : ''}`,
        `运行中的沙箱：${status.containers.length === 0 ? '无' : status.containers.map((c) => `${c.name}(${c.cid.slice(0, 12)})`).join('，')}`,
        `当前项目目录：${root}`,
      )
      return { action: 'status', mode: activeSsh?.mode ?? deepSafeState.mode, summary: lines.join('\n') }
    },
  }))

  // 组合包卸载/重载时停掉本插件管理的容器，并清空共享状态。
  ctx.effect(() => () => {
    if (deepSafeState.manager === manager) deepSafeState.manager = null
    deepSafeState.ssh = { mode: null, handle: null, host: null, root: null }
    deepSafeState.sshSessions = new WeakMap()
    return manager.stopAll()
  }, 'deepsafe-harness')
}
