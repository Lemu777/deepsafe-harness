import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  applyOrganize,
  classifyName,
  dshHome,
  formatPlan,
  planOrganize,
  undoStorePath,
  undoOrganize,
} from '../lib/organize.js'

function setupProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-org-'))
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-home-'))
  fs.writeFileSync(path.join(root, 'a.png'), 'a')
  fs.writeFileSync(path.join(root, 'b.pdf'), 'b')
  fs.writeFileSync(path.join(root, 'c.xyz'), 'c')
  fs.writeFileSync(path.join(root, 'd.PNG'), 'd')
  fs.writeFileSync(path.join(root, '.hidden'), 'h')
  fs.mkdirSync(path.join(root, 'sub'))
  fs.writeFileSync(path.join(root, 'sub', 'inner.txt'), 'i')
  return { root, home }
}

test('classifyName 分类与兜底', () => {
  assert.equal(classifyName('x.JPG'), 'Images')
  assert.equal(classifyName('x.pdf'), 'Documents')
  assert.equal(classifyName('x.ts'), 'Code')
  assert.equal(classifyName('x.py'), 'Code')
  assert.equal(classifyName('x.mp4'), 'Video')
  assert.equal(classifyName('x.tar.gz'), 'Archives')
  assert.equal(classifyName('noext'), 'Other')
  assert.equal(classifyName('weird.zzz'), 'Other')
})

test('dshHome / undoStorePath 遵循 DSH_HOME', () => {
  assert.equal(dshHome({ DSH_HOME: '/tmp/dsh-home' }), path.resolve('/tmp/dsh-home'))
  assert.equal(undoStorePath('/tmp/dsh-home'), path.join('/tmp/dsh-home', 'deepsafe', 'organize-undo.json'))
})

test('plan 只预览不移动，跳过隐藏文件与目录', async () => {
  const { root } = setupProject()
  const plan = await planOrganize(root)
  assert.equal(plan.items.length, 4)
  assert.equal(plan.skipped, 0)
  const byFrom = new Map(plan.items.map((i) => [i.from, i]))
  assert.equal(byFrom.get('a.png').to, 'Images/a.png')
  assert.equal(byFrom.get('d.PNG').to, 'Images/d.PNG')
  assert.equal(byFrom.get('b.pdf').to, 'Documents/b.pdf')
  assert.equal(byFrom.get('c.xyz').to, 'Other/c.xyz')
  // 文件均未被移动
  assert.equal(fs.existsSync(path.join(root, 'a.png')), true)
  assert.equal(fs.existsSync(path.join(root, 'Images')), false)
  assert.match(formatPlan(plan), /共 4 个文件待整理/)
})

test('apply 移动并记录撤销栈；undo 还原', async () => {
  const { root, home } = setupProject()
  const applied = await applyOrganize(root, '', { home })
  assert.equal(applied.moved, 4)
  assert.equal(fs.existsSync(path.join(root, 'Images', 'a.png')), true)
  assert.equal(fs.existsSync(path.join(root, 'Images', 'd.PNG')), true)
  assert.equal(fs.existsSync(path.join(root, 'Documents', 'b.pdf')), true)
  assert.equal(fs.existsSync(path.join(root, 'Other', 'c.xyz')), true)
  assert.equal(fs.existsSync(path.join(root, '.hidden')), true)
  assert.equal(fs.existsSync(path.join(root, 'sub', 'inner.txt')), true)
  assert.equal(fs.existsSync(undoStorePath(home)), true)

  const undone = await undoOrganize(root, { home })
  assert.equal(undone.restored, 4)
  assert.equal(undone.skipped, 0)
  for (const name of ['a.png', 'b.pdf', 'c.xyz', 'd.PNG']) {
    assert.equal(fs.existsSync(path.join(root, name)), true, `${name} 应已还原`)
  }
  assert.equal(fs.existsSync(path.join(root, '.hidden')), true)

  const again = await undoOrganize(root, { home })
  assert.deepEqual(again, { restored: 0, skipped: 0, moves: [] })
})

test('apply 处理重名冲突：name (1).ext', async () => {
  const { root, home } = setupProject()
  await applyOrganize(root, '', { home })
  fs.writeFileSync(path.join(root, 'a.png'), 'new-a')
  const second = await applyOrganize(root, '', { home })
  assert.equal(second.moved, 1)
  assert.equal(fs.existsSync(path.join(root, 'Images', 'a (1).png')), true)
  const undone = await undoOrganize(root, { home })
  assert.equal(undone.restored, 1)
  assert.equal(fs.existsSync(path.join(root, 'a.png')), true)
})

test('undo 跳过已被删除的文件并继续还原其它文件', async () => {
  const { root, home } = setupProject()
  await applyOrganize(root, '', { home })
  fs.rmSync(path.join(root, 'Documents', 'b.pdf'))
  const undone = await undoOrganize(root, { home })
  assert.equal(undone.restored, 3)
  assert.equal(undone.skipped, 1)
})

test('dir 子目录：只整理该目录第一层，路径相对项目根', async () => {
  const { root, home } = setupProject()
  const plan = await planOrganize(root, 'sub')
  assert.deepEqual(plan.items, [{ from: 'sub/inner.txt', to: 'sub/Documents/inner.txt', category: 'Documents' }])
  const applied = await applyOrganize(root, 'sub', { home })
  assert.equal(applied.moved, 1)
  assert.equal(fs.existsSync(path.join(root, 'sub', 'Documents', 'inner.txt')), true)
  // 根目录文件不受影响
  assert.equal(fs.existsSync(path.join(root, 'a.png')), true)
})

test('越界 dir 被拒绝', async () => {
  const { root } = setupProject()
  await assert.rejects(() => planOrganize(root, '../x'))
  await assert.rejects(() => applyOrganize(root, '/etc'))
})

test('conflict=skip 保留已存在目标并跳过冲突文件，可撤销已移动项', async () => {
  const { root, home } = setupProject()
  fs.mkdirSync(path.join(root, 'Images'))
  fs.writeFileSync(path.join(root, 'Images', 'a.png'), 'existing')
  const applied = await applyOrganize(root, '', { home, conflict: 'skip' })
  assert.equal(applied.moved, 3)
  assert.equal(applied.skipped, 1)
  assert.deepEqual(applied.skippedItems.map((i) => i.from), ['a.png'])
  assert.equal(fs.readFileSync(path.join(root, 'Images', 'a.png'), 'utf8'), 'existing')
  assert.equal(fs.existsSync(path.join(root, 'a.png')), true)
  assert.equal(fs.existsSync(path.join(root, 'Images', 'd.PNG')), true)
  assert.equal(fs.existsSync(path.join(root, 'Images', 'a (1).png')), false)
  assert.equal(fs.existsSync(path.join(root, 'Documents', 'b.pdf')), true)
  assert.equal(fs.existsSync(path.join(root, 'Other', 'c.xyz')), true)
  const undone = await undoOrganize(root, { home })
  assert.equal(undone.restored, 3)
  assert.equal(fs.existsSync(path.join(root, 'a.png')), true)
  assert.equal(fs.existsSync(path.join(root, 'Images', 'a.png')), true)
})

test('conflict=fail 预检发现冲突即报错且不移动任何文件、不写撤销栈', async () => {
  const { root, home } = setupProject()
  fs.mkdirSync(path.join(root, 'Documents'))
  fs.writeFileSync(path.join(root, 'Documents', 'b.pdf'), 'existing')
  await assert.rejects(
    () => applyOrganize(root, '', { home, conflict: 'fail' }),
    /整理冲突：目标已存在 1 个文件（Documents\/b\.pdf）；未移动任何文件/,
  )
  for (const name of ['a.png', 'b.pdf', 'c.xyz', 'd.PNG']) {
    assert.equal(fs.existsSync(path.join(root, name)), true, `${name} 不应被移动`)
  }
  assert.equal(fs.readFileSync(path.join(root, 'Documents', 'b.pdf'), 'utf8'), 'existing')
  assert.equal(fs.existsSync(path.join(root, 'Images')), false)
  assert.equal(fs.existsSync(undoStorePath(home)), false)
})

test('conflict 非法值被拒绝', async () => {
  const { root, home } = setupProject()
  await assert.rejects(() => applyOrganize(root, '', { home, conflict: 'overwrite' }), /未知的冲突策略/)
})

test('项目根经过符号链接别名时 apply 记录的相对路径仍可 undo', async (t) => {
  const { root, home } = setupProject()
  const alias = `${root}-alias`
  try {
    fs.symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (err) {
    t.skip(`当前环境无法创建目录符号链接：${err.message}`)
    return
  }
  try {
    const applied = await applyOrganize(alias, '', { home })
    assert.equal(applied.moved, 4)
    for (const move of applied.moves) {
      assert.equal(move.to.includes('..'), false, `撤销记录不应包含越界的相对路径：${move.to}`)
    }
    const undone = await undoOrganize(alias, { home })
    assert.equal(undone.restored, 4)
    assert.equal(undone.skipped, 0)
    for (const name of ['a.png', 'b.pdf', 'c.xyz', 'd.PNG']) {
      assert.equal(fs.existsSync(path.join(root, name)), true, `${name} 应已还原`)
    }
  } finally {
    fs.rmSync(alias, { recursive: true, force: true })
  }
})
