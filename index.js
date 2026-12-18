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
import os from 'node:os'
import fsp from 'node:fs/promises'
import path from 'node:path'
import zlib from 'node:zlib'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { appPaths, resolveAppDir } from './lib/appdirs.js'
import { ComponentManager } from './lib/components.js'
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
import { defaultScanRoots, scanClutter, summarizeClutter, writeScanReport } from './lib/scan.js'
import { deepSafeState } from './lib/state.js'
import { snapshotStatus } from './lib/status.js'
import { OnDeviceManager, ONDEVICE_PROVIDER } from './lib/ondevice.js'
import { HumanizerManager } from './lib/humanizer.js'
import { collectDeliverablePaths, collectFallbackWritePaths, normalizeFileCandidates } from './lib/session-files.js'
import { apply as applyConsult } from './consult.js'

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

const SCAN_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', required: true },
    mode: { type: 'string', required: true },
    summary: { type: 'string', required: true },
    reportPath: { type: 'string' },
    inventoryPath: { type: 'string' },
    totalFiles: { type: 'number' },
    clutterCount: { type: 'number' },
    clutterBytes: { type: 'number' },
    truncated: { type: 'boolean' },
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
  const componentOptions = options.components !== null && typeof options.components === 'object'
    ? options.components
    : {}
  const components = componentOptions instanceof ComponentManager
    ? componentOptions
    : new ComponentManager({
        appDir: typeof componentOptions.appDir === 'string' && componentOptions.appDir.length > 0
          ? path.resolve(componentOptions.appDir)
          : resolveAppDir(process.env),
        execFile: typeof componentOptions.execFile === 'function' ? componentOptions.execFile : undefined,
        fetchImpl: componentOptions.fetchImpl,
        platform: componentOptions.platform,
        arch: componentOptions.arch,
        now: componentOptions.now,
      })
  deepSafeState.manager = manager
  deepSafeState.components = components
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
  const scanConfig = options.scan !== null && typeof options.scan === 'object' ? options.scan : {}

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

  // 设置页的只读状态接口（仅当本组合包含 webServer，例如 Web / Desktop）。
  // webServer 默认要求已认证的 Peer，浏览器同源 Cookie 会随请求发送。
  // 端云协作开关：全局切换“新会话默认 preset”并启停本地 llama-server。
  let onDeviceManager = null
  let onDeviceFallbackDefault = 'standard'
  const onDeviceOf = () => {
    if (onDeviceManager === null) onDeviceManager = new OnDeviceManager({ appDir: resolveAppDir(process.env) })
    return onDeviceManager
  }
  let humanizerManager = null
  const humanizerOf = () => {
    if (humanizerManager === null) humanizerManager = new HumanizerManager({ appDir: resolveAppDir(process.env) })
    return humanizerManager
  }
  const onDeviceProfilePatchPath = () => {
    const dir = typeof process.env.DSH_PROFILE_DIR === 'string' && process.env.DSH_PROFILE_DIR.trim() !== ''
      ? process.env.DSH_PROFILE_DIR
      : path.join(os.homedir(), '.dsh', 'profiles', process.env.DSH_PROFILE || 'desktop')
    return path.join(dir, 'cordis.patch.yml')
  }
  const ON_DEVICE_BLOCK_RE = /# >>> deepsafe-ondevice[\s\S]*?# <<< deepsafe-ondevice <<<\n?/
  async function syncOnDeviceBlock(overlay) {
    const file = onDeviceProfilePatchPath()
    const text = await fsp.readFile(file, 'utf8')
    if (!ON_DEVICE_BLOCK_RE.test(text)) {
      throw new Error('profile patch 中找不到 deepsafe-ondevice 标记块')
    }
    const block = '# >>> deepsafe-ondevice (managed by DeepSafe 端云协作) >>>\n'
      + overlay.trimEnd() + '\n# <<< deepsafe-ondevice <<<\n'
    await fsp.writeFile(file, text.replace(ON_DEVICE_BLOCK_RE, block), 'utf8')
  }
  let onDeviceGuidanceDispose = null
  let onDeviceGuidanceModelId = null
  function onDeviceGuidanceText(providerModelId) {
    return `端云协作已开启（DeepSafe）。请把“简单、不重要、容错率高”的小任务自动交给端侧模型，以节省云端 token：例如文本分类、提取关键词、格式转换、短摘要、简单翻译、模板化小起草。做法：调用 subagent 工具，并指定 provider: deepsafe-ondevice、model: ${providerModelId}。重要、复杂、需要准确性或多步推理的任务不要交给端侧模型，继续由你（云端宿主模型）自己做或者使用云端子智能体；不确定时用云端。端侧子智能体运行在 workspace-write 隔离区：不能提权、切换沙箱/SSH 模式、修改宿主配置或者访问项目目录之外的路径；超出隔离的操作由宿主云端模型完成或明确批准。端侧子智能体可以调用 consult_cloud 向你求助。`
  }
  function setOnDeviceGuidance(active, providerModelId) {
    if (!active) {
      if (onDeviceGuidanceDispose !== null) {
        try { onDeviceGuidanceDispose() } catch {}
        onDeviceGuidanceDispose = null
        onDeviceGuidanceModelId = null
      }
      return
    }
    if (onDeviceGuidanceDispose !== null && onDeviceGuidanceModelId === providerModelId) return
    if (onDeviceGuidanceDispose !== null) {
      try { onDeviceGuidanceDispose() } catch {}
      onDeviceGuidanceDispose = null
    }
    try {
      const prompts = serviceOf(ctx, 'systemPrompt')
      if (prompts !== undefined && typeof prompts.section === 'function') {
        onDeviceGuidanceDispose = prompts.section({
          name: 'deepsafe:ondevice-collaboration',
          order: 900,
          text: onDeviceGuidanceText(providerModelId),
        })
        onDeviceGuidanceModelId = providerModelId
      }
    } catch {}
  }
  function onDeviceSelectionEntry(editor) {
    return editor.entries().find((item) =>
      typeof item.options?.id === 'string' && item.options.id.includes('subagent-model-selection'))
  }
  async function onDeviceState() {
    const presets = serviceOf(ctx, 'agentPresets')
    const defaultId = presets !== undefined && typeof presets.defaultId === 'string' ? presets.defaultId : null
    let status = null
    try { status = await onDeviceOf().status() } catch {}
    const models = Array.isArray(status?.models) ? status.models : []
    const selected = models.find((m) => m.selected === true) ?? null
    return {
      enabled: status?.mode === true,
      defaultPreset: defaultId,
      ready: status?.ready === true,
      running: status?.running === true,
      modelInstalled: status?.modelInstalled === true,
      runtimeInstalled: status?.runtimeInstalled === true,
      selectedModel: status?.selectedModel ?? null,
      providerModelId: selected?.modelId ?? null,
      recommendedModel: status?.recommendedModel ?? null,
      contextSize: status?.contextSize ?? null,
      maxParallel: status?.maxParallel ?? null,
      models,
    }
  }
  // 端云协作允许子智能体显式选端侧路由，但不再把 defaultModel 指到本地：
  // 只把当前选择的模型加入 allowedModels，让云端模型自己按任务难度决定是否派发。
  async function setOnDeviceSubagentRoute(enabled, providerModelId) {
    const editor = serviceOf(ctx, 'configEditor')
    if (editor === undefined) return
    const entry = onDeviceSelectionEntry(editor)
    if (entry === undefined) return
    await editor.edit(entry, (current) => {
      const next = { ...current }
      delete next.defaultModel
      if (enabled) {
        next.enabled = true
        next.allowedModels = [{ provider: ONDEVICE_PROVIDER, model: providerModelId }]
      } else {
        next.enabled = false
        next.allowedModels = []
      }
      return next
    })
  }
  async function setOnDeviceEnabled(enabled) {
    const mgr = onDeviceOf()
    if (enabled) {
      await mgr.enable()
      const overlay = await fsp.readFile(mgr.overlayPath, 'utf8')
      await syncOnDeviceBlock(overlay)
      const state = await onDeviceState()
      if (state.providerModelId === null) throw new Error('无法读取当前端侧模型')
      await setOnDeviceSubagentRoute(true, state.providerModelId)
      setOnDeviceGuidance(true, state.providerModelId)
    } else {
      await setOnDeviceSubagentRoute(false, null)
      await mgr.disable()
      setOnDeviceGuidance(false)
    }
    return await onDeviceState()
  }
  async function setOnDeviceModel(modelKey) {
    const mgr = onDeviceOf()
    await mgr.setModel(modelKey)
    const state = await onDeviceState()
    if (state.enabled && state.providerModelId !== null) {
      await setOnDeviceSubagentRoute(true, state.providerModelId)
      setOnDeviceGuidance(true, state.providerModelId)
    }
    return await onDeviceState()
  }
  async function downloadOnDeviceModel(modelKey) {
    const mgr = onDeviceOf()
    await mgr.downloadModelById(modelKey)
    return await setOnDeviceModel(modelKey)
  }
  void onDeviceState().then((state) => { if (state.enabled) setOnDeviceGuidance(true, state.providerModelId) }).catch(() => {})
  ctx.effect(() => () => setOnDeviceGuidance(false), 'deepsafe-harness: ondevice guidance')
  let humanizerGuidanceDispose = null
  const HUMANIZER_GUIDANCE = '人味改写已开启（DeepSafe Humanizer）。流程：(1) 在最终提交给用户的任何文本类成果（尤其是论文、文章、报告、邮件、长总结）之前，必须先调用 deepsafe_humanize 工具把全文改写一遍；代码块、命令、路径、纯数据和工具参数不改写。(2) 改写稿返回后，你必须以宿主模型身份做【语义保真度复核】：逐项对照原稿的事实、数字、单位、日期、名称、引文、否定/条件/因果/比较关系、限定程度、指代与原意，确认没有新增、删减或歪曲信息。(3) 若不够保真：不要整篇重写、不要再调用 humanizer，也不要退回机器腔；只在改写稿上做最小语义修复——只改必要的词、短语、标点或句子，尽量保持原句的句式、句型、句长分布、段落结构、语序与口吻（句式统计学规律改变最小）。(4) 修复后再复核一次，确认后才把最终文本作为答案提交。该开关与端云协作等其它选项独立并存。'
  function setHumanizerGuidance(active) {
    if (active) {
      if (humanizerGuidanceDispose !== null) return
      try {
        const prompts = serviceOf(ctx, 'systemPrompt')
        if (prompts !== undefined && typeof prompts.section === 'function') {
          humanizerGuidanceDispose = prompts.section({
            name: 'deepsafe:humanizer-rewrite',
            order: 901,
            text: HUMANIZER_GUIDANCE,
          })
        }
      } catch {}
    } else if (humanizerGuidanceDispose !== null) {
      try { humanizerGuidanceDispose() } catch {}
      humanizerGuidanceDispose = null
    }
  }
  async function setHumanizerEnabled(enabled) {
    const hm = humanizerOf()
    if (enabled) {
      await hm.enable()
      setHumanizerGuidance(true)
    } else {
      await hm.disable()
      setHumanizerGuidance(false)
    }
    return await hm.status()
  }
  async function downloadHumanizerModel(id) {
    const hm = humanizerOf()
    await hm.downloadQuant(id)
    return await hm.status()
  }
  async function setHumanizerQuant(id) {
    const hm = humanizerOf()
    await hm.setQuant(id)
    return await hm.status()
  }
  void humanizerOf().status().then((state) => { if (state.enabled) setHumanizerGuidance(true) }).catch(() => {})
  ctx.effect(() => () => setHumanizerGuidance(false), 'deepsafe-harness: humanizer guidance')
  ctx.tools.register(defineTool({
    name: 'deepsafe_humanize',
    host: 'independent',
    description: '人味改写（Humanizer 12B）：把最终要提交的文本（text）或项目内文本文件（file_path）改写成更像人写的中文/英文，同时保留数字、单位、日期、名称与引用。开启「人味改写」后，所有最终文本类成果都要先调用它；调用后宿主模型必须做语义保真度复核，不够保真时只在改写稿上做最小的语义修复（尽量保持句式、句型、句长统计与段落结构）。',
    parameters: {
      text: { type: 'string', description: '要改写的文本（与 file_path 二选一）' },
      file_path: { type: 'string', description: '项目内相对路径的文本文件（与 text 二选一）' },
    },
    output: { schema: OUTPUT_SCHEMA, render: renderSummary },
    async execute(args, exec) {
      const hm = humanizerOf()
      const st = await hm.status()
      if (st.enabled !== true) throw new Error('人味改写未开启：请先在模型菜单开启「人味改写」')
      if (st.installed !== true) throw new Error('人味改写模型尚未下载：请到 Settings → DeepSafe Harness → 人味改写 里下载')
      let text = typeof args.text === 'string' ? args.text : ''
      if (text.trim() === '' && typeof args.file_path === 'string' && args.file_path !== '') {
        const root = workspaceRootOf(ctx, exec)
        const input = args.file_path
        if (path.isAbsolute(input) || input.split(/[\\/]/).includes('..')) throw new Error('file_path 必须是项目内相对路径')
        const target = path.resolve(root, input)
        if (target !== root && !target.startsWith(root + path.sep)) throw new Error('file_path 必须在项目目录内')
        try { text = await fsp.readFile(target, 'utf8') } catch (err) { throw new Error('读取文本文件失败：' + String(err?.message ?? err)) }
      }
      if (text.trim() === '') throw new Error('需要 text 或 file_path')
      if (text.length > 200000) throw new Error('文本过长（上限 200000 字符）')
      const out = await hm.humanize(text)
      return { action: 'humanize', mode: `humanizer-${st.quantId}`, summary: out }
    },
  }))
  ctx.tools.register(defineTool({
    name: 'deepsafe_ondevice',
    host: 'independent',
    description: '端云协作（本地小模型）开关与模型选择：action=status 查看状态；enable/disable 开关；action=model 配合 model=e2b|4b|9b 切换模型；action=download 下载该模型（E2B 还会下载图像/音频多模态投影文件）。开启后只是把当前模型加入 subagent 可选的 allowedModels，不会把默认子智能体切到本地。',
    parameters: {
      action: { type: 'string', required: true, enum: ['status', 'enable', 'disable', 'model', 'download'] },
      model: { type: 'string', description: '端侧模型：e2b（16GB 推荐）/ 4b / 9b；仅在 action=model 时使用' },
    },
    output: { schema: OUTPUT_SCHEMA, render: renderSummary },
    async execute(args) {
      let state
      if (args.action === 'model') {
        if (typeof args.model !== 'string') throw new Error('action=model 需要 model 参数：e2b / 4b / 9b')
        state = await setOnDeviceModel(args.model)
      } else if (args.action === 'download') {
        if (typeof args.model !== 'string') throw new Error('action=download 需要 model 参数：e2b / 4b / 9b')
        state = await downloadOnDeviceModel(args.model)
      } else if (args.action === 'enable') state = await setOnDeviceEnabled(true)
      else if (args.action === 'disable') state = await setOnDeviceEnabled(false)
      else state = await onDeviceState()
      return {
        action: args.action,
        mode: state.enabled ? 'ondevice' : 'off',
        summary: `端云协作：${state.enabled ? '已开启' : '已关闭'}（模型 ${state.selectedModel ?? '?'} / ${state.providerModelId ?? '?'}，上下文 ${state.contextSize ?? '?'}，并发 ${state.maxParallel ?? '?'}；本地服务：${state.running ? '运行中' : '未运行'}；模型与运行时：${state.ready ? '就绪' : '未就绪'}）。`,
      }
    },
  }))
  ctx.tools.register(defineTool({
    name: 'deepsafe_transcribe_audio',
    host: 'independent',
    description: '用当前端云协作 E2B 多模态模型（mmproj 已加载）转写项目内的 WAV 音频，返回文本。仅在 E2B 被选中、多模态投影文件已安装且服务运行时可用。',
    parameters: {
      file_path: { type: 'string', required: true, description: '项目内相对路径的 .wav 音频文件' },
      prompt: { type: 'string', description: '可选的转写指令' },
    },
    output: { schema: OUTPUT_SCHEMA, render: renderSummary },
    async execute(args, exec) {
      const mgr = onDeviceOf()
      const st = await mgr.status()
      if (st.selectedModel !== 'e2b' || st.mmprojInstalled !== true) {
        throw new Error('音频转写需要端云协作模型为 E2B 且已下载多模态 mmproj（Settings → DeepSafe Harness → 端云协作 · 本地模型）')
      }
      if (st.running !== true) throw new Error('端云协作本地服务未运行：请先开启端云协作')
      const root = workspaceRootOf(ctx, exec)
      const input = typeof args.file_path === 'string' ? args.file_path : ''
      if (input === '' || path.isAbsolute(input) || input.split(/[\\/]/).includes('..')) throw new Error('file_path 必须是项目内相对路径')
      const target = path.resolve(root, input)
      if (target !== root && !target.startsWith(root + path.sep)) throw new Error('file_path 必须在项目目录内')
      if (path.extname(target).toLowerCase() !== '.wav') throw new Error('目前只支持 WAV 音频（.wav）')
      let data
      try { data = await fsp.readFile(target) } catch (err) { throw new Error('读取音频失败：' + String(err?.message ?? err)) }
      if (data.length > 30 * 1024 * 1024) throw new Error('音频文件过大（上限 30MB）')
      const prompt = typeof args.prompt === 'string' && args.prompt.trim() !== ''
        ? args.prompt
        : '请把这段音频里的语音转写成文字，只输出转写结果。'
      const modelId = st.models.find((m) => m.selected === true)?.modelId || 'deepsafe-ondevice-e2b'
      const response = await fetch(`http://127.0.0.1:${st.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer deepsafe-local' },
        body: JSON.stringify({
          model: modelId,
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              { type: 'input_audio', input_audio: { data: data.toString('base64'), format: 'wav' } },
            ],
          }],
          max_tokens: 2048,
          temperature: 0.2,
        }),
      })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error('端侧音频转写失败：' + (payload?.error?.message || ('HTTP ' + response.status)))
      const text = payload?.choices?.[0]?.message?.content
      const summary = typeof text === 'string'
        ? text
        : Array.isArray(text)
          ? text.map((part) => part?.text ?? '').join('')
          : ''
      if (summary.trim() === '') throw new Error('端侧模型没有返回转写文本')
      return { action: 'transcribe_audio', mode: 'ondevice-e2b-audio', summary: summary.trim() }
    },
  }))
  // ── 右键「删除会话及生成文件」 ───────────────────────────────────────────────
  const SESSION_CLEANUP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
  const isCleanupSessionId = (value) => typeof value === 'string' && SESSION_CLEANUP_ID_RE.test(value)

  function dshHomeRoots() {
    return [...new Set([path.resolve(dshHome(process.env)), path.resolve(path.join(os.homedir(), '.dsh'))])]
  }

  async function sessionDirForCleanup(sessionId) {
    for (const home of dshHomeRoots()) {
      const root = path.join(home, 'sessions')
      let buckets = []
      try { buckets = await fsp.readdir(root, { withFileTypes: true }) } catch { continue }
      for (const bucket of buckets) {
        if (!bucket.isDirectory()) continue
        const dir = path.join(root, bucket.name, sessionId)
        try { if ((await fsp.stat(dir)).isDirectory()) return dir } catch {}
      }
    }
    return null
  }

  async function readSessionEventsForCleanup(sessionId) {
    const sessions = serviceOf(ctx, 'sessions')
    const live = sessions !== undefined && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined
    if (live !== undefined) {
      try {
        if (typeof live.readEvents === 'function') return await live.readEvents()
        if (typeof live.snapshotEvents === 'function') return live.snapshotEvents()
      } catch {}
    }
    const dir = await sessionDirForCleanup(sessionId)
    if (dir === null) return []
    let names = []
    try { names = await fsp.readdir(dir) } catch { return [] }
    const log = names.find((n) => /^session\..*\.jsonl\.zstd$/.test(n)) ?? names.find((n) => n.endsWith('.jsonl.zstd'))
    if (log === undefined) return []
    try {
      const raw = zlib.zstdDecompressSync(await fsp.readFile(path.join(dir, log))).toString('utf8')
      const events = []
      for (const line of raw.split('\n')) {
        if (line.trim() === '') continue
        try { events.push(JSON.parse(line)) } catch {}
      }
      return events
    } catch { return [] }
  }

  function sessionCwdFromCleanupEvents(events) {
    const meta = events.find((e) => e !== null && typeof e === 'object' && e.type === 'session')
    if (meta !== undefined && typeof meta.cwd === 'string' && meta.cwd !== '') return meta.cwd
    return null
  }

  /** 找本会话新建的文件：优先 workspaceChanges 的 before/after，退而用工具调用参数。 */
  async function collectSessionNewFiles(sessionId) {
    const events = await readSessionEventsForCleanup(sessionId)
    const candidates = new Set(collectDeliverablePaths(events))
    const changes = serviceOf(ctx, 'workspaceChanges')
    const sessions = serviceOf(ctx, 'sessions')
    const live = sessions !== undefined && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined
    let usedSummary = false
    if (changes !== undefined && typeof changes.summary === 'function' && live !== undefined) {
      for (const e of events) {
        if (e?.type !== 'workspace/changes') continue
        let sum = null
        try { sum = changes.summary(sessionId, e.seq) } catch {}
        if (sum === null || sum === undefined || !Array.isArray(sum.files)) continue
        usedSummary = true
        for (let i = 0; i < sum.files.length; i += 1) {
          let d = null
          try { d = await changes.diff(sessionId, e.seq, i, new AbortController().signal) } catch { continue }
          if (d === null || d === undefined || d.kind !== 'text') continue
          if (d.before === false && d.after === true) {
            const f = sum.files[i]
            if (f !== null && typeof f === 'object' && typeof f.path === 'string') {
              candidates.add(path.isAbsolute(f.path) ? f.path : path.resolve(sum.cwd || '', f.path))
            }
          }
        }
      }
    }
    if (!usedSummary) {
      const cwd = sessionCwdFromCleanupEvents(events)
      for (const p of collectFallbackWritePaths(events, cwd)) candidates.add(p)
    }
    let files = await normalizeFileCandidates([...candidates], (p) => fsp.stat(p))
    const protectedRoots = dshHomeRoots().flatMap((home) => [path.join(home, 'sessions'), path.join(home, 'storages')])
    files = files.filter((p) => !protectedRoots.some((r) => p === r || p.startsWith(r + path.sep)))
    files.sort()
    return files
  }

  async function forgetSessionInWorkspace(sessionId) {
    const registry = serviceOf(ctx, 'workspaceRegistry')
    if (registry === undefined) return
    try {
      if (Array.isArray(registry.archivedSessionIds) && registry.archivedSessionIds.includes(sessionId)) {
        await registry.unarchiveSession(sessionId)
      }
    } catch {}
    try {
      if (Array.isArray(registry.pinnedSessionIds) && registry.pinnedSessionIds.includes(sessionId)) {
        await registry.unpinSession(sessionId)
      }
    } catch {}
    try {
      if (typeof registry.list === 'function') {
        for (const ws of registry.list()) {
          if (ws !== null && typeof ws === 'object' && Array.isArray(ws.sessionIds)
            && ws.sessionIds.includes(sessionId) && typeof ws.detachSession === 'function') {
            await ws.detachSession(sessionId)
          }
        }
      }
    } catch {}
  }

  async function previewSessionCleanup(sessionId) {
    if (!isCleanupSessionId(sessionId)) throw new Error('无效的会话 ID')
    const files = await collectSessionNewFiles(sessionId)
    const dir = await sessionDirForCleanup(sessionId)
    return { sessionId, files, sessionDir: dir, fileCount: files.length }
  }

  async function performSessionCleanup(sessionId) {
    if (!isCleanupSessionId(sessionId)) throw new Error('无效的会话 ID')
    const dir = await sessionDirForCleanup(sessionId)
    const sessions = serviceOf(ctx, 'sessions')
    const live = sessions !== undefined && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined
    if (dir === null && live === undefined) throw new Error('找不到这个会话')
    const files = await collectSessionNewFiles(sessionId)
    const removed = []
    for (const p of files) {
      try {
        const st = await fsp.lstat(p)
        if (st.isSymbolicLink() || !st.isFile()) continue
        await fsp.unlink(p)
        removed.push(p)
      } catch {}
    }
    await forgetSessionInWorkspace(sessionId)
    if (dir !== null) await fsp.rm(dir, { recursive: true, force: true })
    for (const home of dshHomeRoots()) {
      const projcache = path.join(home, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
      await fsp.rm(projcache, { force: true }).catch(() => {})
    }
    return { sessionId, files: removed, fileCount: removed.length, sessionRemoved: dir !== null }
  }

  ctx.tools.register(defineTool({
    name: 'deepsafe_session_cleanup',
    description: '管理「删除会话及新建文件」：action=preview 预览某个会话新建的文件，action=delete 删除该会话、工作区归属及这些新建文件。删除不可恢复。',
    host: 'independent',
    parameters: {
      action: { type: 'string', required: true, enum: ['preview', 'delete'] },
      sessionId: { type: 'string', required: true, description: '会话 ID' },
    },
    output: { schema: OUTPUT_SCHEMA, render: renderSummary },
    async execute(args) {
      if (args.action === 'preview') {
        const p = await previewSessionCleanup(args.sessionId)
        const lines = p.files.slice(0, 30).map((x) => '- ' + x).join('\n')
        return { action: 'preview', mode: 'session-cleanup', summary: `会话 ${args.sessionId} 有 ${p.fileCount} 个新建文件${lines ? '：\n' + lines : '。'}` }
      }
      const r = await performSessionCleanup(args.sessionId)
      return { action: 'delete', mode: 'session-cleanup', summary: `已删除会话 ${args.sessionId}，并删除 ${r.fileCount} 个新建文件。` }
    },
  }))
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (scope) => {
      const dispose = scope.webServer.register({
        kind: 'exact',
        path: '/deepsafe/status',
        resource: async () => {
          try {
            const payload = await snapshotStatus(deepSafeState, { sshHost })
            return new Response(JSON.stringify(payload), {
              status: 200,
              headers: {
                'content-type': 'application/json; charset=utf-8',
                'cache-control': 'no-store',
                'x-content-type-options': 'nosniff',
              },
            })
          } catch (err) {
            return new Response(JSON.stringify({ error: String(err?.message ?? err) }), {
              status: 500,
              headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
            })
          }
        },
      })
      scope.effect(() => dispose, 'deepsafe-harness: status route')

      const disposeOnDevice = scope.webServer.register({
        kind: 'exact',
        path: '/deepsafe/ondevice',
        handler: async (req, res) => {
          const reply = (status, payload) => {
            const body = JSON.stringify(payload)
            res.writeHead(status, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
              'content-length': Buffer.byteLength(body),
              'x-content-type-options': 'nosniff',
            })
            res.end(body)
          }
          try {
            if (req.method === 'GET') { reply(200, await onDeviceState()); return }
            if (req.method !== 'POST') { reply(405, { error: 'method not allowed' }); return }
            let raw = ''
            for await (const chunk of req) {
              raw += chunk
              if (raw.length > 65536) throw new Error('request body too large')
            }
            let body = {}
            try { body = raw ? JSON.parse(raw) : {} } catch { reply(400, { error: 'invalid JSON' }); return }
            if (typeof body.enabled === 'boolean') { reply(200, await setOnDeviceEnabled(body.enabled)); return }
            if (typeof body.downloadModel === 'string') { reply(200, await downloadOnDeviceModel(body.downloadModel)); return }
            if (typeof body.model === 'string') { reply(200, await setOnDeviceModel(body.model)); return }
            reply(400, { error: 'expected {enabled: boolean}, {model: string} or {downloadModel: string}' })
          } catch (err) {
            reply(500, { error: String(err?.message ?? err) })
          }
        },
      })
      scope.effect(() => disposeOnDevice, 'deepsafe-harness: ondevice route')
      const disposeHumanizer = scope.webServer.register({
        kind: 'exact',
        path: '/deepsafe/humanizer',
        handler: async (req, res) => {
          const reply = (status, payload) => {
            const body = JSON.stringify(payload)
            res.writeHead(status, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
              'content-length': Buffer.byteLength(body),
              'x-content-type-options': 'nosniff',
            })
            res.end(body)
          }
          try {
            if (req.method === 'GET') { reply(200, await humanizerOf().status()); return }
            if (req.method !== 'POST') { reply(405, { error: 'method not allowed' }); return }
            let raw = ''
            for await (const chunk of req) {
              raw += chunk
              if (raw.length > 65536) throw new Error('request body too large')
            }
            let body = {}
            try { body = raw ? JSON.parse(raw) : {} } catch { reply(400, { error: 'invalid JSON' }); return }
            if (typeof body.enabled === 'boolean') { reply(200, await setHumanizerEnabled(body.enabled)); return }
            if (typeof body.downloadQuant === 'string') { reply(200, await downloadHumanizerModel(body.downloadQuant)); return }
            if (typeof body.quant === 'string') { reply(200, await setHumanizerQuant(body.quant)); return }
            reply(400, { error: 'expected {enabled: boolean}, {quant: string} or {downloadQuant: string}' })
          } catch (err) {
            reply(500, { error: String(err?.message ?? err) })
          }
        },
      })
      scope.effect(() => disposeHumanizer, 'deepsafe-harness: humanizer route')
      const disposeSessionCleanup = scope.webServer.register({
        kind: 'exact',
        path: '/deepsafe/session-cleanup',
        handler: async (req, res) => {
          const reply = (status, payload) => {
            const body = JSON.stringify(payload)
            res.writeHead(status, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
              'content-length': Buffer.byteLength(body),
              'x-content-type-options': 'nosniff',
            })
            res.end(body)
          }
          try {
            if (req.method !== 'POST') { reply(405, { error: 'method not allowed' }); return }
            let raw = ''
            for await (const chunk of req) {
              raw += chunk
              if (raw.length > 65536) throw new Error('request body too large')
            }
            let body = {}
            try { body = raw ? JSON.parse(raw) : {} } catch { reply(400, { error: 'invalid JSON' }); return }
            if (typeof body.sessionId !== 'string') { reply(400, { error: 'sessionId required' }); return }
            if (body.action === 'delete') {
              reply(200, await performSessionCleanup(body.sessionId))
              return
            }
            reply(200, await previewSessionCleanup(body.sessionId))
          } catch (err) {
            reply(500, { error: String(err?.message ?? err) })
          }
        },
      })
      scope.effect(() => disposeSessionCleanup, 'deepsafe-harness: session cleanup route')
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

  // consult_cloud 全局可用：端云协作开启后，本地 9B 子智能体（继承父会话 preset）也能向云端求助。
  applyConsult(ctx)

  // 全局最终护栏：文件类工具只接受项目内相对路径；SSH 模式按远端隔离区校验。
  ctx.tools.guard(createToolGuard(ctx))

  // 端云协作安全边界：本地 9B 子智能体始终被锁在 workspace-write 隔离区内工作。
  // 它不能提权、不能切换沙箱/SSH 模式，也不能调用能改变宿主配置的工具；
  // 超出隔离范围的操作必须通过 consult_cloud 请宿主云端模型完成或明确批准。
  const ON_DEVICE_WORKER_PRESET = 'ondevice-worker'
  const ON_DEVICE_WORKER_FORBIDDEN = new Set([
    'plugin_manager',
    'cua_run_code',
    'workflow',
    'subagent',
    'subagent_fork',
    'schedule_create',
    'schedule_edit',
    'schedule_view',
    'schedule_list',
  ])
  function onDeviceWorker(exec) {
    try {
      const session = exec !== null && typeof exec === 'object' ? exec.agent?.session : undefined
      if (session === undefined || session === null) return false
      const presets = serviceOf(ctx, 'agentPresets')
      if (typeof presets?.presetForSession === 'function'
        && presets.presetForSession(session) === ON_DEVICE_WORKER_PRESET) return true
      const current = exec?.agent?.model?.current?.()
      return current?.provider === ONDEVICE_PROVIDER
    } catch {
      return false
    }
  }
  const onDeviceBoundaryDenial = {
    reason:
      '端云协作安全边界：本地 9B 子智能体不能提权、切换沙箱/SSH 模式或执行隔离区之外的改动。'
      + '请调用 consult_cloud 向宿主云端模型说明需求，由宿主模型完成或明确批准后再继续。',
  }
  ctx.tools.guard((exec) => {
    if (!onDeviceWorker(exec)) return undefined
    try {
      const session = exec?.agent?.session
      if (session && ctx.sandboxPolicy.resolve({ session }).mode === 'danger-full-access') {
        setSandboxMode(session, 'workspace-write')
      }
    } catch {}
    const args = exec.arguments !== null && typeof exec.arguments === 'object' ? exec.arguments : {}
    if ((exec.name === 'bash' || exec.name === 'pwsh') && args.sandbox_permissions !== undefined) {
      return onDeviceBoundaryDenial
    }
    if (exec.name === 'deepsafe_sandbox' && args.action !== 'status') {
      return onDeviceBoundaryDenial
    }
    if (ON_DEVICE_WORKER_FORBIDDEN.has(exec.name)) return onDeviceBoundaryDenial
    return undefined
  })
  // 子智能体会继承宿主会话的 sandbox 覆盖项；如果宿主处于 danger-full-access，
  // 在 worker 创建时立即把它的沙箱模式降回 workspace-write（其余模式保持原样）。
  if (typeof ctx.on === 'function') {
    ctx.on('agent/created', (payload) => {
      const session = payload?.agent?.session
      if (session === undefined || session === null) return
      try {
        const presets = serviceOf(ctx, 'agentPresets')
        if (typeof presets?.presetForSession !== 'function') return
        const localModel = payload?.agent?.model?.current?.()
        if (presets.presetForSession(session) !== ON_DEVICE_WORKER_PRESET
          && localModel?.provider !== ONDEVICE_PROVIDER) return
        const policy = ctx.sandboxPolicy.resolve({ session })
        if (policy.mode === 'danger-full-access') setSandboxMode(session, 'workspace-write')
      } catch {}
    })
  }

  async function assertLinuxEnabled() {
    if (await components.isEnabled('linux')) return
    throw new Error(
      'Linux 子系统尚未安装或未开启（默认不存在）：请运行 deepsafe console 打开本地控制台，'
      + '点击“下载镜像”并“安装并开启”后，再切换到 docker 模式。',
    )
  }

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
      + 'action=apply 执行移动（目标分类子目录为 Images/Documents/Spreadsheets/Code 等英文名，重名策略由 conflict 决定）；'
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

  async function runScan(args) {
    const appDir = typeof scanConfig.appDir === 'string' && scanConfig.appDir.length > 0
      ? path.resolve(scanConfig.appDir)
      : resolveAppDir(process.env)
    const paths = appPaths({ appDir })
    const baseRoots = Array.isArray(scanConfig.roots) && scanConfig.roots.length > 0
      ? scanConfig.roots
      : defaultScanRoots({
          homedir: typeof scanConfig.homedir === 'string' && scanConfig.homedir.length > 0 ? scanConfig.homedir : os.homedir(),
          env: process.env,
          platform: process.platform,
        })
    const knownKeys = baseRoots.map((root) => root.key)
    let roots = baseRoots
    if (typeof args.roots === 'string' && args.roots.trim().length > 0) {
      const requested = args.roots.split(',').map((key) => key.trim()).filter((key) => key.length > 0)
      for (const key of requested) {
        if (!knownKeys.includes(key)) {
          throw new Error(`scan_clutter：未知扫描根 ${key}（可选：${knownKeys.join(', ')}）`)
        }
      }
      roots = baseRoots.filter((root) => requested.includes(root.key))
      if (roots.length === 0) throw new Error('scan_clutter：扫描根不能为空')
    }
    const result = await scanClutter({ ...scanConfig, roots, appDir })
    let reportPaths = null
    if (args.report !== false) {
      const stamp = result.scannedAt.replace(/[:.]/g, '-')
      reportPaths = await writeScanReport(result, path.join(paths.reportsDir, `scan-${stamp}`))
    }
    return {
      action: 'scan',
      mode: deepSafeState.mode,
      summary: summarizeClutter(result, reportPaths),
      ...(reportPaths === null ? {} : { reportPath: reportPaths.reportPath, inventoryPath: reportPaths.inventoryPath }),
      totalFiles: result.totalFiles,
      clutterCount: result.clutterCount,
      clutterBytes: result.clutterBytes,
      truncated: result.truncated,
    }
  }

  ctx.tools.register(defineTool({
    name: 'scan_clutter',
    host: 'independent',
    description:
      '只读扫描本机常见杂乱目录并给出可解释清单与报告：默认递归扫描 Desktop/Downloads/Documents，'
      + '以及 home 顶层文件；不跟随符号链接、跳过隐藏项与系统/依赖目录。'
      + '只读扫描：不会移动、改名或删除任何文件，也不会在被扫描目录中创建文件；'
      + '报告与索引只写入 DeepSafe 应用数据目录的 reports/ 下。'
      + 'roots 可选 desktop,downloads,documents,home 的逗号分隔子集；report=false 可不生成报告文件。'
      + '扫描结果用于定位杂乱文件，实际整理仍需显式调用 organize_files 由用户确认。',
    parameters: {
      roots: {
        type: 'string',
        description: '扫描根子集（逗号分隔）：desktop,downloads,documents,home；省略表示全部默认根',
      },
      report: {
        type: 'boolean',
        description: '是否在应用数据目录写入 report.md 与 inventory.json（默认 true）',
      },
    },
    output: { schema: SCAN_OUTPUT_SCHEMA, render: renderSummary },
    async execute(args) {
      return runScan(args)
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
      + 'action=use 切换执行模式（mode=local/docker/ssh-safe/ssh-full；docker 首次执行命令时自动启动容器，'
      + '但 Linux 子系统默认不存在，需先运行 deepsafe console 下载镜像并安装开启；'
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
          if (args.mode === 'docker') await assertLinuxEnabled()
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
        await assertLinuxEnabled()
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
      const componentState = await components.readState()
      const labelOf = (entry) => (entry.enabled ? '已开启' : (entry.installed ? '已安装未开启' : '未安装'))
      const linuxEntry = componentState.components.linux
      const windowsEntry = componentState.components.windowsVm
      lines.push(
        `Linux 子系统（Docker）：${labelOf(linuxEntry)}；镜像 ${linuxEntry.image}${linuxEntry.imageReady ? ' 已下载' : ' 未下载'}`,
        `Windows 虚拟机（QEMU）：${labelOf(windowsEntry)}；镜像 ${windowsEntry.imagePath ?? '未提供'}`,
        '可选组件控制台：运行 deepsafe console 下载镜像 / 安装开启（默认均不存在）',
      )
      return { action: 'status', mode: activeSsh?.mode ?? deepSafeState.mode, summary: lines.join('\n') }
    },
  }))

  // 组合包卸载/重载时停掉本插件管理的容器，并清空共享状态。
  ctx.effect(() => () => {
    if (deepSafeState.manager === manager) deepSafeState.manager = null
    if (deepSafeState.components === components) deepSafeState.components = null
    deepSafeState.ssh = { mode: null, handle: null, host: null, root: null }
    deepSafeState.sshSessions = new WeakMap()
    return manager.stopAll()
  }, 'deepsafe-harness')
}
