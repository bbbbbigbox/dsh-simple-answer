import assert from 'node:assert/strict'
import test from 'node:test'
import * as plugin from '../index.js'
import { runtime, fixture, registerWork, checkpointArgs, summary } from './helpers.js'

test('checkpoint returns a grounded three-line summary and stable duplicate identity', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  const f = fixture(ctx)
  await f.call('work')
  const first = await f.call('substep_checkpoint', checkpointArgs)
  assert.equal(first.isError, false)
  assert.equal(first.value.summary, summary)
  assert.equal(first.value.duplicate, false)
  const again = await f.call('substep_checkpoint', checkpointArgs)
  assert.equal(again.isError, false)
  assert.equal(again.value.checkpoint_id, first.value.checkpoint_id)
  assert.equal(again.value.duplicate, true)
})

test('public summaries preserve literal formulas and force separate rendered lines', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  const f = fixture(ctx)
  await f.call('work')
  const result = await f.call('substep_checkpoint', { ...checkpointArgs,
    previous_result: '已确认 [8, 3]。', next_method: '计算 8*3。',
  })
  assert.equal(result.isError, false)
  assert.equal(result.value.summary, [
    '上一小步：已确认 \\[8, 3\\]。', '下一小步：计算 8\\*3。', '目的：核验结果是否为 43。',
  ].join('\\' + '\n'))
})

test('unrecorded evidence and empty or multiline fields cannot create a checkpoint', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  const f = fixture(ctx)
  await f.call('work')
  for (const args of [
    { ...checkpointArgs, previous_result: '  ' },
    { ...checkpointArgs, next_method: '一行\n另一行' },
    { ...checkpointArgs, evidence: [] },
    { ...checkpointArgs, evidence: [{ tool_name: 'work', excerpt: 'invented success' }] },
  ]) {
    const result = await f.call('substep_checkpoint', args)
    assert.equal(result.isError, true)
    assert.doesNotMatch(result.content[0].text, /Unknown tool|not found/i)
  }
})

test('pending checkpoint blocks work until a later ordinary assistant summary', async t => {
  const { ctx } = await runtime(t)
  let executed = 0
  registerWork(ctx, async () => { executed++; return 'read: 42' })
  const f = fixture(ctx)
  await f.call('work')
  await f.call('substep_checkpoint', checkpointArgs)
  const denied = await f.call('work')
  assert.equal(denied.isError, true)
  assert.equal(executed, 1)
  assert.match(denied.content[0].text, /上一小步/)
  const allowed = await f.call('work', {}, { text: summary })
  assert.equal(allowed.isError, false)
  assert.equal(executed, 2)
})

test('a checkpoint batched with work blocks both calls regardless of their order', async t => {
  const { ctx } = await runtime(t)
  let executed = 0
  registerWork(ctx, async () => { executed++; return 'read: 42' })
  const f = fixture(ctx)
  await f.call('work')
  const sibling = { type: 'tool-call', id: 'sibling', name: 'work', arguments: '{}' }
  assert.equal((await f.call('substep_checkpoint', checkpointArgs, { siblings: [sibling] })).isError, true)
  assert.equal((await f.execute('sibling', 'work', {})).isError, true)
  assert.equal(executed, 1)

  const g = fixture(ctx, 'work-first')
  await g.call('work')
  const checkpoint = { type: 'tool-call', id: 'later-checkpoint', name: 'substep_checkpoint', arguments: JSON.stringify(checkpointArgs) }
  assert.equal((await g.call('work', {}, { siblings: [checkpoint] })).isError, true)
  assert.equal((await g.execute('later-checkpoint', 'substep_checkpoint', checkpointArgs)).isError, true)
  assert.equal(executed, 2)
})

test('wrong, late or interrupted summaries do not unlock the next stage', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  for (const [id, options] of [
    ['wrong', { text: summary.replace('42', '41') }],
    ['late', { text: summary, lateText: true }],
    ['interrupted', { text: summary, interrupted: true }],
  ]) {
    const f = fixture(ctx, id)
    await f.call('work')
    await f.call('substep_checkpoint', checkpointArgs)
    assert.equal((await f.call('work', {}, options)).isError, true)
  }
})

test('a duplicate after the summary does not open a second gate', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  const f = fixture(ctx)
  await f.call('work')
  await f.call('substep_checkpoint', checkpointArgs)
  f.assistant([{ type: 'text', text: summary }])
  const duplicate = await f.call('substep_checkpoint', checkpointArgs)
  assert.equal(duplicate.value.duplicate, true)
  assert.equal(duplicate.value.summary_required, false)
  assert.doesNotMatch(duplicate.content[0].text, /先原样输出/)
  assert.equal((await f.call('work')).isError, false)
})

test('repeated duplicates are bounded even though their identity stays stable', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  for (const completed of [false, true]) {
    const f = fixture(ctx, `duplicate-${completed}`)
    await f.call('work')
    const first = await f.call('substep_checkpoint', checkpointArgs)
    if (completed) f.assistant([{ type: 'text', text: summary }])
    for (let i = 0; i < 3; i++) {
      const duplicate = await f.call('substep_checkpoint', checkpointArgs)
      assert.equal(duplicate.value.checkpoint_id, first.value.checkpoint_id)
    }
    assert.equal(f.canceled.length, 1)
  }
})

test('rewriting error display cannot erase the checkpoint retry budget', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  ctx.on('tools/post-execute', async (_, result, next) => result.isError
    ? { kind: 'accept', content: [{ type: 'text', text: '错误显示经过包装。' }] }
    : next())
  const f = fixture(ctx)
  await f.call('work')
  await f.call('substep_checkpoint', checkpointArgs)
  for (let i = 0; i < 3; i++) assert.equal((await f.call('work')).isError, true)
  assert.equal(f.canceled.length, 1)
})

test('recorded nested checkpoint denials also consume the retry budget', async t => {
  const { ctx } = await runtime(t)
  let f
  registerWork(ctx, async (_, exec) => {
    for (let i = 0; i < 3; i++) {
      const callId = `inner-${i}`
      const result = await ctx.tools.execute({ callId, rootCallId: exec.callId, parent: exec.token,
        name: 'substep_checkpoint', arguments: checkpointArgs, agent: exec.agent, signal: exec.signal })
      assert.equal(result.isError, true)
      f.session.append('tool/ptc-dispatch', {
        rootCallId: exec.callId, parentCallId: exec.callId, subCallId: callId,
        name: 'substep_checkpoint', arguments: checkpointArgs,
        isError: result.isError, content: result.content,
      })
    }
    return 'read: 42'
  })
  f = fixture(ctx)
  await f.call('work')
  assert.equal(f.canceled.length, 1)
})

test('a user change or new turn clears old gates and old evidence', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  for (const kind of ['steering', 'turn']) {
    const f = fixture(ctx, kind)
    await f.call('work')
    await f.call('substep_checkpoint', checkpointArgs)
    if (kind === 'steering') f.user('改做另一个任务')
    else f.nextTurn()
    assert.equal((await f.call('substep_checkpoint', checkpointArgs)).isError, true)
    assert.equal((await f.call('work')).isError, false)
  }
})

test('plugin reload reconstructs a pending checkpoint without leaking into another session', async t => {
  const { ctx, fiber } = await runtime(t)
  registerWork(ctx)
  const f = fixture(ctx)
  await f.call('work')
  const checkpoint = await f.call('substep_checkpoint', checkpointArgs)
  await fiber.dispose()
  await ctx.plugin(plugin)
  assert.equal((await f.call('work')).isError, true)
  const g = fixture(ctx, 'independent')
  assert.equal((await g.call('work')).isError, false)
  assert.equal((await f.call('substep_checkpoint', checkpointArgs)).value.checkpoint_id, checkpoint.value.checkpoint_id)
  assert.equal((await f.call('work', {}, { text: summary })).isError, false)
})

test('repeated invalid checkpoint attempts cancel rather than loop forever', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  const f = fixture(ctx)
  await f.call('work')
  for (let i = 0; i < 3; i++) await f.call('substep_checkpoint', { ...checkpointArgs, evidence: [] })
  assert.equal(f.canceled.length, 1)
  assert.equal(f.canceled[0].kind, 'hook')
})

test('failed tool output can ground an explicitly incomplete result', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx, async () => { throw new Error('read failed: fixture') })
  const f = fixture(ctx)
  await f.call('work')
  const result = await f.call('substep_checkpoint', { ...checkpointArgs,
    previous_result: '读取失败，尚未取得数值。', evidence: [{ tool_name: 'work', excerpt: 'read failed: fixture' }],
  })
  assert.equal(result.isError, false)
  assert.match(result.value.summary, /读取失败/)
})

test('a later allow policy cannot override the checkpoint gate', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  ctx.on('tools/pre-execute', async () => ({ kind: 'allow' }))
  const f = fixture(ctx)
  await f.call('work')
  await f.call('substep_checkpoint', checkpointArgs)
  assert.equal((await f.call('work')).isError, true)
})
