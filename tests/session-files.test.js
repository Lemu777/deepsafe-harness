import test from 'node:test'
import assert from 'node:assert/strict'
import { collectDeliverablePaths, collectFallbackWritePaths, normalizeFileCandidates, parsePatchNewPaths } from '../lib/session-files.js'

test('session-files：deliverables 与 apply_patch 新建路径', () => {
  const events = [
    { type: 'deliverables/presented', data: { files: [{ path: '/tmp/a.md' }, { path: '/tmp/b.py' }] } },
    { type: 'session', cwd: '/tmp/ws' },
    { type: 'tool/call', data: { name: 'write', arguments: '{"file_path":"notes/x.md"}' } },
    { type: 'tool/call', data: { name: 'apply_patch', arguments: '{"input":"*** Begin Patch\\n*** Add File: new.txt\\n+x\\n*** Move to: moved.txt\\n*** End Patch"}' } },
  ]
  assert.deepEqual(collectDeliverablePaths(events), ['/tmp/a.md', '/tmp/b.py'])
  assert.deepEqual(parsePatchNewPaths('*** Add File: a.txt\n*** Move to: b.txt'), ['a.txt', 'b.txt'])
  const fallback = collectFallbackWritePaths(events, '/tmp/ws')
  assert.ok(fallback.includes('/tmp/ws/notes/x.md'))
  assert.ok(fallback.includes('/tmp/ws/new.txt'))
  assert.ok(fallback.includes('/tmp/ws/moved.txt'))
})

test('session-files：去重并跳过目录', async () => {
  const out = await normalizeFileCandidates(['/tmp/a', '/tmp/a', '/tmp/dir'], async (p) => ({ isFile: () => p !== '/tmp/dir' }))
  assert.deepEqual(out, ['/tmp/a'])
})
