import assert from 'node:assert/strict'
import test from 'node:test'
import { installCheckpoints } from '../checkpoint.js'

function setup(api, admittedNames) {
  const hooks = new Map()
  const agent = {}
  const state = {
    pending: null, silentSteps: [1, 2, 3], reminderSent: false,
    results: [{ text: 'read: 42' }], answerCorrections: 0,
  }
  const admitted = admittedNames.map(name => ({ name }))
  const tools = { register() {}, guard() {} }
  const context = { agent }
  if (api === 'toolSet') {
    context.toolSet = { view: scope => scope === agent ? new Map(admitted.map(tool => [tool.name, tool])) : new Map() }
    tools.schemas = (scope, selection) => [...selection.view(scope).values()]
  } else {
    context.toolStep = { agent, declarations: admitted }
  }
  const ctx = {
    sessionProjections: { register() {}, stateOf: () => state },
    systemPrompt: { section() {} },
    tools,
    on: (name, fn) => hooks.set(name, fn),
  }
  installCheckpoints(ctx)
  return { agent, hooks, context }
}

for (const api of ['toolSet', 'toolStep']) {
  for (const [admitted, expected] of [[['substep_checkpoint', 'work'], true], [['work'], false]]) {
    test(`${api} ${expected ? 'requests a visible' : 'skips a hidden'} checkpoint after three steps`, async () => {
      const { agent, hooks, context } = setup(api, admitted)
      const assembly = { sections: [], contexts: [], variables: {} }
      assert.equal(await hooks.get('system-prompt/assemble')(assembly, context, async () => assembly), assembly)
      const decision = { kind: 'enter', messages: [] }
      const result = await hooks.get('agent/pre-step')({ agent, signal: new AbortController().signal }, async () => decision)
      assert.equal(result.messages.some(message => message.source?.trigger === 'progress'), expected)
    })
  }
}
