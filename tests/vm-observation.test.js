import test from 'node:test'
import assert from 'node:assert/strict'
import {
  classifyEffect,
  createObservationStore,
  formatUiTree,
  nextEscalation,
} from '../lib/vm/index.js'

test('观测：captureId/elementToken 绑定且一次性消费', () => {
  const store = createObservationStore({ now: () => 1000, ttlMs: 60000 })
  const obs = store.observe({
    kind: 'ui_tree',
    width: 800,
    height: 600,
    includeScreenshot: true,
    elements: [
      {
        role: 'Button',
        name: '保存',
        automationId: 'saveBtn',
        boundingRect: { x: 10, y: 20, width: 80, height: 24 },
        enabled: true,
        patterns: ['Invoke'],
      },
      { role: 'Edit', name: '不可用', enabled: false, supportedPatterns: ['Value'] },
    ],
  })
  assert.equal(obs.captureId, 'cap-1')
  assert.deepEqual(obs.elements.map((e) => e.elementToken), ['el-1-1', 'el-1-2'])
  assert.equal(obs.hasScreenshot, true)

  const first = store.resolveElement({ elementToken: 'el-1-1' })
  assert.equal(first.ok, true)
  assert.equal(first.element.name, '保存')
  assert.equal(first.captureId, 'cap-1')

  // 同一 capture 被消费后，其它 token 与像素动作都被拒绝
  assert.equal(store.resolveElement({ elementToken: 'el-1-2' }).code, 'capture_not_found')
  assert.equal(store.resolvePixel({ captureId: 'cap-1', x: 1, y: 1 }).code, 'capture_not_found')
  assert.equal(store.resolveElement({ elementToken: 'el-1-1' }).code, 'capture_not_found')
})

test('观测：过期、旧 token、像素越界与 screenshot 校验', () => {
  let current = 0
  const store = createObservationStore({ now: () => current, ttlMs: 60000 })
  const shot = store.observe({
    kind: 'screenshot',
    width: 100,
    height: 50,
    screenshotPath: '.deepsafe/vm/cap-1.png',
  })
  assert.equal(store.resolvePixel({ captureId: shot.captureId, x: 100, y: 0 }).code, 'coordinates_out_of_bounds')
  assert.equal(store.resolvePixel({ captureId: shot.captureId, x: -1, y: 0 }).code, 'coordinates_out_of_bounds')
  assert.equal(store.resolvePixel({ captureId: shot.captureId, x: 1.5, y: 0 }).code, 'coordinates_out_of_bounds')
  const ok = store.resolvePixel({ captureId: shot.captureId, x: 99, y: 49 })
  assert.equal(ok.ok, true)
  assert.equal(ok.width, 100)
  assert.equal(store.resolvePixel({ captureId: shot.captureId, x: 1, y: 1 }).code, 'capture_not_found')
  assert.equal(store.resolvePixel({ captureId: 'cap-404', x: 1, y: 1 }).code, 'capture_not_found')

  const second = store.observe({
    kind: 'ui_tree',
    width: 100,
    height: 50,
    elements: [{ role: 'Button', patterns: ['Invoke'] }],
  })
  // ui_tree 未带截图，不能做像素动作
  assert.equal(store.resolvePixel({ captureId: second.captureId, x: 1, y: 1 }).code, 'screenshot_not_available')
  assert.equal(store.resolveElement({ elementToken: 'el-1-1' }).code, 'stale_element_token')
  current = 60000
  assert.equal(store.resolveElement({ elementToken: second.elements[0].elementToken }).code, 'capture_expired')
  assert.equal(store.prune(), 2)
})

test('观测：invalidate / endSession 使旧 token 与 capture 失效', () => {
  const store = createObservationStore({ now: () => 0, ttlMs: 60000 })
  const a = store.observe({ kind: 'screenshot', width: 10, height: 10 })
  const b = store.observe({ kind: 'ui_tree', width: 10, height: 10, elements: [{ role: 'Button' }] })
  assert.equal(store.invalidate(), 2)
  assert.equal(store.resolvePixel({ captureId: a.captureId, x: 0, y: 0 }).code, 'capture_not_found')
  assert.equal(store.resolveElement({ elementToken: b.elements[0].elementToken }).code, 'stale_element_token')

  const c = store.observe({ kind: 'screenshot', width: 10, height: 10 })
  assert.equal(store.endSession(), 1)
  assert.equal(store.resolvePixel({ captureId: c.captureId, x: 0, y: 0 }).code, 'session_ended')
  const d = store.observe({ kind: 'screenshot', width: 10, height: 10 })
  assert.equal(store.resolvePixel({ captureId: d.captureId, x: 0, y: 0 }).ok, true)
})

test('观测：maxCaptures 淘汰最旧 capture，旧 token 失效', () => {
  const store = createObservationStore({ now: () => 0, maxCaptures: 2 })
  const a = store.observe({ kind: 'screenshot', width: 5, height: 5 })
  const b = store.observe({ kind: 'ui_tree', width: 5, height: 5, elements: [{ role: 'Button' }] })
  const c = store.observe({ kind: 'screenshot', width: 5, height: 5 })
  assert.equal(store.size, 2)
  assert.equal(store.resolvePixel({ captureId: a.captureId, x: 0, y: 0 }).code, 'capture_not_found')
  const d = store.observe({ kind: 'screenshot', width: 5, height: 5 })
  assert.equal(store.size, 2)
  assert.equal(store.resolveElement({ elementToken: b.elements[0].elementToken }).code, 'stale_element_token')
  assert.equal(store.resolvePixel({ captureId: c.captureId, x: 0, y: 0 }).ok, true)
  assert.equal(store.resolvePixel({ captureId: d.captureId, x: 0, y: 0 }).ok, true)
})

test('formatUiTree：compact / actionableOnly / maxElements 截断 / json', () => {
  const store = createObservationStore({ now: () => 0 })
  const obs = store.observe({
    kind: 'ui_tree',
    width: 800,
    height: 600,
    elements: [
      {
        role: 'Button',
        name: '保存',
        automationId: 'saveBtn',
        boundingRect: { x: 10, y: 20, width: 80, height: 24 },
        enabled: true,
        patterns: ['Invoke'],
      },
      { role: 'Text', name: '多行\n名称', enabled: false, patterns: [] },
      { role: 'Edit', name: '输入', automationId: 'name', patterns: ['Value'] },
    ],
  })
  const lines = formatUiTree(obs).split('\n')
  assert.equal(lines[0], 'capture=cap-1 800x600')
  assert.equal(lines[1], '[el-1-1] Button "保存" id=saveBtn @(10,20 80x24) patterns=Invoke')
  assert.match(lines[2], /^\[el-1-2\] Text "多行 名称" disabled$/)
  assert.equal(formatUiTree(obs, { actionableOnly: true }).split('\n').slice(1).length, 2)
  const limited = formatUiTree(obs, { maxElements: 1 })
  assert.match(limited, /已截断：显示 1\/3 个控件（maxElements=1）/)
  const json = JSON.parse(formatUiTree(obs, { format: 'json', actionableOnly: true }))
  assert.equal(json.captureId, 'cap-1')
  assert.equal(json.total, 2)
  assert.equal(json.elements.length, 2)
  assert.throws(() => formatUiTree(obs, { format: 'xml' }), /未知 format/)
})

test('effect 契约与 action ladder 升级建议', () => {
  assert.equal(classifyEffect({ delivered: false }), 'refused')
  assert.equal(classifyEffect({ delivered: true, verified: true }), 'confirmed')
  assert.equal(classifyEffect({ delivered: true }), 'unverifiable')
  assert.equal(classifyEffect({ delivered: true, noop: true }), 'suspected_noop')
  assert.equal(classifyEffect({ delivered: true, partial: true }), 'partial')
  assert.equal(classifyEffect({ delivered: true, verified: true, noop: true }), 'confirmed')
  assert.equal(nextEscalation({ route: 'element', effect: 'unverifiable' }).recommended, 'pixel')
  assert.equal(nextEscalation({ route: 'pixel', effect: 'suspected_noop', hasPage: false }).recommended, 'foreground')
  assert.equal(nextEscalation({ route: 'pixel', effect: 'partial', hasPage: true }).recommended, 'page')
  assert.equal(nextEscalation({ route: 'page', effect: 'unverifiable' }).recommended, 'foreground')
  assert.equal(nextEscalation({ route: 'foreground', effect: 'unverifiable' }), null)
  assert.equal(nextEscalation({ route: 'element', effect: 'confirmed' }), null)
  assert.equal(nextEscalation({ route: 'element', effect: 'refused' }), null)
})
