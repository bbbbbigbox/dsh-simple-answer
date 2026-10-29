import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools, { defineTool } from '@deepseek-ai/dsh-tools'
import Sessions from '@deepseek-ai/dsh-session'
import Projections from '@deepseek-ai/dsh-session-projection'
import { createScope } from '@deepseek-ai/dsh-scope'
import { createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import * as plugin from '../index.js'

export async function runtime(t) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(Sessions)
  await ctx.plugin(Projections)
  await ctx.plugin(Tools, { mode: 'native' })
  const fiber = await ctx.plugin(plugin)
  return { ctx, fiber }
}

export function fixture(ctx, id = 'test-session') {
  const session = ctx.sessions.create(id)
  const canceled = []
  const agent = { id, session, cancel: cause => canceled.push(cause) }
  agent.ctx = createScope(ctx, agent).ctx
  let step = 0
  let callNumber = 0
  let turn = 1
  session.append('turn/start', { turn })
  const user = text => session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  user('完成两阶段任务')

  function assistant(content, interrupted = false) {
    step++
    return session.append('assistant/message', {
      turn, step, stream: [],
      message: createAssistantMessage({ content, source: { provider: 'test', model: 'test' } }),
      ...(interrupted ? { interrupted: true } : {}),
    }, { surfaceOp: 'append' })
  }

  async function call(name, args = {}, { text = '', siblings = [], lateText = false, interrupted = false } = {}) {
    const id = `call-${++callNumber}`
    const calls = [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }, ...siblings]
    const texts = text ? [{ type: 'text', text }] : []
    assistant(lateText ? [...calls, ...texts] : [...texts, ...calls], interrupted)
    for (const c of calls) session.append('tool/call', { turn, step, callId: c.id, name: c.name, arguments: c.arguments })
    return execute(id, name, args)
  }

  async function execute(id, name, args) {
    const result = await ctx.tools.execute({ callId: id, name, arguments: args, agent, signal: new AbortController().signal })
    session.append('tool/result', {
      turn, step,
      message: createToolResultMessage({ callId: id, content: result.content, isError: result.isError }),
      ...(result.meta === undefined ? {} : { meta: result.meta }),
      ...(result.error?.info ? { error: result.error.info } : {}),
    }, { surfaceOp: 'append' })
    return result
  }

  return { agent, session, canceled, user, assistant, call, execute,
    nextTurn() { session.append('turn/end', { turn, reason: { kind: 'completed' } }); session.append('turn/start', { turn: ++turn }); user('新的任务') },
  }
}

export function registerWork(ctx, body = async () => 'read: 42') {
  return ctx.tools.register(defineTool({
    name: 'work', description: 'Harmless test work', parameters: {},
    output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: value }] },
    execute: body,
  }))
}

export const checkpointArgs = {
  previous_result: '已读取数值 42。', next_method: '计算 42 加 1。', next_purpose: '核验结果是否为 43。',
  evidence: [{ tool_name: 'work', excerpt: 'read: 42' }],
}
export const summary = ['上一小步：已读取数值 42。', '下一小步：计算 42 加 1。', '目的：核验结果是否为 43。'].join('\\' + '\n')
