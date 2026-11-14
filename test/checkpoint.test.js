import assert from 'node:assert/strict'
import test from 'node:test'
import { createToolResultMessage } from '@deepseek-ai/dsh-llm'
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

test('renamed labels preserve the checkpoint identity recorded before the upgrade', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  const f = fixture(ctx)
  await f.call('work')
  const checkpoint = await f.call('substep_checkpoint', checkpointArgs)
  assert.equal(checkpoint.value.checkpoint_id, 'substep-8aeaf593a5c509045d2c28c18255d829')
  assert.match(checkpoint.value.summary, /^当前进度：/)
  assert.match(checkpoint.value.summary, /\n下一步：/)
})

test('legacy public labels still satisfy a pending checkpoint after upgrading', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  for (const previous of ['上一小步', '上一步']) {
    const f = fixture(ctx, `legacy-${previous}`)
    await f.call('work')
    await f.call('substep_checkpoint', checkpointArgs)
    const legacy = summary.replace('当前进度', previous).replace('下一步', '下一小步')
    assert.equal((await f.call('work', {}, { text: legacy })).isError, false)
  }
})

test('a declared final response returns no public summary and creates no pending gate', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  for (const next_method of ['不再补测，直接汇总安装与用法。', '直接给出最终结论。', '无需额外工具，回复用户。',
    '直接给出函数封装版写法与说明。', '汇总检查结果。']) {
    const f = fixture(ctx, next_method)
    await f.call('work')
    const result = await f.call('substep_checkpoint', { ...checkpointArgs, next_method, next_purpose: '交付可复用的使用说明。' })
    assert.equal(result.isError, false)
    assert.equal(result.value.final_response, true)
    assert.equal(result.value.summary, '')
    assert.equal(result.value.summary_required, false)
    assert.doesNotMatch(result.content[0].text, /当前进度：|上一小步：|下一步：/)
    assert.match(result.content[0].text, /直接.*最终/)
    assert.equal(ctx.sessionProjections.stateOf(f.session, 'dsh-concise-replies:checkpoints').pending, null)
  }
})

test('real follow-up work is not mistaken for delivering the final response', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  for (const next_method of [
    '读取 README 后汇总安装与用法。', '整理结果并运行测试。', '给出结论前，复查配置文件。',
    '汇总依赖并保存到 report.md。', '生成 draw.io 文件。', '整理数据写入数据库。',
    '给出结论前复查配置文件。', '汇总结果保存为报告文件。', '不再补测但读取配置，直接回复用户。',
    '直接给出结论前复查配置文件。', '汇总检查结果后运行测试。',
    '整理结果后编译项目。', '汇总结果后构建项目。',
  ]) {
    const f = fixture(ctx, next_method)
    await f.call('work')
    const result = await f.call('substep_checkpoint', { ...checkpointArgs, next_method, next_purpose: '交付可复用的使用说明。' })
    assert.equal(result.isError, false)
    assert.equal(result.value.summary_required, true)
    assert.notEqual(result.value.final_response, true)
    assert.equal((await f.call('work')).isError, true)
  }
})

test('final-response registration clears an unused pending gate and stays bounded on repeats', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  const f = fixture(ctx)
  await f.call('work')
  await f.call('substep_checkpoint', checkpointArgs)
  const args = { ...checkpointArgs, next_method: '直接给出最终结果。', next_purpose: '回答用户。' }
  assert.equal((await f.call('substep_checkpoint', args)).value.final_response, true)
  assert.equal(ctx.sessionProjections.stateOf(f.session, 'dsh-concise-replies:checkpoints').pending, null)
  for (let i = 0; i < 3; i++) await f.call('substep_checkpoint', args)
  assert.equal(f.canceled.length, 1)
})

test('retrying a legacy final-response checkpoint clears its old pending gate after reload', async t => {
  const { ctx, fiber } = await runtime(t)
  registerWork(ctx)
  const f = fixture(ctx)
  await f.call('work')
  const args = { ...checkpointArgs, next_method: '直接给出最终结果。', next_purpose: '回答用户。' }
  const legacySummary = ['上一小步：已读取数值 42。', '下一小步：直接给出最终结果。', '目的：回答用户。'].join('\\\n')
  f.assistant([{ type: 'tool-call', id: 'legacy-final', name: 'substep_checkpoint', arguments: JSON.stringify(args) }])
  f.session.append('tool/call', { turn: 1, step: 2, callId: 'legacy-final', name: 'substep_checkpoint', arguments: JSON.stringify(args) })
  f.session.append('tool/result', {
    turn: 1, step: 2, message: createToolResultMessage({ callId: 'legacy-final', isError: false, content: [{ type: 'text', text: legacySummary }] }),
    meta: { kind: 'dsh-concise-replies/checkpoint/v1', checkpoint_id: 'substep-2ffe8eb30dc530f73c27e7c8faa87065', summary: legacySummary, evidence_seqs: [4] },
  }, { surfaceOp: 'append' })
  await fiber.dispose()
  await ctx.plugin(plugin)
  assert.match(ctx.sessionProjections.stateOf(f.session, 'dsh-concise-replies:checkpoints').pending.summary, /^上一小步/)
  const repeated = await f.call('substep_checkpoint', args)
  assert.equal(repeated.value.duplicate, true)
  assert.equal(repeated.value.final_response, true)
  assert.equal(ctx.sessionProjections.stateOf(f.session, 'dsh-concise-replies:checkpoints').pending, null)
  for (let i = 0; i < 2; i++) await f.call('substep_checkpoint', args)
  assert.equal(f.canceled.length, 1)
})

test('equivalent short and expanded incomplete wording do not force a repeated summary', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  const f = fixture(ctx)
  await f.call('work')
  await f.call('substep_checkpoint', { ...checkpointArgs, previous_result: '目录已列出但用法未读。' })
  const displayed = summary.replace('已读取数值 42。', '目录已列出，但用法尚未读取。')
  assert.equal((await f.call('work', {}, { text: displayed })).isError, false)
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
    '当前进度：已确认 \\[8, 3\\]。', '下一步：计算 8\\*3。', '目的：核验结果是否为 43。',
  ].join('\\' + '\n'))
})

test('identifier underscores stay visible but emphasis cannot hide literal checkpoint characters', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  for (const identifier of ['STEP_ONE', 'step_1_结果', '变量_值']) {
    const f = fixture(ctx, identifier)
    await f.call('work')
    await f.call('substep_checkpoint', { ...checkpointArgs, next_method: `检查 ${identifier}。` })
    const displayed = `当前进度：已读取数值 42。\n下一步：检查 ${identifier}。\n目的：核验结果是否为 43。`
    assert.equal((await f.call('work', {}, { text: displayed })).isError, false)
  }
  for (const formula of ['_结果_', '*结果*', '`结果`']) {
    const f = fixture(ctx, formula)
    await f.call('work')
    await f.call('substep_checkpoint', { ...checkpointArgs, next_method: `检查 ${formula}。` })
    const displayed = `当前进度：已读取数值 42。\n下一步：检查 ${formula}。\n目的：核验结果是否为 43。`
    assert.equal((await f.call('work', {}, { text: displayed })).isError, true)
  }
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
  assert.match(denied.content[0].text, /当前进度/)
  const allowed = await f.call('work', {}, { text: summary })
  assert.equal(allowed.isError, false)
  assert.equal(executed, 2)
})

test('ordinary LF and CRLF line breaks satisfy an already displayed summary', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  for (const newline of ['\n', '\r\n']) {
    const f = fixture(ctx, `plain-newline-${JSON.stringify(newline)}`)
    await f.call('work')
    await f.call('substep_checkpoint', checkpointArgs)
    const displayed = summary.replaceAll('\\\n', newline)
    f.assistant([{ type: 'text', text: displayed }])
    const duplicate = await f.call('substep_checkpoint', checkpointArgs)
    assert.equal(duplicate.value.summary_required, false)
    assert.equal((await f.call('work')).isError, false)
  }
})

test('oversized fields are rejected before publishing instead of truncated', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  for (const [field, limit] of [['previous_result', 40], ['next_method', 32], ['next_purpose', 24]]) {
    for (const character of ['字', '😀']) {
      const f = fixture(ctx, `length-${field}-${character}`)
      await f.call('work')
      const result = await f.call('substep_checkpoint', { ...checkpointArgs, [field]: character.repeat(limit + 1) })
      assert.equal(result.isError, true)
      assert.match(result.content[0].text, new RegExp(`${field}.*${limit}`))
      assert.match(result.content[0].text, /压缩/)
      assert.equal((await f.call('work')).isError, false, 'invalid arguments must not open a pending summary gate')
    }
  }
})

test('field length limits count Unicode characters rather than UTF-16 units', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  const f = fixture(ctx)
  await f.call('work')
  const result = await f.call('substep_checkpoint', { ...checkpointArgs,
    previous_result: '😀'.repeat(40), next_method: '字'.repeat(32), next_purpose: '字'.repeat(24),
  })
  assert.equal(result.isError, false)
  assert.equal([...result.value.summary.replaceAll('\\\n', '\n')].length, 110)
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

test('omitting checkpoints cannot leave more than three tool steps silent', async t => {
  const { ctx } = await runtime(t)
  let executed = 0
  registerWork(ctx, async () => { executed++; return 'read: 42' })
  const f = fixture(ctx)
  for (let i = 0; i < 3; i++) assert.equal((await f.call('work')).isError, false)
  assert.equal((await f.call('work')).isError, true)
  assert.equal(executed, 3)
  assert.equal((await f.call('substep_checkpoint', checkpointArgs)).isError, false)
  assert.equal((await f.call('work', {}, { text: summary })).isError, false)
  assert.equal(executed, 4)
})

test('parallel calls count as one silent tool step and one failed correction attempt', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  const f = fixture(ctx)
  const siblings = [1, 2].map(n => ({ type: 'tool-call', id: `parallel-${n}`, name: 'work', arguments: '{}' }))
  assert.equal((await f.call('work', {}, { siblings })).isError, false)
  for (const c of siblings) assert.equal((await f.execute(c.id, 'work', {})).isError, false)
  assert.equal((await f.call('work')).isError, false)
  assert.equal((await f.call('work')).isError, false)
  const blocked = [1, 2].map(n => ({ type: 'tool-call', id: `blocked-${n}`, name: 'work', arguments: '{}' }))
  assert.equal((await f.call('work', {}, { siblings: blocked })).isError, true)
  for (const c of blocked) assert.equal((await f.execute(c.id, 'work', {})).isError, true)
  assert.equal(f.canceled.length, 0)
  assert.equal((await f.call('substep_checkpoint', checkpointArgs)).isError, false)
  assert.equal((await f.call('work', {}, { text: summary })).isError, false)
})

test('the third tool batch finishes before the fallback blocks a later step', async t => {
  const { ctx } = await runtime(t)
  let executed = 0
  registerWork(ctx, async () => {
    if (++executed === 4) throw new Error('third-batch sibling failed')
    return 'read: 42'
  })
  const f = fixture(ctx)
  await f.call('work')
  await f.call('work')
  const sibling = { type: 'tool-call', id: 'third-batch-sibling', name: 'work', arguments: '{}' }
  assert.equal((await f.call('work', {}, { siblings: [sibling] })).isError, false)
  const failed = await f.execute(sibling.id, 'work', {})
  assert.equal(failed.isError, true)
  assert.match(failed.content[0].text, /third-batch sibling failed/)
  assert.equal(executed, 4)
  const checkpoint = await f.call('substep_checkpoint', { ...checkpointArgs,
    previous_result: '同批最后一次读取失败，尚未完成。',
    evidence: [{ tool_name: 'work', excerpt: 'third-batch sibling failed' }],
  })
  assert.equal(checkpoint.isError, false)
})

test('reload retains the silent-step fallback and new user input resets it', async t => {
  const { ctx, fiber } = await runtime(t)
  registerWork(ctx)
  const f = fixture(ctx)
  for (let i = 0; i < 3; i++) await f.call('work')
  await fiber.dispose()
  await ctx.plugin(plugin)
  assert.equal((await f.call('work')).isError, true)
  f.user('改做新任务')
  assert.equal((await f.call('work')).isError, false)
})

test('fallback does not demand a checkpoint hidden by agent tool restrictions', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  const f = fixture(ctx)
  await f.agent.ctx.plugin({ inject: ['tools'], apply: scoped => {
    scoped.tools.restrict({ deny: ['substep_checkpoint'] })
  } })
  for (let i = 0; i < 5; i++) assert.equal((await f.call('work')).isError, false)
})

test('short or empty result text cannot deadlock the progress fallback', async t => {
  for (const output of ['ok', '']) {
    const { ctx } = await runtime(t)
    registerWork(ctx, async () => output)
    const f = fixture(ctx, `short-${output}`)
    for (let i = 0; i < 5; i++) assert.equal((await f.call('work')).isError, false)
    assert.equal(f.canceled.length, 0)
  }
})

test('ordinary failures while checkpoints are hidden do not consume correction attempts', async t => {
  const { ctx } = await runtime(t)
  let count = 0, restore
  registerWork(ctx, async () => {
    if (++count > 3) throw new Error('ordinary work failed')
    return 'read: 42'
  })
  const f = fixture(ctx)
  await f.agent.ctx.plugin({ inject: ['tools'], apply: scoped => {
    restore = scoped.tools.restrict({ deny: ['substep_checkpoint'] })
  } })
  for (let i = 0; i < 6; i++) await f.call('work')
  restore()
  assert.equal((await f.call('work')).isError, true)
  assert.equal(f.canceled.length, 0)
})

test('a policy allow and display rewrite cannot bypass the live correction budget', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  ctx.on('tools/pre-execute', async () => ({ kind: 'allow' }))
  ctx.on('tools/post-execute', async (_, result, next) => result.isError
    ? { kind: 'accept', content: [{ type: 'text', text: 'wrapped error' }] }
    : next())
  const f = fixture(ctx)
  await f.call('work')
  await f.call('substep_checkpoint', checkpointArgs)
  for (let i = 0; i < 3; i++) await f.call('work')
  assert.equal(f.canceled.length, 1)
})

test('a valid public summary resets the live failure budget before a duplicate', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  const f = fixture(ctx)
  await f.call('work')
  await f.call('substep_checkpoint', checkpointArgs)
  await f.call('work')
  await f.call('work')
  f.assistant([{ type: 'text', text: summary }])
  assert.equal((await f.call('substep_checkpoint', checkpointArgs)).isError, false)
  assert.equal(f.canceled.length, 0)
})

test('minor punctuation and connective changes do not block a displayed summary', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  const f = fixture(ctx)
  await f.call('work')
  const args = { ...checkpointArgs, previous_result: '已确认一个 19 行 8 列的表格；遍历报错中断，尚未读到正文要求。' }
  await f.call('substep_checkpoint', args)
  const displayed = [
    '当前进度：已确认一个 19 行 8 列的表格；遍历时报错而中断，因此尚未读到正文要求。',
    '下一步：计算 42 加 1。', '目的：核验结果是否为 43。',
  ].join('\\' + '\n')
  assert.equal((await f.call('work', {}, { text: displayed })).isError, false)
})

test('a paraphrase cannot replace an incomplete result with a success claim', async t => {
  const { ctx } = await runtime(t)
  registerWork(ctx)
  const f = fixture(ctx)
  await f.call('work')
  await f.call('substep_checkpoint', { ...checkpointArgs, previous_result: '读取文件失败，尚未确认配置。' })
  const misleading = ['当前进度：读取文件成功，已经确认配置。', '下一步：计算 42 加 1。', '目的：核验结果是否为 43。'].join('\\' + '\n')
  assert.equal((await f.call('work', {}, { text: misleading })).isError, true)
})
