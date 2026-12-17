/**
 * `consult_cloud` 工具插件：本地子智能体遇到搞不定/复杂/不确定的任务时，
 * 自动咨询云端宿主模型。未单独配置（config 或 DEEPSAFE_CONSULT_PROVIDER/MODEL）时，
 * 直接使用宿主会话当前选中的云端模型（subagent 树根 / 默认模型选择）。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'deepsafe-consult'
export const inject = ['tools']

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    answer: { type: 'string', required: true },
    provider: { type: 'string', required: true },
    model: { type: 'string', required: true },
    source: { type: 'string', required: true },
  },
}

function serviceOf(ctx, serviceName) {
  try {
    if (typeof ctx.get === 'function') return ctx.get(serviceName)
    return ctx[serviceName]
  } catch {
    return undefined
  }
}

function validSelection(value) {
  if (value === null || typeof value !== 'object') return null
  const provider = typeof value.provider === 'string' && value.provider.length > 0 ? value.provider : null
  const model = typeof value.model === 'string' && value.model.length > 0 ? value.model : null
  if (provider === null || model === null) return null
  return { provider, model }
}

export function resolveCloudSelection(ctx, exec, config = {}) {
  const configuredProvider = (typeof config.provider === 'string' && config.provider.trim())
    || (typeof process.env.DEEPSAFE_CONSULT_PROVIDER === 'string' && process.env.DEEPSAFE_CONSULT_PROVIDER.trim())
  const configuredModel = (typeof config.model === 'string' && config.model.trim())
    || (typeof process.env.DEEPSAFE_CONSULT_MODEL === 'string' && process.env.DEEPSAFE_CONSULT_MODEL.trim())
  if (configuredProvider && configuredModel) {
    return { provider: configuredProvider, model: configuredModel, source: 'configured' }
  }

  const agent = exec !== null && typeof exec === 'object' ? exec.agent : undefined
  try {
    const subagents = serviceOf(ctx, 'subagents')
    if (subagents !== undefined && subagents !== null && typeof subagents.rootOf === 'function' && agent !== undefined) {
      const root = subagents.rootOf(agent)
      const current = validSelection(root?.model?.current?.())
      if (current !== null) return { ...current, source: 'host' }
    }
  } catch {
    // 非 subagent 树或服务不可用，退回默认模型选择
  }
  try {
    const current = validSelection(agent?.model?.current?.())
    if (current !== null && current.provider !== 'deepsafe-ondevice') return { ...current, source: 'host' }
  } catch {}
  try {
    const defaultModel = serviceOf(ctx, 'agentDefaultModel') ?? serviceOf(ctx, 'agentDefaultModelService')
    const selection = typeof defaultModel?.currentSelection === 'function'
      ? defaultModel.currentSelection()
      : undefined
    const current = validSelection(selection)
    if (current !== null) return { ...current, source: 'host-default' }
  } catch {}
  throw new Error(
    'consult_cloud：无法确定云端宿主模型。请在普通云端会话中使用，或单独配置 '
    + 'DEEPSAFE_CONSULT_PROVIDER / DEEPSAFE_CONSULT_MODEL。',
  )
}

async function runConsult(ctx, args, exec, config) {
  const llm = serviceOf(ctx, 'llm')
  const invoke = typeof llm?.stream === 'function'
    ? (request) => llm.stream(request)
    : (typeof llm?.generate === 'function' ? (request) => llm.generate(request) : null)
  if (invoke === null) {
    throw new Error('consult_cloud：当前上下文没有可用的云端 LLM 服务')
  }
  const selection = resolveCloudSelection(ctx, exec, config)
  const question = typeof args.question === 'string' ? args.question.trim() : ''
  if (question === '') throw new Error('consult_cloud 需要非空的 question')
  const contextText = typeof args.context === 'string' && args.context.trim() !== ''
    ? `\n\n相关上下文：\n${args.context.trim()}`
    : ''
  const maxTokens = Number.isInteger(config.maxTokens) && config.maxTokens > 0 ? config.maxTokens : 2048
  const timeoutMs = Number.isInteger(config.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : 120000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const onAbort = () => controller.abort()
  if (exec?.signal !== undefined) {
    if (exec.signal.aborted) controller.abort()
    else exec.signal.addEventListener?.('abort', onAbort, { once: true })
  }
  try {
    const request = {
      provider: selection.provider,
      model: selection.model,
      maxTokens,
      signal: controller.signal,
      system:
        '你是云端宿主模型，正在作为顾问回答本地 9B 模型的求助。'
        + '请基于给定上下文给出直接、可执行、简洁的建议或结论；'
        + '如果信息不足，明确说明需要补充什么，不要编造文件内容或执行结果。',
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: `本地模型请求咨询：\n${question}${contextText}` }],
        },
      ],
    }
    let stream = await invoke(request)
    let answer = ''
    if (stream !== null && typeof stream === 'object' && typeof stream[Symbol.asyncIterator] === 'function') {
      for await (const chunk of stream) {
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') answer += chunk.text
        else if (chunk?.type === 'text' && typeof chunk.text === 'string') answer += chunk.text
      }
    } else if (typeof stream === 'string') {
      answer = stream
    } else if (stream !== null && typeof stream === 'object' && typeof stream.text === 'string') {
      answer = stream.text
    }
    answer = answer.trim()
    if (answer === '') throw new Error('consult_cloud：云端模型没有返回文本答案')
    return { answer, provider: selection.provider, model: selection.model, source: selection.source }
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error(`consult_cloud：咨询云端模型超时或已取消（${timeoutMs}ms）`)
    }
    throw err
  } finally {
    clearTimeout(timer)
    if (exec?.signal !== undefined) exec.signal.removeEventListener?.('abort', onAbort)
  }
}

export function apply(ctx, config = {}) {
  const options = config !== null && typeof config === 'object' ? config : {}
  ctx.tools.register(defineTool({
    name: 'consult_cloud',
    host: 'independent',
    description:
      '向云端宿主模型咨询。本地 9B 模型遇到超出自身能力、任务复杂、信息不足/不确定、连续失败或需要更高层判断时，'
      + '应自动调用本工具获取建议后再继续，不要反复试错或编造结果。'
      + '默认直接询问当前宿主会话的云端模型；只有单独配置了咨询模型时才使用该模型。'
      + '简单明确的任务不要调用，以免浪费 token。',
    parameters: {
      question: {
        type: 'string',
        required: true,
        description: '要请云端宿主模型解答的具体问题或决策点',
      },
      context: {
        type: 'string',
        description: '可选：相关背景、已尝试的方案、关键文件/报错摘要',
      },
    },
    output: { schema: OUTPUT_SCHEMA, render: (_args, value) => [{ type: 'text', text: value.answer }] },
    async execute(args, exec) {
      return runConsult(ctx, args, exec, options)
    },
  }))
}
