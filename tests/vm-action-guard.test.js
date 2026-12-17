import test from 'node:test'
import assert from 'node:assert/strict'
import {
  actionRisk,
  assertActionAllowed,
  createActionGuard,
  evaluateAction,
} from '../lib/vm/index.js'

test('默认 risky 策略：高风险动作需审批，普通 UI 输入放行', () => {
  assert.equal(actionRisk({ type: 'click' }), 'low')
  assert.equal(actionRisk({ type: 'restore' }), 'high')
  assert.equal(actionRisk({ type: 'exec', admin: true }), 'high')
  assert.equal(actionRisk({ type: 'exec', risky: true }), 'high')
  assert.equal(evaluateAction({ type: 'click' }).ok, true)
  assert.equal(evaluateAction({ type: 'type', text: 'hi' }).ok, true)
  assert.equal(evaluateAction({ type: 'exec', command: 'dir' }).ok, true)
  for (const type of ['restore', 'snapshot', 'network']) {
    const denied = evaluateAction({ type })
    assert.equal(denied.ok, false)
    assert.equal(denied.code, 'approval_required')
    assert.equal(denied.risk, 'high')
    assert.equal(typeof denied.hint, 'string')
  }
  assert.equal(evaluateAction({ type: 'restore', approved: true }).ok, true)
  assert.equal(evaluateAction({ type: 'exec', admin: true, approved: true }).ok, true)
})

test('审批策略：off / all / 自定义 riskyActions / 非法策略', () => {
  assert.equal(evaluateAction({ type: 'restore' }, { requireApproval: 'off' }).ok, true)
  const allDenied = evaluateAction({ type: 'click' }, { requireApproval: 'all' })
  assert.equal(allDenied.ok, false)
  assert.equal(allDenied.code, 'approval_required')
  assert.equal(allDenied.risk, 'low')
  assert.equal(evaluateAction({ type: 'click' }, { requireApproval: 'all', approved: true }).ok, true)
  assert.equal(evaluateAction({ type: 'type' }, { requireApproval: 'risky', riskyActions: ['type'] }).ok, false)
  assert.equal(evaluateAction({ type: 'restore' }, { requireApproval: 'risky', riskyActions: [] }).ok, true)
  assert.throws(() => evaluateAction({ type: 'click' }, { requireApproval: 'maybe' }), /未知的审批策略/)
  assert.throws(() => evaluateAction({}), /action\.type/)

  let caught
  try {
    assertActionAllowed({ type: 'restore' })
  } catch (err) {
    caught = err
  }
  assert.equal(caught.code, 'approval_required')
  assert.equal(caught.risk, 'high')
  assert.equal(caught.actionType, 'restore')
  assert.equal(typeof caught.hint, 'string')
})

test('createActionGuard：中断与人工接管期间拒绝自动动作，人工动作放行', () => {
  const guard = createActionGuard({ requireApproval: 'risky' })
  assert.equal(guard.check({ type: 'click' }).ok, true)
  guard.interrupt()
  assert.equal(guard.check({ type: 'click' }).code, 'interrupted')
  guard.resume()
  guard.beginTakeover()
  assert.equal(guard.check({ type: 'click' }).code, 'manual_takeover_active')
  assert.equal(guard.check({ type: 'click', manual: true }).ok, true)
  guard.endTakeover()
  assert.equal(guard.check({ type: 'click' }).ok, true)
  assert.equal(guard.state.takeover, false)
  assert.equal(guard.check({ type: 'restore' }).code, 'approval_required')
})
