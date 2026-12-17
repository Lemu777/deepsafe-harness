/**
 * 观测存储与动作效果协议（借鉴 Cua Driver 的 capture/elementToken 机制与
 * Windows-Use 的紧凑控件摘要，独立实现，不复制上游代码）。
 *
 * 约束：
 * - 每次观测生成 captureId 与绑定到该 capture 的 elementToken；
 * - 默认 60 秒过期；一次动作消费整个 capture，重用/过期/旧 token 均结构化拒绝；
 * - 人工接管、restore、会话空闲清理后调用 invalidate()/endSession() 使旧 token 全部失效。
 */

export const DEFAULT_CAPTURE_TTL_MS = 60000
export const ACTION_ROUTES = ['element', 'pixel', 'page', 'foreground']

function isPositiveInt(value) {
  return Number.isInteger(value) && value > 0
}

function refusal(code, hint = 'observe again') {
  return { ok: false, code, hint }
}

export function createObservationStore({
  now = Date.now,
  ttlMs = DEFAULT_CAPTURE_TTL_MS,
  maxCaptures = 8,
} = {}) {
  if (!isPositiveInt(ttlMs)) throw new Error('DeepSafe 观测：ttlMs 必须是正整数')
  if (!isPositiveInt(maxCaptures)) throw new Error('DeepSafe 观测：maxCaptures 必须是正整数')

  let seq = 0
  let ended = false
  const captures = new Map()

  const isExpired = (capture) => now() >= capture.expiresAt

  function prune() {
    let removed = 0
    for (const [id, capture] of captures) {
      if (isExpired(capture)) {
        captures.delete(id)
        removed += 1
      }
    }
    return removed
  }

  function observe(input = {}) {
    const {
      kind = 'ui_tree',
      width,
      height,
      elements = [],
      screenshotPath = null,
      includeScreenshot,
    } = input ?? {}
    if (kind !== 'ui_tree' && kind !== 'screenshot') {
      throw new Error(`DeepSafe 观测：未知 kind：${String(kind)}`)
    }
    if (!isPositiveInt(width) || !isPositiveInt(height)) {
      throw new Error('DeepSafe 观测：width/height 必须是正整数像素')
    }
    if (!Array.isArray(elements)) throw new Error('DeepSafe 观测：elements 必须是数组')

    ended = false
    prune()
    seq += 1
    const captureId = `cap-${seq}`
    const createdAt = now()
    const expiresAt = createdAt + ttlMs
    const bound = elements.map((element, index) => ({
      ...element,
      elementToken: `el-${seq}-${index + 1}`,
    }))
    const hasScreenshot = kind === 'screenshot'
      || screenshotPath !== null
      || includeScreenshot === true
    const capture = {
      captureId,
      kind,
      width,
      height,
      createdAt,
      expiresAt,
      elements: bound,
      screenshotPath,
      hasScreenshot,
      used: false,
    }
    captures.set(captureId, capture)
    while (captures.size > maxCaptures) {
      const oldest = captures.keys().next().value
      captures.delete(oldest)
    }
    return {
      captureId,
      kind,
      width,
      height,
      createdAt,
      expiresAt,
      elements: bound,
      screenshotPath,
      hasScreenshot,
    }
  }

  function resolveElement(target = {}) {
    if (ended) return refusal('session_ended')
    const token = target?.elementToken
    if (typeof token !== 'string' || token.length === 0) return refusal('stale_element_token')
    for (const capture of captures.values()) {
      const element = capture.elements.find((item) => item.elementToken === token)
      if (element === undefined) continue
      if (isExpired(capture)) return refusal('capture_expired')
      if (capture.used) return refusal('capture_not_found')
      capture.used = true
      return {
        ok: true,
        captureId: capture.captureId,
        element: { ...element },
        width: capture.width,
        height: capture.height,
      }
    }
    return refusal('stale_element_token')
  }

  function resolvePixel(target = {}) {
    if (ended) return refusal('session_ended')
    const { captureId, x, y } = target ?? {}
    if (typeof captureId !== 'string' || captureId.length === 0) return refusal('capture_not_found')
    const capture = captures.get(captureId)
    if (capture === undefined) return refusal('capture_not_found')
    if (isExpired(capture)) return refusal('capture_expired')
    if (capture.used) return refusal('capture_not_found')
    if (!capture.hasScreenshot) return refusal('screenshot_not_available', 'observe again with include_screenshot=true')
    if (!Number.isInteger(x) || !Number.isInteger(y)) {
      return refusal('coordinates_out_of_bounds', 'pass integer x,y inside the capture')
    }
    if (x < 0 || x >= capture.width || y < 0 || y >= capture.height) {
      return refusal('coordinates_out_of_bounds', 'pass x,y inside the capture')
    }
    capture.used = true
    return { ok: true, captureId, x, y, width: capture.width, height: capture.height }
  }

  function invalidate() {
    const count = captures.size
    captures.clear()
    return count
  }

  function endSession() {
    const count = invalidate()
    ended = true
    return count
  }

  return {
    observe,
    resolveElement,
    resolvePixel,
    invalidate,
    endSession,
    prune,
    get size() {
      return captures.size
    },
  }
}

function elementPatterns(element) {
  const patterns = element.patterns ?? element.supportedPatterns
  return Array.isArray(patterns) ? patterns : []
}

function isActionable(element) {
  if (element.enabled === false) return false
  return elementPatterns(element).length > 0
}

function compactLine(element) {
  const role = element.role ?? element.controlType ?? 'Control'
  const rawName = typeof element.name === 'string' ? element.name.replace(/\s+/g, ' ').trim() : ''
  const name = rawName.length > 40 ? `${rawName.slice(0, 39)}…` : rawName
  const automationId = element.automationId ?? element.id
  const rect = element.boundingRect ?? element.rect
  const patterns = elementPatterns(element)
  const parts = [`[${element.elementToken}]`, String(role)]
  if (name.length > 0) parts.push(`"${name.replace(/"/g, '\\"')}"`)
  if (automationId !== undefined && automationId !== null && String(automationId).length > 0) {
    parts.push(`id=${String(automationId)}`)
  }
  if (rect !== undefined && rect !== null && typeof rect === 'object') {
    parts.push(`@(${rect.x},${rect.y} ${rect.width}x${rect.height})`)
  }
  if (element.enabled === false) parts.push('disabled')
  if (patterns.length > 0) parts.push(`patterns=${patterns.join(',')}`)
  return parts.join(' ')
}

/** 把观测输出为工具文本：compact（默认，省上下文）或 json。 */
export function formatUiTree(observation, options = {}) {
  if (observation === null || typeof observation !== 'object' || !Array.isArray(observation.elements)) {
    throw new Error('DeepSafe 观测：formatUiTree 需要观测对象')
  }
  const { format = 'compact', actionableOnly = false, maxElements = 200 } = options ?? {}
  if (format !== 'compact' && format !== 'json') {
    throw new Error(`DeepSafe 观测：未知 format：${String(format)}`)
  }
  const filtered = actionableOnly
    ? observation.elements.filter(isActionable)
    : observation.elements
  const limit = isPositiveInt(maxElements) ? maxElements : 200
  const selected = filtered.slice(0, limit)
  const truncated = filtered.length > selected.length

  if (format === 'json') {
    return JSON.stringify({
      captureId: observation.captureId,
      width: observation.width,
      height: observation.height,
      total: filtered.length,
      truncated,
      elements: selected,
    }, null, 2)
  }

  const header = [
    `capture=${observation.captureId}`,
    `${observation.width}x${observation.height}`,
    observation.screenshotPath ? `screenshot=${observation.screenshotPath}` : null,
  ].filter(Boolean).join(' ')
  const lines = [header, ...selected.map(compactLine)]
  if (truncated) {
    lines.push(`… 已截断：显示 ${selected.length}/${filtered.length} 个控件（maxElements=${limit}）`)
  }
  return lines.join('\n')
}

/** 动作结果契约：送达不等于生效，只有无障碍回读 verified=true 才是 confirmed。 */
export function classifyEffect({
  delivered = true,
  verified = false,
  partial = false,
  noop = false,
} = {}) {
  if (delivered === false) return 'refused'
  if (verified === true) return 'confirmed'
  if (partial === true) return 'partial'
  if (noop === true) return 'suspected_noop'
  return 'unverifiable'
}

/** 未确认时给出下一档动作建议：element → pixel → page/foreground → foreground。 */
export function nextEscalation({ route = 'element', effect = 'unverifiable', hasPage = false } = {}) {
  if (effect === 'confirmed' || effect === 'refused') return null
  const reason = `动作结果 ${effect}，未获无障碍回读确认；先重新观测，再按建议升级或人工接管`
  if (route === 'element') return { recommended: 'pixel', reason }
  if (route === 'pixel') return { recommended: hasPage ? 'page' : 'foreground', reason }
  if (route === 'page') return { recommended: 'foreground', reason }
  return null
}
