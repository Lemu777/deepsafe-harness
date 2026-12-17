/**
 * Windows VM 控制面原语导出（当前为纯函数/单测可验证层；QEMU/HVF 实机集成待目标 Mac 完成）。
 */
export {
  ACTION_ROUTES,
  DEFAULT_CAPTURE_TTL_MS,
  classifyEffect,
  createObservationStore,
  formatUiTree,
  nextEscalation,
} from './observation.js'
export {
  APPROVAL_POLICIES,
  DEFAULT_RISKY_ACTIONS,
  actionRisk,
  assertActionAllowed,
  createActionGuard,
  evaluateAction,
} from './action-guard.js'
export { createEventLog, sanitizeEvent } from './events.js'
