import assert from 'node:assert/strict'
import test from 'node:test'
import Agents from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import Llm, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { reportBeforeTools } from '../progress-report.js'
import { runtime, registerWork, checkpointArgs, summary } from './helpers.js'

const text = value => ({ type: 'text', text: value })
let serial = 0
const tool = (name, args = {}) => ({ type: 'tool-call', id: `script-${++serial}`, name, arguments: JSON.stringify(args) })

function* chunks(blocks) {
  for (const [index, block] of blocks.entries()) {
    yield { type: 'block-start', index, blockType: block.type }
    if (block.type === 'text') yield { type: 'text-delta', index, text: block.text }
    if (block.type === 'reasoning') yield { type: 'reasoning-delta', index, text: block.text }
    if (block.type === 'tool-call') yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
    yield { type: 'block-end', index, block }
  }
  yield { type: 'finish', reason: { kind: blocks.some(b => b.type === 'tool-call') ? 'tool-calls' : 'stop' } }
}

async function run(t, responses, onWork = () => {}, reportResponses = []) {
  const { ctx } = await runtime(t)
  await ctx.plugin(Agents)
  await ctx.plugin(Llm)
  await ctx.plugin(AgentLoop, { agents: [], maxParallelToolCalls: 10 })
  const events = [], order = [], requests = [], reportRequests = [], errors = []
  ctx.on('session/event', (_, event) => { events.push(event); order.push(event.type) })
  ctx.on('agent/error', ({ error }) => errors.push(error))
  ctx.on('agent/assistant-stream', ({ frame }) => {
    if (frame.type === 'chunk' && frame.chunk.type === 'text-delta') order.push(`text:${frame.chunk.text}`)
  })
  registerWork(ctx, async (_, exec) => { order.push('body:work'); await onWork(exec); return 'read: 42' })
  class ScriptAdapter extends LlmAdapter {
    async *stream(request) {
      if (request.messages.some(message => message.source?.trigger === 'generate-progress')) {
        const report = reportResponses[reportRequests.length] ?? []
        reportRequests.push(request)
        yield* chunks(report)
        return
      }
      const response = responses[requests.length]
      requests.push(request)
      assert.ok(response, 'agent exceeded scripted response budget')
      yield* typeof response === 'function' ? response() : chunks(response)
    }
  }
  ctx.llm.registerAdapter(['checkpoint-test'], new ScriptAdapter())
  const handle = await ctx.agents.create({ sessionId: `agent-test-${++serial}`, agentOptions: { provider: 'checkpoint-test', model: 'scripted' } })
  t.after(() => handle.dispose())
  handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [text('读取数值，然后进入计算阶段')] }))
  await handle.agent.whenIdle()
  assert.deepEqual(errors, [])
  return { events, order, requests, reportRequests }
}

test('real AgentLoop publishes the summary before the next tool body', async t => {
  const { events, order } = await run(t, [
    [tool('work')], [tool('substep_checkpoint', checkpointArgs)],
    [text(summary), tool('work')], [text('已完成，结果为 43。')],
  ])
  const bodies = order.flatMap((value, index) => value === 'body:work' ? [index] : [])
  assert.equal(bodies.length, 2)
  assert.ok(order.indexOf(`text:${summary}`) < bodies[1])
  const result = events.find(e => e.type === 'assistant/message' && e.data.message.content.some(b => b.type === 'text' && b.text === summary))
  const secondWork = events.filter(e => e.type === 'tool/call' && e.data.name === 'work')[1]
  assert.ok(result.seq < secondWork.seq)
  assert.equal(events.at(-1).data.reason.kind, 'completed')
})

test('an end-of-work checkpoint leads straight to the final body without a three-item prefix', async t => {
  const { events, requests } = await run(t, [
    [tool('work')],
    [tool('substep_checkpoint', { ...checkpointArgs, next_method: '不再补测，直接汇总安装与用法。', next_purpose: '交付可复用的使用说明。' })],
    [text('已完成核对，结果为 42。')],
  ])
  assert.equal(requests.length, 3)
  assert.equal(events.filter(e => e.type === 'user/message' && e.data.source.kind === 'dsh-concise-replies').length, 0)
  const texts = events.filter(e => e.type === 'assistant/message').flatMap(e => e.data.message.content.filter(b => b.type === 'text').map(b => b.text))
  assert.deepEqual(texts, ['已完成核对，结果为 42。'])
  assert.equal(events.at(-1).data.reason.kind, 'completed')
})

test('the progress fallback is not requested again after a final-response checkpoint', async t => {
  const { events } = await run(t, [
    [tool('work')], [tool('work')], [tool('work')],
    [tool('substep_checkpoint', { ...checkpointArgs, next_method: '直接给出最终结论。', next_purpose: '回答用户。' })],
    [text('已完成，结果为 42。')],
  ])
  assert.equal(events.filter(e => e.type === 'user/message' && e.data.source.trigger === 'progress').length, 1)
  assert.equal(events.at(-1).data.reason.kind, 'completed')
})

test('a streamed soft-line summary is shown once without a correction or blocked work', async t => {
  const displayed = summary.replaceAll('\\\n', '\n')
  const { events } = await run(t, [
    [tool('work')], [tool('substep_checkpoint', checkpointArgs)],
    [text(displayed), tool('work')], [text('已完成，结果为 43。')],
  ])
  const publicSummaries = events.filter(e => e.type === 'assistant/message' &&
    e.data.message.content.some(b => b.type === 'text' && b.text.startsWith('当前进度：')))
  assert.equal(publicSummaries.length, 1)
  assert.equal(events.filter(e => e.type === 'tool/result' && e.data.message.isError).length, 0)
  assert.equal(events.filter(e => e.type === 'user/message' && e.data.source.kind === 'dsh-concise-replies').length, 0)
  assert.equal(events.at(-1).data.reason.kind, 'completed')
})

test('a streamed identifier with literal underscores does not force a repeated summary', async t => {
  const args = { ...checkpointArgs,
    previous_result: '三步打印均已成功输出STEP_ONE至STEP_THREE。',
    next_method: '执行 printf STEP_FOUR。', next_purpose: '验证检查点后继续。',
  }
  const displayed = '当前进度：三步打印均已成功输出STEP_ONE至STEP_THREE。\n下一步：执行 printf STEP_FOUR。\n目的：验证检查点后继续。'
  const { events, order } = await run(t, [
    [tool('work')], [tool('substep_checkpoint', args)],
    [text(displayed), tool('work')], [text('已完成验证。')],
    [text(displayed), tool('work')], [text('已完成验证。')],
  ])
  assert.equal(order.filter(value => value === 'body:work').length, 2)
  assert.equal(events.filter(e => e.type === 'tool/result' && e.data.message.isError).length, 0)
  assert.equal(events.filter(e => e.type === 'user/message' && e.data.source.kind === 'dsh-concise-replies').length, 0)
  assert.equal(events.filter(e => e.type === 'assistant/message' &&
    e.data.message.content.some(b => b.type === 'text' && b.text === displayed)).length, 1)
  assert.equal(events.at(-1).data.reason.kind, 'completed')
})

test('an oversized checkpoint can be compressed before its only public summary', async t => {
  const draft = { ...checkpointArgs, previous_result: '已读取数值42，但此处不应逐项重复原始输出和全部操作经过。'.repeat(3) }
  const { events } = await run(t, [
    [tool('work')], [tool('substep_checkpoint', draft)],
    [tool('substep_checkpoint', checkpointArgs)],
    [text(summary), tool('work')], [text('已完成，结果为 43。')],
  ])
  const publicText = events.filter(e => e.type === 'assistant/message').flatMap(e =>
    e.data.message.content.filter(b => b.type === 'text').map(b => b.text))
  assert.equal(publicText.filter(s => s.startsWith('当前进度：')).length, 1)
  assert.ok(publicText.every(s => !s.includes(draft.previous_result)))
  assert.equal(events.filter(e => e.type === 'tool/result' && e.data.message.isError).length, 1)
  assert.equal(events.at(-1).data.reason.kind, 'completed')
})

test('a parallel checkpoint is skipped while the ordinary tool runs once', async t => {
  let executed = 0
  const { events } = await run(t, [
    [tool('work')], [tool('work'), tool('substep_checkpoint', checkpointArgs)],
    [text('完成。')],
  ], () => executed++)
  assert.equal(executed, 2)
  assert.equal(events.filter(e => e.type === 'tool/result' && e.data.message.isError).length, 1)
  assert.equal(events.at(-1).data.reason.kind, 'completed')
})

test('a final answer skips an unpublished checkpoint and ends immediately', async t => {
  const { events, requests } = await run(t, [
    [tool('work')], [tool('substep_checkpoint', checkpointArgs)],
    [text('已完成核对，结果为 42。')], [text('这是多余的一轮。')],
  ])
  assert.equal(events.at(-1).data.reason.kind, 'completed')
  assert.equal(requests.length, 3)
  assert.equal(events.filter(e => e.type === 'user/message' && e.data.source.kind === 'dsh-concise-replies').length, 0)
})

test('a reasoning block leaves the optional public summary available', async t => {
  const { events } = await run(t, [
    [tool('work')], [tool('substep_checkpoint', checkpointArgs)],
    [{ type: 'reasoning', text: summary }, tool('substep_checkpoint', checkpointArgs)],
    [text(summary), tool('work')], [text('完成。')],
  ])
  const repeated = events.find(e => e.type === 'tool/result' && e.data.step === 3)
  assert.equal(repeated.data.message.isError, false)
  assert.ok(repeated.data.message.content[0].text.includes(summary))
})

test('a summary completed after tool streaming starts leaves work running without a duplicate', async t => {
  let executed = 0
  const c = tool('work')
  const { events, reportRequests } = await run(t, [
    [tool('work')], [tool('substep_checkpoint', checkpointArgs)],
    function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: '当前进度：' }
      yield { type: 'block-start', index: 1, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 1, id: c.id, name: c.name, argumentsDelta: c.arguments }
      yield { type: 'text-delta', index: 0, text: summary.slice('当前进度：'.length) }
      yield { type: 'block-end', index: 0, block: text(summary) }
      yield { type: 'block-end', index: 1, block: c }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    },
    [tool('work')], [tool('work')], [text('本次验证已结束。')],
  ], () => executed++)
  assert.equal(executed, 4)
  assert.equal(events.filter(e => e.type === 'tool/result' && e.data.message.isError).length, 0)
  assert.equal(reportRequests.length, 0)
  assert.equal(events.filter(e => e.type === 'assistant/message' && e.data.message.content.some(b => b.text === summary)).length, 1)
})

test('reused provider call IDs across steps preserve the evidence of the checkpoint', async t => {
  const first = { ...tool('work'), id: 'reused-id' }
  const checkpoint = { ...tool('substep_checkpoint', checkpointArgs), id: 'reused-id' }
  const { events } = await run(t, [
    [first], [checkpoint], [text(summary), tool('work')], [text('本次验证已结束。')],
  ])
  const results = events.filter(e => e.type === 'tool/result')
  assert.equal(results.length, 3)
  assert.ok(results.every(e => !e.data.message.isError))
  assert.deepEqual(results[1].data.meta.evidence_seqs, [results[0].seq])
  assert.equal(events.at(-1).data.reason.kind, 'completed')
})

test('repeated evidence errors leave the task running until its final answer', async t => {
  let executed = 0
  const badEvidence = { ...checkpointArgs, evidence: [{ tool_name: 'work', excerpt: 'read: 43' }] }
  const answer = '已完成，结果为 42。'
  const { events, requests } = await run(t, [
    [tool('work')], [tool('work')], [tool('work')],
    [{ type: 'reasoning', text: '继续核对结果。'.repeat(1500) }, tool('work')],
    [tool('substep_checkpoint', badEvidence)], [tool('substep_checkpoint', badEvidence)],
    [tool('substep_checkpoint', badEvidence)], [tool('work')], [text(answer)],
  ], () => executed++)
  assert.equal(events.at(-1).data.reason.kind, 'completed')
  assert.equal(executed, 5)
  assert.equal(requests.length, 9)
  const failures = events.filter(e => e.type === 'tool/result' && e.data.message.isError)
  assert.equal(failures.length, 3)
  for (const failure of failures) assert.match(failure.data.message.content[0].text, /找不到 work 的结果依据/)
  assert.deepEqual(events.findLast(e => e.type === 'assistant/message').data.message.content, [text(answer)])
})

test('real AgentLoop requests a checkpoint proactively when the model omitted it', async t => {
  let executed = 0
  const { events, order, requests } = await run(t, [
    [tool('work')], [tool('work')], [tool('work')],
    [tool('substep_checkpoint', checkpointArgs)],
    [text(summary), tool('work')], [text('完成。')],
  ], () => executed++)
  const request = requests[3]
  assert.ok(request.messages.some(m => m.source?.kind === 'dsh-concise-replies' && m.source?.trigger === 'progress'))
  assert.equal(events.filter(e => e.type === 'user/message' && e.data.source.trigger === 'progress').length, 1)
  assert.equal(executed, 4)
  const fourthBody = order.flatMap((value, index) => value === 'body:work' ? [index] : [])[3]
  assert.ok(order.indexOf(`text:${summary}`) < fourthBody)
})

test('an 18-step turn attempts progress before continuing and rearms after a bad report', async t => {
  const calls = Array.from({ length: 18 }, () => [tool('work')])
  const invalid = { ...checkpointArgs, evidence: [{ tool_name: 'work', excerpt: 'unrecorded evidence' }] }
  const valid = index => [{ type: 'text', text: JSON.stringify({ ...checkpointArgs, previous_result: `已核对数值 42，共 ${index} 步。` }) }]
  const { events, order, reportRequests } = await run(t, [...calls, [text('完成。')]], undefined, [
    [text(JSON.stringify(invalid))], valid(6), valid(9), valid(12), valid(15),
  ])
  const workBodies = order.flatMap((value, index) => value === 'body:work' ? [index] : [])
  assert.equal(workBodies.length, 18)
  assert.equal(reportRequests.length, 5)
  assert.ok(reportRequests.every(request => !request.tools?.length && request.maxTokens === 512))
  const reportSteps = events.filter(e => e.type === 'assistant/message' &&
    e.data.message.content.some(block => block.type === 'text' && block.text.startsWith('当前进度：'))).map(e => e.data.step)
  assert.deepEqual(reportSteps, [7, 10, 13, 16])
  const firstReport = order.findIndex(value => value.startsWith('text:当前进度：'))
  assert.ok(firstReport > workBodies[5] && firstReport < workBodies[6])
  assert.equal(events.filter(e => e.type === 'tool/result' && e.data.message.isError).length, 0)
  assert.equal(events.at(-1).data.reason.kind, 'completed')
})

test('a stalled auxiliary request times out and releases the entire planned tool batch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const started = Promise.withResolvers()
  const llm = {
    prepareCall(_config, signal) {
      started.resolve(signal)
      return new Promise(() => {})
    },
  }
  const original = [...chunks([tool('work'), tool('work')])]
  const request = { signal: new AbortController().signal, messages: [] }
  const settings = { tool: 'substep_checkpoint', shown: () => false, validate: () => assert.fail('No report returned') }
  const forwarded = Array.fromAsync(reportBeforeTools(llm, request, original, { results: [] }, settings))
  const reportSignal = await started.promise
  t.mock.timers.tick(8000)
  assert.deepEqual(await forwarded, original)
  assert.equal(reportSignal.aborted, true)
  assert.equal(request.signal.aborted, false)
})

test('a published report keeps native replay entries aligned with their original blocks', async () => {
  const reasoning = { type: 'reasoning', text: 'test' }
  const original = [...chunks([reasoning, tool('work')])]
  const replay = { response: { kind: 'deepseek-messages', version: 1 }, blocks: [
    { type: 'reasoning', signature: 'fixture' }, { type: 'tool-call' },
  ] }
  original.at(-1).replayState = replay
  const options = { signal: new AbortController().signal, messages: [] }
  const settings = { tool: 'substep_checkpoint', shown: () => false }
  const forwarded = await Array.fromAsync(reportBeforeTools({}, options, original, { pending: { summary } }, settings))
  assert.deepEqual(forwarded.filter(item => item.type === 'block-end').map(item => item.block.type),
    ['reasoning', 'text', 'tool-call'])
  assert.deepEqual(forwarded.at(-1).replayState.blocks, [replay.blocks[0], { type: 'text' }, replay.blocks[1]])
})

test('the real scheduler finishes the third batch before the optional reminder', async t => {
  let executed = 0
  const { events } = await run(t, [
    [tool('work')], [tool('work')], [tool('work'), tool('work')],
    [tool('substep_checkpoint', checkpointArgs)], [text(summary), tool('work')], [text('完成。')],
  ], () => executed++)
  assert.equal(executed, 5)
  assert.equal(events.filter(e => e.type === 'tool/result' && e.data.message.isError).length, 0)
  const notice = events.find(e => e.type === 'user/message' && e.data.source.trigger === 'progress')
  const thirdBatch = events.filter(e => e.type === 'tool/result' && e.data.step === 3)
  assert.equal(thirdBatch.length, 2)
  assert.ok(thirdBatch.every(e => e.seq < notice.seq))
})

test('a short task can finish directly without a checkpoint reminder', async t => {
  const { events } = await run(t, [[tool('work')], [tool('work')], [text('完成。')]])
  assert.equal(events.filter(e => e.type === 'user/message' && e.data.source.kind === 'dsh-concise-replies').length, 0)
  assert.equal(events.at(-1).data.reason.kind, 'completed')
})

test('a protocol-only final response receives one answer repair', async t => {
  for (const broken of ['\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>', '\n</pre>\n</assignment>']) {
    const { events, requests } = await run(t, [[text(broken)], [text('只补写关键方法即可。')]])
    assert.equal(requests.length, 2)
    assert.equal(events.filter(e => e.type === 'user/message' && e.data.source.trigger === 'answer').length, 1)
    const last = events.filter(e => e.type === 'assistant/message').at(-1)
    assert.equal(last.data.message.content.filter(b => b.type === 'text').map(b => b.text).join(''), '只补写关键方法即可。')
    assert.equal(events.at(-1).data.reason.kind, 'completed')
  }
})

test('an empty or reasoning-only final response receives one answer repair', async t => {
  for (const content of [[], [text(' \n\t')], [{ type: 'reasoning', text: 'Internal deliberation.' }]]) {
    const { events, requests } = await run(t, [content, [text('结果为 42。')]])
    assert.equal(requests.length, 2)
    assert.equal(events.filter(e => e.type === 'user/message' && e.data.source.trigger === 'answer').length, 1)
    assert.equal(events.at(-1).data.reason.kind, 'completed')
  }
})

test('an unpublished checkpoint does not intercept empty answer repair', async t => {
  const { events, requests } = await run(t, [
    [tool('work')], [tool('substep_checkpoint', checkpointArgs)],
    [{ type: 'reasoning', text: '结束前的思考。' }], [text('结果为 42。')],
  ])
  assert.equal(events.at(-1).data.reason.kind, 'completed')
  assert.equal(requests.length, 4)
  assert.equal(events.filter(e => e.type === 'user/message' && e.data.source.trigger === 'answer').length, 1)
})

test('an answer repair that remains unusable stops visibly instead of looping', async t => {
  const broken = '\n</pre>\n</assignment>'
  const { events, requests } = await run(t, [[text(broken)], [text(broken)]])
  assert.equal(requests.length, 2)
  assert.equal(events.filter(e => e.type === 'user/message' && e.data.source.trigger === 'answer').length, 1)
  assert.equal(events.at(-1).data.reason.kind, 'aborted')
  assert.equal(events.at(-1).data.reason.reason.kind, 'hook')
  assert.match(events.at(-1).data.reason.reason.reason, /正文/)
})

test('answer repair cannot repeat completed tool work', async t => {
  const { events, order, requests } = await run(t, [
    [tool('work')], [text('</pre>\n</assignment>')], [tool('work')],
  ])
  assert.equal(order.filter(value => value === 'body:work').length, 1)
  assert.equal(requests.length, 3)
  assert.equal(events.at(-1).data.reason.kind, 'aborted')
  assert.equal(events.at(-1).data.reason.reason.kind, 'hook')
})

test('short answers and explained or fenced tags are preserved without repair', async t => {
  for (const answer of ['0', '否。', '</pre>', '</assignment>', '</｜｜DSML｜｜ invoke>', '</｜｜DSML｜｜ calls>', '闭合标签是 </pre> 和 </assignment>。', '```html\n</pre>\n</assignment>\n```']) {
    const { events, requests } = await run(t, [[text(answer)]])
    assert.equal(requests.length, 1)
    assert.equal(events.filter(e => e.type === 'user/message' && e.data.source.kind === 'dsh-concise-replies').length, 0)
    assert.equal(events.find(e => e.type === 'assistant/message').data.message.content[0].text, answer)
    assert.equal(events.at(-1).data.reason.kind, 'completed')
  }
})

test('hiding the direct checkpoint tool still allows a public report', async t => {
  let executed = 0
  const { requests, reportRequests, order } = await run(t, [
    [tool('work')], [tool('work')], [tool('work')], [tool('work')], [text('完成。')],
  ], async exec => {
    if (++executed === 3) await exec.agent.ctx.plugin({ inject: ['tools'], apply: scoped => {
      scoped.tools.restrict({ deny: ['substep_checkpoint'] })
    } })
  }, [[text(JSON.stringify(checkpointArgs))]])
  assert.ok(!requests[3].tools.some(t => t.name === 'substep_checkpoint'))
  assert.ok(!requests[3].messages.some(m => m.source?.kind === 'dsh-concise-replies' && m.source?.trigger === 'progress'))
  assert.equal(reportRequests.length, 1)
  assert.ok(order.includes(`text:${summary}`))
})

test('a registered summary is published automatically before the next tool runs', async t => {
  let executed = 0
  const { requests, events, order, reportRequests } = await run(t, [
    [tool('work')], [tool('substep_checkpoint', checkpointArgs)], [tool('work')],
    [text('完成。')],
  ], () => executed++)
  assert.equal(executed, 2)
  assert.equal(requests.length, 4)
  assert.equal(reportRequests.length, 0)
  assert.ok(order.indexOf(`text:${summary}`) < order.lastIndexOf('body:work'))
  assert.equal(order.filter(value => value === `text:${summary}`).length, 1)
  assert.equal(events.filter(e => e.type === 'user/message' && e.data.source.kind === 'dsh-concise-replies').length, 0)
  assert.equal(events.at(-1).data.reason.kind, 'completed')
})

test('a completed text answer after the summary does not trigger extra work', async t => {
  const { requests, events } = await run(t, [
    [tool('work')], [tool('substep_checkpoint', checkpointArgs)], [text(summary), tool('work')],
    [text('任务已结束，无须执行后续命令。')],
  ])
  assert.equal(requests.length, 4)
  assert.equal(events.filter(e => e.type === 'user/message' && e.data.source.kind === 'dsh-concise-replies').length, 0)
})

test('a standalone summary without blocked execution intent may end normally', async t => {
  const { requests } = await run(t, [[tool('work')], [tool('substep_checkpoint', checkpointArgs)], [text(summary)]])
  assert.equal(requests.length, 3)
})

test('a displayed summary lets a later quiet stretch receive its own reminder', async t => {
  const { events, reportRequests } = await run(t, [
    [tool('work')], [tool('work')], [tool('work')], [tool('substep_checkpoint', checkpointArgs)],
    [text(summary), tool('work')], [tool('work')], [tool('work')], [text('完成。')],
  ])
  assert.equal(events.filter(e => e.type === 'user/message' && e.data.source.trigger === 'progress').length, 2)
  assert.equal(reportRequests.length, 0)
  assert.equal(events.at(-1).data.reason.kind, 'completed')
})
