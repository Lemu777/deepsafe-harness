import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEventLog, sanitizeEvent } from '../lib/vm/index.js'

function tempRoot() {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-vm-events-')))
}

test('事件日志：路径护栏拒绝越界 runId / file / artifactDir', () => {
  const root = tempRoot()
  assert.throws(() => createEventLog({ root, runId: '../escape' }), /runId/)
  assert.throws(() => createEventLog({ root, runId: '..' }), /runId/)
  assert.throws(() => createEventLog({ root, file: 'a/b.jsonl' }), /file/)
  assert.throws(() => createEventLog({ root, artifactDir: '../outside' }), /DeepSafe/)
  assert.throws(() => createEventLog({ root, artifactDir: '/tmp' }), /DeepSafe/)
  assert.throws(() => createEventLog({}), /root/)
})

test('事件日志：追加 JSONL、seq 递增、可读回', async () => {
  const root = tempRoot()
  let tick = 0
  const log = createEventLog({
    root,
    artifactDir: '.deepsafe/vm',
    runId: 'run-1',
    now: () => `2026-01-01T00:00:0${tick++}Z`,
  })
  assert.equal(log.relPath, '.deepsafe/vm/runs/run-1/events.jsonl')
  const [a, b] = await Promise.all([
    log.append({ type: 'action', action: { tool: 'click', x: 1, y: 2 } }),
    log.append({ type: 'observation', captureId: 'cap-1', elements: 3 }),
  ])
  assert.equal(a.seq, 1)
  assert.equal(b.seq, 2)
  assert.equal(fs.existsSync(log.filePath), true)
  const records = await log.read()
  assert.equal(records.length, 2)
  assert.deepEqual(records.map((record) => record.seq), [1, 2])
  assert.equal(records[0].action.tool, 'click')
  assert.equal(records[0].ts, '2026-01-01T00:00:00Z')
  const raw = fs.readFileSync(log.filePath, 'utf8').trim().split('\n')
  assert.equal(raw.length, 2)
})

test('事件日志：敏感字段与凭据字符串脱敏，Buffer 不落字节', async () => {
  const root = tempRoot()
  const log = createEventLog({ root, runId: 'redact' })
  const record = await log.append({
    type: 'action',
    authorization: 'Bearer secret-token-value',
    nested: {
      password: 'p@ss',
      api_key: 'abc',
      note: 'use ghp_abcdefghijklmnopqrstuvwxyz123456 to login',
    },
    header: 'Bearer abc.def.ghi',
    pem: '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----',
    screenshot: Buffer.from([1, 2, 3, 4]),
    tokenCount: 3,
  })
  assert.equal(record.authorization, '[REDACTED]')
  assert.equal(record.nested.password, '[REDACTED]')
  assert.equal(record.nested.api_key, '[REDACTED]')
  assert.doesNotMatch(record.nested.note, /ghp_/)
  assert.equal(record.header, 'Bearer [REDACTED]')
  assert.equal(record.pem, '[REDACTED_PRIVATE_KEY]')
  assert.equal(record.screenshot, '[binary 4 bytes]')
  assert.equal(record.tokenCount, '[REDACTED]')
  const read = await log.read()
  assert.equal(read.length, 1)
  assert.equal(JSON.stringify(read[0]).includes('secret-token-value'), false)
  assert.equal(sanitizeEvent({ list: [{ secret: 'x' }] }).list[0].secret, '[REDACTED]')
})
