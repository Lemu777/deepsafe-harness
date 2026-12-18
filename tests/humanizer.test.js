import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  HumanizerManager,
  HUMANIZER_QUANTS,
  buildHumanizerPrompt,
  splitHumanizerChunks,
  recommendHumanizerQuant,
  buildHumanizerServerArgs,
} from '../lib/humanizer.js'

test('humanizer prompt matches the upstream fingerprint (cc51d66b4c593fbe)', () => {
  const digest = crypto.createHash('sha256').update(buildHumanizerPrompt('X'), 'utf8').digest('hex')
  assert.equal(digest.slice(0, 16), 'cc51d66b4c593fbe')
})

test('humanizer 量化按内存自动测量: 8/12/16/32/64GB', () => {
  const g = 1024 ** 3
  assert.equal(recommendHumanizerQuant(8 * g), 'iq2_xs')
  assert.equal(recommendHumanizerQuant(12 * g), 'q3')
  assert.equal(recommendHumanizerQuant(16 * g), 'q6')
  assert.equal(recommendHumanizerQuant(32 * g), 'q8')
  assert.equal(recommendHumanizerQuant(64 * g), 'bf16')
  assert.equal(HUMANIZER_QUANTS.q6.bytes, 10029799584)
})

test('humanizer 长文切块保留代码围栏、不超预算', () => {
  const text = '第一段。\n\n```js\nconst a = 1\n```\n\n第二段。'
  const chunks = splitHumanizerChunks(text)
  assert.ok(chunks.some((c) => c.humanize === false && c.text.includes('const a = 1')))
  assert.ok(chunks.some((c) => c.humanize === true && c.text.includes('第一段')))
  for (const c of chunks) assert.ok(c.text.length <= 1800)
})

test('humanizer 未下载不能开启；配置文件不影响端云协作状态', async () => {
  const appDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'deepsafe-humanizer-'))
  const manager = new HumanizerManager({ appDir, totalMemBytes: 16 * 1024 ** 3 })
  assert.equal((await manager.readState()).enabled, false)
  await assert.rejects(() => manager.enable(), /尚未下载/)
  assert.equal((await manager.readState()).enabled, false)
})

test('humanizer llama-server 参数：8192 上下文、单并发、Metal 全量', () => {
  const args = buildHumanizerServerArgs({ modelPath: '/h.gguf', port: 4321, platform: 'darwin', threads: 5 })
  assert.equal(args[args.indexOf('-c') + 1], '8192')
  assert.equal(args[args.indexOf('--parallel') + 1], '1')
  assert.equal(args[args.indexOf('--n-gpu-layers') + 1], 'all')
})
