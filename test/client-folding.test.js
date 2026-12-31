import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
const entry = new URL(import.meta.resolve('dsh-simple-answer/client'))

function loadClient(uiConversation) {
  const loader = {
    load({ id, factory }) {
      assert.equal(id, manifest.name)
      factory().apply({ uiConversation })
    },
  }
  runInNewContext(readFileSync(entry, 'utf8'), { window: { __ModuleLoader__: loader } })
}

// Exercise the published browser entry against the Chat event registry contract.
// The host supplies the original row, including the data used by its own renderer.
function chat(extra = []) {
  const input = {
    kind: 'input-message', target: 'chat',
    match: event => event.surfaceOp === 'append' ? { id: event.data.id, role: 'start' } : null,
    buildViewNode: context => context.row,
  }
  const definitions = [input, { kind: 'turn-process', target: 'chat', match: () => null }, ...extra]
  const events = {
    entries: () => definitions,
    register: definition => definitions.push(definition),
    forEvent: type => definitions.flatMap(definition => {
      const match = typeof definition.match === 'function' ? definition.match : definition.match[type]
      return match ? [{ definition, match }] : []
    }),
  }
  loadClient({ events, groups: {} })
  return (row, source = 'user', surfaceOp = 'append') => {
    const event = { type: 'user/message', surfaceOp, data: { id: 'message-1', source: { kind: source } } }
    const claims = events.forEvent(event.type).filter(({ match }) => match(event)?.exclusive)
    assert.ok(claims.length <= 1, 'multiple exclusive claims break Chat assembly')
    const renderer = claims[0]?.definition ?? input
    return renderer.buildViewNode({ row })
  }
}

function message(reason = 'completed', kind = 'steering', anchorSeq = 8, answerAnchorSeq = 12) {
  const spec = { controlAnchorSeq: 4, answerAnchorSeq, answerStep: answerAnchorSeq === null ? null : 3 }
  const turn = {
    turn: 1, status: reason ? 'closed' : 'open',
    end: reason ? { data: { reason: { kind: reason } } } : undefined,
    data: new Map([['turn-process', spec]]),
  }
  return Object.freeze({
    kind, groupTree: 'input', anchorSeq, visibility: 'visible', key: 'original',
    location: { kind: 'step', turn, step: { step: 2 } },
    data: {
      messageId: 'message-1', source: { kind: 'user', rpcId: 'pending-steer' },
      content: [{ type: 'text', text: '只看华东地区' }],
    },
  })
}

test('completed turns release interleaved bubbles without losing input identity for echo deduplication', () => {
  const render = chat()
  for (const row of [message(), message('completed', 'steering', 9), message('completed', 'user')]) {
    const result = render(row)
    assert.equal(result.groupTree, 'input')
    assert.equal(result.location.kind, 'session')
    assert.equal(result.data, row.data)
    assert.deepEqual({ ...result, location: row.location }, row)
    assert.equal(row.location.kind, 'step')
  }
})

test('running, stopped, failed and unanswered turns retain native input grouping', () => {
  const render = chat()
  for (const reason of [null, 'aborted', 'interrupted', 'error', 'unknown']) {
    const row = message(reason)
    assert.equal(render(row), row)
  }
  const unanswered = message('completed', 'steering', 8, null)
  assert.equal(render(unanswered), unanswered)
  const incomplete = message()
  incomplete.location.turn.data.clear()
  assert.equal(render(incomplete), incomplete)
})

test('opening messages, non-human input, and messages outside the answer window stay unchanged', () => {
  const render = chat()
  for (const row of [
    message('completed', 'user', 1), message('completed', 'steering', 13),
    message('completed', 'steering', 4), message('completed', 'steering', 12),
    { ...message(), anchorSeq: undefined }, { ...message(), visibility: 'hidden' },
    { ...message(), groupTree: 'exchange' }, { ...message(), location: { kind: 'unresolved' } },
  ]) {
    assert.equal(render(row), row)
  }
  const row = message()
  for (const source of ['dsh-concise-replies', 'retry', 'user-question-reply', 'schedule']) {
    assert.equal(render(row, source), row)
  }
  assert.equal(render(row, 'user', 'replace'), row)
})

test('a specialized Chat renderer keeps its exclusive message without a second claim', () => {
  const special = { kind: 'custom-reply' }
  const render = chat([{
    kind: 'custom-input', target: 'chat',
    match: () => ({ id: 'message-1', role: 'start', exclusive: true }),
    buildViewNode: () => special,
  }])
  assert.equal(render(message()), special)
})

test('the browser entry is packaged and skips hosts lacking the Chat input contract', () => {
  assert.equal(manifest.dsh.client.platform, 'web')
  assert.ok(manifest.files.includes('client.js'))
  const register = () => assert.fail('unsupported host must retain its native renderer')
  loadClient({ events: { register } })
  loadClient({ groups: {}, events: { forEvent: () => [], register } })
  loadClient({ groups: {}, events: { entries: () => [], forEvent: () => [], register } })
})
