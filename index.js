/**
 * Deepsafe Harness 组合包入口（dsh bundle plugin）。
 *
 * 复用 DeepSeek Harness 现有子系统，不另造项目/沙箱模型：
 * - 项目边界 = dsh 会话工作目录 / workspace（ctx.sandboxPolicy.resolve 的 workspaceRoot）。
 * - 严格文件边界 = ctx.tools.guard 全局否决（所有文件类工具只能传项目内相对路径，审批无法绕过）。
 * - 本机隔离 = dsh sandbox-local（macOS Seatbelt / Linux bwrap·Landlock）。
 * - Linux Docker 沙箱 = 由 ./bash 替换 shell executor，容器只挂载当前项目目录；
 *   默认完整联网（Docker bridge），可通过工具或配置关闭（--network none）。
 * - 自动分门别类 = 新工具 organize_files（plan / apply / undo，落盘撤销栈）。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { DockerSandbox } from './lib/docker.js'
import { createToolGuard, workspaceRootOf } from './lib/guard.js'
import {
  applyOrganize,
  dshHome,
  formatPlan,
  planOrganize,
  undoOrganize,
} from './lib/organize.js'
import { deepsafeState } from './lib/state.js'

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

function renderSummary(_args, value) {
  return [{ type: 'text', text: value.summary }]
}

function modeLabel(mode) {
  return mode === 'docker' ? 'Linux Docker 沙箱' : '本机隔离（dsh sandbox）'
}

export function apply(ctx, config = {}) {
  const options = config !== null && typeof config === 'object' ? config : {}
  const manager = new DockerSandbox({
    docker: options.docker,
    image: options.image,
    network: options.network !== false,
    gpu: options.gpu ?? 'auto',
  })
  deepsafeState.manager = manager
  deepsafeState.mode = options.mode === 'docker' ? 'docker' : 'local'
  deepsafeState.allowEscalation = options.allowEscalation === true

  // 全局最终护栏：文件类工具只接受项目内相对路径。
  ctx.tools.guard(createToolGuard(ctx))

  ctx.tools.register(defineTool({
    name: 'organize_files',
    description:
      '在当前项目内按文件类型自动分门别类整理文件。action=plan 只预览不移动；'
      + 'action=apply 执行移动（目标分类子目录如 图片/文档/表格/代码/其他，重名自动加 (1)）；'
      + 'action=undo 撤销本项目最近一次 apply。dir 为项目内相对目录，省略表示项目根目录。'
      + '只能操作当前项目目录，不递归、不碰隐藏文件。',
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
    },
    output: { schema: OUTPUT_SCHEMA, render: renderSummary },
    async execute(args, exec) {
      const root = workspaceRootOf(ctx, exec)
      const dir = args.dir ?? ''
      if (args.action === 'plan') {
        const result = await planOrganize(root, dir)
        return { action: 'plan', mode: deepsafeState.mode, summary: formatPlan(result) }
      }
      if (args.action === 'apply') {
        const result = await applyOrganize(root, dir, { home: dshHome(process.env) })
        if (result.moved === 0) {
          return { action: 'apply', mode: deepsafeState.mode, summary: '没有需要整理的文件。' }
        }
        const lines = result.moves.map((m) => `- ${m.from} → ${m.to}`)
        return {
          action: 'apply',
          mode: deepsafeState.mode,
          summary: `已整理 ${result.moved} 个文件：\n${lines.join('\n')}\n可用 organize_files action=undo 撤销本次整理。`,
        }
      }
      const result = await undoOrganize(root, { home: dshHome(process.env) })
      const summary = result.restored === 0 && result.skipped === 0
        ? '本项目没有可撤销的整理记录。'
        : `已撤销：还原 ${result.restored} 个文件${result.skipped > 0 ? `，跳过 ${result.skipped} 个（原文件已不存在）` : ''}。`
      return { action: 'undo', mode: deepsafeState.mode, summary }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'deepsafe_sandbox',
    description:
      '管理命令执行环境：本机隔离模式（dsh sandbox）或 Linux Docker 沙箱模式。'
      + 'action=status 查看 Docker/联网/GPU/运行中容器；action=start 启动当前项目的 Linux 沙箱并切换到 docker 模式；'
      + 'action=stop 停止当前项目沙箱并切回本机隔离；action=use 仅切换执行模式（docker 模式首次执行命令时自动启动容器）；'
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
        enum: ['local', 'docker'],
        description: 'action=use 时的目标执行模式',
      },
      enabled: {
        type: 'boolean',
        description: 'action=network 时：true 开启完整联网，false 关闭联网',
      },
    },
    output: { schema: OUTPUT_SCHEMA, render: renderSummary },
    async execute(args, exec) {
      const root = workspaceRootOf(ctx, exec)
      const session = exec !== null && typeof exec === 'object' ? exec.agent?.session : undefined
      const policy = ctx.sandboxPolicy.resolve(session === undefined ? {} : { session })

      if (args.action === 'use') {
        if (args.mode !== 'local' && args.mode !== 'docker') {
          throw new Error('deepsafe_sandbox action=use 需要 mode 为 local 或 docker')
        }
        deepsafeState.mode = args.mode
        return {
          action: 'use',
          mode: deepsafeState.mode,
          summary: `执行模式已切换为：${modeLabel(deepsafeState.mode)}。`,
        }
      }

      if (args.action === 'network') {
        if (typeof args.enabled !== 'boolean') {
          throw new Error('deepsafe_sandbox action=network 需要布尔参数 enabled')
        }
        await manager.setNetwork(args.enabled)
        return {
          action: 'network',
          mode: deepsafeState.mode,
          summary: manager.network
            ? 'Linux 沙箱联网已开启（完整联网，Docker 默认 bridge）；下次执行命令自动生效。'
            : 'Linux 沙箱联网已关闭（--network none，容器内无法访问网络）；下次执行命令自动生效。',
        }
      }

      if (args.action === 'start') {
        const container = await manager.ensure(root, { readOnly: policy.mode === 'read-only' })
        deepsafeState.mode = 'docker'
        return {
          action: 'start',
          mode: deepsafeState.mode,
          summary: `Linux 沙箱已启动（容器 ${container.slice(0, 12)}，项目目录 ${root}，`
            + `联网：${manager.network ? '开启' : '关闭'}）。执行模式已切换为 Linux Docker 沙箱。`,
        }
      }

      if (args.action === 'stop') {
        await manager.stop(root, { readOnly: false })
        await manager.stop(root, { readOnly: true })
        deepsafeState.mode = 'local'
        return {
          action: 'stop',
          mode: deepsafeState.mode,
          summary: 'Linux 沙箱已停止，执行模式已切回本机隔离。',
        }
      }

      // status
      const info = await manager.info()
      const status = manager.status()
      const dockerLine = info.installed
        ? (info.running ? `可用（${info.detail}）` : `已安装但不可用：${info.detail}`)
        : '未安装（未找到 docker 命令）'
      const lines = [
        `执行模式：${modeLabel(deepsafeState.mode)}`,
        `Docker：${dockerLine}`,
        `镜像：${manager.image}`,
        `联网：${manager.network ? '开启（完整联网）' : '关闭（--network none）'}`,
        `GPU 设置：${manager.gpu}${info.running ? `（${info.gpuAvailable ? '检测到 nvidia runtime' : '无 nvidia runtime，自动退化为 CPU'}）` : ''}`,
        `运行中的沙箱：${status.containers.length === 0 ? '无' : status.containers.map((c) => `${c.name}(${c.cid.slice(0, 12)})`).join('，')}`,
        `当前项目目录：${root}`,
      ]
      return { action: 'status', mode: deepsafeState.mode, summary: lines.join('\n') }
    },
  }))

  // 组合包卸载/重载时停掉本插件管理的容器，并清空共享状态。
  ctx.effect(() => () => {
    if (deepsafeState.manager === manager) deepsafeState.manager = null
    return manager.stopAll()
  }, 'deepsafe-harness')
}
