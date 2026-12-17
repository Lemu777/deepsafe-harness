/**
 * 动作审批与中断/人工接管闸（借鉴 Magentic-UI 的 action guard / approval，独立实现）。
 *
 * 审批策略固定在配置/policy 层，模型不能通过工具参数放宽；
 * 高风险动作（restore / snapshot / network 以及显式 risky/admin 动作）默认需要人工审批。
 */

export const APPROVAL_POLICIES = ['off', 'risky', 'all']
export const DEFAULT_RISKY_ACTIONS = ['restore', 'snapshot', 'network']
const APPROVAL_HINT = '需要人工审批：经 dsh 审批/人工确认后以 approved=true 重试；模型不能自行放宽审批策略'

function normalizePolicy(policy = {}) {
  if (policy === null || typeof policy !== 'object') {
    throw new Error('DeepSafe 动作闸：policy 必须是对象')
  }
  const requireApproval = policy.requireApproval ?? 'risky'
  if (!APPROVAL_POLICIES.includes(requireApproval)) {
    throw new Error(`DeepSafe 动作闸：未知的审批策略：${String(requireApproval)}（可选 off / risky / all）`)
  }
  const riskyActions = policy.riskyActions ?? DEFAULT_RISKY_ACTIONS
  if (!Array.isArray(riskyActions) || riskyActions.some((item) => typeof item !== 'string')) {
    throw new Error('DeepSafe 动作闸：riskyActions 必须是字符串数组')
  }
  return { requireApproval, riskyActions, approved: policy.approved === true }
}

function assertActionShape(action) {
  if (action === null || typeof action !== 'object' || typeof action.type !== 'string' || action.type.length === 0) {
    throw new Error('DeepSafe 动作闸：action.type 必须是非空字符串')
  }
}

export function actionRisk(action, policy = {}) {
  assertActionShape(action)
  const { riskyActions } = normalizePolicy(policy)
  const high = riskyActions.includes(action.type)
    || action.risky === true
    || action.admin === true
  return high ? 'high' : 'low'
}

export function evaluateAction(action, policy = {}) {
  assertActionShape(action)
  const normalized = normalizePolicy(policy)
  const risk = actionRisk(action, policy)
  const approved = action.approved === true || normalized.approved
  if (normalized.requireApproval === 'off') {
    return { ok: true, risk, actionType: action.type, approval: 'not_required' }
  }
  const needsApproval = normalized.requireApproval === 'all'
    || (normalized.requireApproval === 'risky' && risk === 'high')
  if (!needsApproval) {
    return { ok: true, risk, actionType: action.type, approval: 'not_required' }
  }
  if (!approved) {
    return {
      ok: false,
      code: 'approval_required',
      risk,
      actionType: action.type,
      hint: APPROVAL_HINT,
    }
  }
  return { ok: true, risk, actionType: action.type, approval: 'approved' }
}

export function assertActionAllowed(action, policy = {}) {
  const result = evaluateAction(action, policy)
  if (result.ok) return result
  const err = new Error(`DeepSafe ${result.code}：动作 ${result.actionType} 需要人工审批`)
  err.code = result.code
  err.risk = result.risk
  err.actionType = result.actionType
  err.hint = result.hint
  throw err
}

/** 带中断/人工接管状态的动作闸；接管期间暂停自动输入（manual=true 的人工动作除外）。 */
export function createActionGuard(policy = {}) {
  normalizePolicy(policy)
  const state = { interrupted: false, takeover: false }

  function check(action) {
    assertActionShape(action)
    const risk = actionRisk(action, policy)
    if (state.interrupted) {
      return {
        ok: false,
        code: 'interrupted',
        risk,
        actionType: action.type,
        hint: '任务已中断；需人工恢复后再继续',
      }
    }
    if (state.takeover && action.manual !== true) {
      return {
        ok: false,
        code: 'manual_takeover_active',
        risk,
        actionType: action.type,
        hint: '人工接管中，自动输入已暂停；接管结束并重新观测后再继续',
      }
    }
    return evaluateAction(action, policy)
  }

  return {
    check,
    assert(action) {
      const result = check(action)
      if (result.ok) return result
      const err = new Error(`DeepSafe ${result.code}：动作 ${result.actionType} 被拒绝`)
      Object.assign(err, result)
      throw err
    },
    interrupt() {
      state.interrupted = true
    },
    resume() {
      state.interrupted = false
    },
    beginTakeover() {
      state.takeover = true
    },
    endTakeover() {
      state.takeover = false
    },
    get state() {
      return { ...state }
    },
  }
}
