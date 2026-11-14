import assert from 'node:assert/strict'
import test from 'node:test'
import { installCheckpoints } from '../checkpoint.js'

function setup(admittedNames) {
  const hooks = new Map()
  const agent = { session: { requestHeader: () => undefined } }
  const state = {
    pending: null, silentSteps: [1, 2, 3], reminderSent: false,
    results: [{ text: 'read: 42' }], last: { step: 4, calls: [] },
  }
  const all = [{ name: 'substep_checkpoint' }, { name: 'work' }]
  const toolSet = { view: scope => scope === agent
    ? new Map(all.filter(tool => admittedNames.includes(tool.name)).map(tool => [tool.name, tool]))
    : new Map() }
  const ctx = {
    sessionProjections: { register() {}, stateOf: () => state },
    systemPrompt: { section() {} },
    tools: {
      register() {}, guard() {},
      schemas: (scope, selection) => selection ? [...selection.view(scope).values()] : all,
    },
    on: (name, fn) => hooks.set(name, fn),
  }
  installCheckpoints(ctx)
  return { agent, hooks, toolSet }
}

for (const [admitted, expected] of [[['substep_checkpoint', 'work'], true], [['work'], false]]) {
  test(`new assembly API ${expected ? 'requests' : 'does not request'} an available checkpoint`, async () => {
    const { agent, hooks, toolSet } = setup(admitted)
    const assembly = { sections: [], contexts: [], variables: {} }
    assert.equal(await hooks.get('system-prompt/assemble')(assembly, { agent, toolSet }, async () => assembly), assembly)
    const decision = { kind: 'enter', messages: [] }
    const result = await hooks.get('agent/pre-step')({ agent, signal: new AbortController().signal }, async () => decision)
    assert.equal(result.messages.some(message => message.source?.trigger === 'progress'), expected)
  })
}
