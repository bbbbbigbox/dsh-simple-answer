import assert from 'node:assert/strict'
import test from 'node:test'

import { Context } from '@deepseek-ai/cordis'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import Sessions from '@deepseek-ai/dsh-session'
import Projections from '@deepseek-ai/dsh-session-projection'

import * as plugin from '../index.js'

test('the response guidance appears in the assembled prompt and disappears on unload', async () => {
  const root = new Context()

  try {
    await root.plugin(SystemPrompt, {})
    await root.plugin(Sessions)
    await root.plugin(Projections)
    await root.plugin(Tools)
    const before = renderPrompt(await root.systemPrompt.assemble())

    const fiber = await root.plugin(plugin)
    const active = renderPrompt(await root.systemPrompt.assemble())

    assert.ok(active.startsWith(before))
    assert.match(active, /先用一句话给出直接答案/)
    assert.match(active, /默认最终回复为 1–3 个短段或不超过 3 条要点/)
    assert.match(active, /能直接回答时不要发起提问卡、请求确认或下一轮设计流程/)
    assert.match(active, /完成任务时.*实际验证和明确产出/)
    assert.match(active, /部分完成或失败时/)
    assert.match(active, /用户明确要求详细教学、完整报告/)
    assert.match(active, /删去重复结论、无关知识/)
    assert.match(active, /不要以“要不要我……？”“你觉得呢？”之类的反问结尾/)
    assert.match(active, /也不要追加“需要的话我可以……”之类的继续邀约/)

    await fiber.dispose()
    assert.equal(renderPrompt(await root.systemPrompt.assemble()), before)
  } finally {
    await root.fiber.dispose()
  }
})
