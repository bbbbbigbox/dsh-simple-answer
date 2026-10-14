import assert from 'node:assert/strict'
import test from 'node:test'

import { Context } from '@deepseek-ai/cordis'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'

import * as plugin from '../index.js'

test('the response guidance appears in the assembled prompt and disappears on unload', async () => {
  const root = new Context()

  try {
    await root.plugin(SystemPrompt, {})
    const before = renderPrompt(await root.systemPrompt.assemble())

    const fiber = await root.plugin(plugin)
    const active = renderPrompt(await root.systemPrompt.assemble())

    assert.ok(active.startsWith(before))
    assert.match(active, /先给当前请求最重要的结论/)
    assert.match(active, /完成任务时，简要总结关键工作/)
    assert.match(active, /部分完成或失败时/)
    assert.match(active, /用户要求详细教学、完整报告或特定格式时/)
    assert.match(active, /不重复结论，不追加无关知识/)

    await fiber.dispose()
    assert.equal(renderPrompt(await root.systemPrompt.assemble()), before)
  } finally {
    await root.fiber.dispose()
  }
})
