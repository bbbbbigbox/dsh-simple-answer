import { createHash } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage, isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import { reportBeforeTools } from './progress-report.js'

const TOOL = 'substep_checkpoint'
// Keep persisted identifiers stable so sessions created before the package rename still replay.
const KEY = 'dsh-concise-replies:checkpoints'
const MARKER = '[SUBSTEP_CHECKPOINT]'
const META = 'dsh-concise-replies/checkpoint/v1'
const SOURCE = 'dsh-concise-replies'
const MAX_SILENT_STEPS = 3
const DENIAL_CODE = 'SUBSTEP_CHECKPOINT_DENIED'
const ANSWER_CODE = 'FINAL_ANSWER_REQUIRED'
const SKIP_CHECKPOINT = '本次检查点已跳过。请继续原任务，完成后直接给最终答复。'
const textOf = content => content.filter(b => b.type === 'text').map(b => b.text).join('')
const callSchema = z.object({ id: z.string(), name: z.string() })
const checkpointSchema = z.object({
  checkpoint_id: z.string(), summary: z.string(), evidence_seqs: z.array(z.number().int()),
})
const stateSchema = z.object({
  turn: z.number(), boundary: z.number(),
  assistantCalls: z.array(callSchema),
  calls: z.array(callSchema.extend({ step: z.number() })),
  results: z.array(z.object({ seq: z.number(), name: z.string(), text: z.string(), isError: z.boolean() })),
  checkpoints: z.array(checkpointSchema),
  pending: checkpointSchema.nullable(), silentSteps: z.array(z.number()), reminderSent: z.boolean(),
  invalidFinal: z.boolean(), answerCorrections: z.number(),
})

function initial(turn = 0, boundary = -1) {
  return { turn, boundary, assistantCalls: [], calls: [], results: [], checkpoints: [], pending: null,
    silentSteps: [], reminderSent: false,
    invalidFinal: false, answerCorrections: 0 }
}

function unusableAnswer(content) {
  // Do not classify tool calls or non-text deliverables as missing answers.
  if (content.some(block => block.type !== 'text' && block.type !== 'reasoning')) return false
  const text = textOf(content).trim().normalize('NFKC')
  // Only whole-response artifacts observed in failed turns qualify. Preserve
  // ordinary HTML, explanations, code fences and legitimate short answers.
  return !text || /^<\/\|{1,2}DSML\|{1,2}\s*invoke>\s*<\/\|{1,2}DSML\|{1,2}\s*calls>$/u.test(text) ||
    /^<\/pre>\s*<\/assignment>$/u.test(text)
}

const progressDue = state => !state.pending && state.silentSteps.length >= MAX_SILENT_STEPS
const hasEvidence = state => state.results.some(result => result.text.trim().length >= 4)

// Final block order can differ from the chronology of interleaved deltas.
// Read only public text preceding the first tool chunk; ignore reasoning.
function publicPrefix(data) {
  if (data.stream.length === 0) {
    const index = data.message.content.findIndex(b => b.type === 'tool-call')
    return textOf(index < 0 ? data.message.content : data.message.content.slice(0, index)).trimStart()
  }
  const texts = new Map()
  for (const record of data.stream) {
    if (record.type === 'tool-call-chunks') break
    if (record.type === 'text-chunks') texts.set(record.index, (texts.get(record.index) ?? '') + record.texts.join(''))
    if (record.type !== 'chunk') continue
    const chunk = record.chunk
    if ((chunk.type === 'block-start' && chunk.blockType === 'tool-call') ||
        (chunk.type === 'block-end' && chunk.block.type === 'tool-call')) break
    if (chunk.type === 'block-end' && chunk.block.type === 'text' && !texts.has(chunk.index)) texts.set(chunk.index, chunk.block.text)
  }
  return [...texts.values()].join('').trimStart()
}

const summaryBreak = String.raw`(?:\\[ \t]*\r?\n|[ \t]*\r?\n(?:[ \t]*\r?\n)?)`
const summaryPattern = new RegExp(`^(?:当前进度|上一(?:小)?步)[：:]([^\\r\\n]+?)${summaryBreak}下一(?:小)?步[：:]([^\\r\\n]+?)${summaryBreak}目的[：:]([^\\r\\n]+)`)
const incomplete = text => /失败|报错|中断|尚未|未(?:能|完成|读|运行|执行|安装|验证|检查|测试|取得|获得|确认|获取|写|保存|处理|找到|解决|成功)|无法|受阻/u.test(text)

// Only explicit answer delivery qualifies. Mixed or ambiguous work retains the gate.
function isFinalResponse(method) {
  const parts = method.trim().split(/[，,；;。]|然后|接着|并且?/u).map(s => s.trim()).filter(Boolean)
  const active = parts.filter(part => !/^(?:不再|无需|不用)(?:再)?(?:补测|测试|检查|核对|验证|调用工具|执行命令|额外工具|额外操作|继续工作)$/u.test(part))
  // Closed answer-delivery grammar: never infer arbitrary suffixes are harmless.
  const reply = /^(?:直接|仅|只)?(?:回答|回复|答复)(?:用户(?:的问题|请求)?|原问题|当前问题)?$/u
  const deliver = /^(?:直接|仅|只)?(?:给出|汇总|总结|整理|交付|输出)(?:最终|本次|当前|本轮|简短)?(?:结论|结果|答案|答复|回复|说明|使用说明|用法|安装(?:与|和)?用法|函数封装版写法与说明|(?:检查|测试|验证|核对|运行)结果)$/u
  return active.length > 0 && active.every(part => reply.test(part) || deliver.test(part))
}

function comparable(text) {
  return text.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]/gu, '')
}

function similarField(actual, expected) {
  const numbers = text => [...new Set((text.match(/[+-]?\d+(?:\.\d+)?/gu) ?? []).map(n => n.replace(/^\+/u, '')))].sort().join('|')
  if (numbers(actual) !== numbers(expected)) return false
  const left = comparable(actual), right = comparable(expected)
  if (left === right) return true
  const pairs = text => {
    const chars = [...text]
    return new Set(chars.slice(1).map((_, index) => chars[index] + chars[index + 1]))
  }
  const a = pairs(left), b = pairs(right)
  if (!a.size || !b.size) return false
  let overlap = 0
  for (const pair of a) if (b.has(pair)) overlap++
  return 2 * overlap / (a.size + b.size) >= 0.5
}

// Match visible structure and close wording; punctuation/connectives need not
// be copied byte-for-byte. This is not a semantic proof of the claimed result.
function matchSummary(text, expected) {
  const actual = summaryPattern.exec(text), reference = summaryPattern.exec(expected)
  if (!actual || !reference) return
  for (let index = 1; index <= 3; index++) {
    // Intraword underscores stay literal in Markdown (e.g. STEP_ONE).
    // Requiring escapes here incorrectly asks users to see the summary twice.
    const markup = actual[index].replace(/(?<=[\p{L}\p{N}])_(?=[\p{L}\p{N}])/gu, '')
    // Unescaped emphasis/code markers can hide literal formula characters.
    if (/(?<!\\)[*_`]/u.test(markup) || !similarField(actual[index], reference[index])) return
  }
  return incomplete(actual[1]) === incomplete(reference[1])
}

function fold(state, event) {
  const { data, seq, type } = event
  if (type === 'turn/start') return initial(data.turn, seq)
  if (type === 'turn/end') return initial()
  if (type === 'user/message') {
    if (data.source.kind === 'user') return initial(state.turn, seq)
    if (data.source.kind === SOURCE) {
      if (data.source.trigger === 'answer') return { ...state, answerCorrections: state.answerCorrections + 1 }
      if (data.source.trigger === 'progress') return { ...state, reminderSent: true }
    }
    return state
  }
  if (type === 'assistant/message') {
    const content = data.message.content
    const displayed = !data.interrupted && state.pending && matchSummary(publicPrefix(data), state.pending.summary)
    const startsWork = !data.interrupted && content.some(block => block.type === 'tool-call' && block.name !== TOOL)
    const nextInterval = displayed || (startsWork && (state.pending || progressDue(state)))
    return {
      ...state,
      assistantCalls: content.filter(b => b.type === 'tool-call').map(b => ({ id: b.id, name: b.name })),
      invalidFinal: !data.interrupted && unusableAnswer(content),
      ...(nextInterval ? { pending: null, silentSteps: [], reminderSent: false } : {}),
    }
  }
  if (type === 'tool/call') return { ...state, calls: [...state.calls, { id: data.callId, name: data.name, step: data.step }] }
  if (type !== 'tool/result') return state
  const call = state.calls.findLast(c => c.id === data.message.toolCallId && c.step === data.step)
  if (!call) return state
  if (call.name === TOOL) {
    if (data.message.isError) return { ...state, pending: null, silentSteps: [], reminderSent: false }
    if (data.meta?.kind !== META) return state
    const parsed = checkpointSchema.safeParse(data.meta)
    if (!parsed.success) return state
    const duplicate = state.checkpoints.some(c => c.checkpoint_id === parsed.data.checkpoint_id)
    const checkpoints = duplicate ? state.checkpoints : [...state.checkpoints, parsed.data]
    if (data.meta.final_response) return { ...state, checkpoints, pending: null, silentSteps: [], reminderSent: false }
    return duplicate ? state : { ...state, checkpoints, pending: parsed.data }
  }
  const text = textOf(data.message.content)
  // Earlier versions logged denied work as tool results. Those contain no work evidence.
  if (data.message.isError && ([DENIAL_CODE, 'SUBSTEP_SUMMARY_REQUIRED', ANSWER_CODE].includes(data.error?.code) ||
    text.startsWith(`Error: ${MARKER}`) || text.startsWith(MARKER))) return state
  return { ...state,
    silentSteps: state.silentSteps.includes(data.step) ? state.silentSteps : [...state.silentSteps, data.step].slice(-MAX_SILENT_STEPS),
    results: [...state.results, { seq, name: call.name, text, isError: data.message.isError === true }].slice(-32) }
}

const checkpointError = message => new Error(`${MARKER} ${message} ${SKIP_CHECKPOINT}`)

function oneLine(value, field, maxChars = Infinity) {
  if (typeof value !== 'string' || !value.trim() || /[\r\n\u2028\u2029]/u.test(value)) {
    throw checkpointError(`${field} 必须是非空的一行文字。`)
  }
  const text = value.trim()
  if ([...text].length > maxChars) {
    throw checkpointError(`${field} 最多 ${maxChars} 字符。`)
  }
  return text
}

function literalMarkdown(value) {
  return value.replace(/[\\`*_\[\]<>&]/gu, character => '\\' + character)
}

function formatSummary(previous, method, purpose) {
  return [`当前进度：${literalMarkdown(previous)}`, `下一步：${literalMarkdown(method)}`, `目的：${literalMarkdown(purpose)}`].join('\\' + '\n')
}

function makeCheckpoint(args, state) {
  const previous = oneLine(args.previous_result, 'previous_result', 40)
  const method = oneLine(args.next_method, 'next_method', 32)
  const purpose = oneLine(args.next_purpose, 'next_purpose', 24)
  if (!Array.isArray(args.evidence) || args.evidence.length === 0 || args.evidence.length > 8) {
    throw checkpointError('evidence 需要 1–8 条已记录的工具输出依据。')
  }
  const seqs = args.evidence.map(item => {
    const name = oneLine(item.tool_name, 'tool_name')
    if (typeof item.excerpt !== 'string' || item.excerpt.trim().length < 4) {
      throw checkpointError('excerpt 至少需要 4 个字符，须逐字引用工具结果。')
    }
    const result = state.results.findLast(r => r.name === name && r.text.includes(item.excerpt.trim()))
    if (!result) throw checkpointError(`找不到 ${name} 的结果依据。有效引用来自本轮最近 32 条工具结果。`)
    return result.seq
  })
  const summary = formatSummary(previous, method, purpose)
  const evidence_seqs = [...new Set(seqs)].sort((a, b) => a - b)
  // Preserve identities already stored with the original display labels.
  const identitySummary = summary.replace(/^当前进度/u, '上一小步').replace(/(\n)下一步/u, '$1下一小步')
  const digest = createHash('sha256').update(JSON.stringify([state.turn, state.boundary, identitySummary, evidence_seqs])).digest('hex').slice(0, 32)
  return { checkpoint_id: `substep-${digest}`, summary, evidence_seqs }
}

export function installCheckpoints(ctx) {
  ctx.sessionProjections.register({ key: KEY, stateVersion: 8, stateSchema, init: () => initial(), apply: fold })
  const stateOf = agent => ctx.sessionProjections.stateOf(agent.session, KEY)
  const visibility = new WeakMap()
  const reportSteps = new WeakMap()
  const answerDenials = new Set()
  const checkpointRequest = `已连续完成 ${MAX_SILENT_STEPS} 个有结果的工具步骤。若仍需继续工作，先引用已有结果，单独调用 substep_checkpoint 汇报进度；尝试失败后继续原任务。若工作已完成，直接给最终答复。`
  const plainProgressRequest = '若仍需继续工作，先根据已确认的情况简短说明当前进度、下一步和目的，随后继续。若工作已完成，直接给最终答复。'

  ctx.on('system-prompt/assemble', async (_, context, next) => {
    const assembly = await next()
    if (context.agent) {
      // DSH 0.3 captures the step's tools before assembly and no longer exposes tools.schemas().
      const tools = context.toolStep?.declarations ?? assembly.tools ??
        (context.toolSet && ctx.tools.schemas?.(context.agent, context.toolSet))
      visibility.set(context.agent, tools?.some(tool => tool.name === TOOL) ?? false)
    }
    return assembly
  })

  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    reportSteps.delete(signal)
    if (signal.aborted || decision.kind !== 'enter' || decision.messages.some(({ source }) =>
      source.kind === 'user' || (source.kind === SOURCE && source.trigger === 'answer'))) return decision
    const state = stateOf(agent)
    if (state.answerCorrections > 0) return decision
    if (state.pending || progressDue(state)) reportSteps.set(signal, { sessionId: agent.session?.id, state })
    if (!progressDue(state) || state.reminderSent || !visibility.get(agent)) return decision
    return { ...decision, messages: [...decision.messages, createUserMessage({
      content: [{ type: 'text', text: hasEvidence(state) ? checkpointRequest : plainProgressRequest }],
      source: { kind: SOURCE, form: 'notice', summary: '若仍需继续工作，请先汇报阶段进度。', trigger: 'progress' },
    })] }
  })

  ctx.on('llm/stream', function (request, next) {
    const step = reportSteps.get(request.signal)
    if (!step || step.sessionId !== request.sessionId || !isAgentLoopRequest(request)) return next()
    return reportBeforeTools(this, request, next(), step.state, {
      tool: TOOL,
      shown: (text, pending) => pending ? matchSummary(text, pending.summary) : summaryPattern.test(text),
      validate(args, results) {
        const method = oneLine(args.next_method, 'next_method', 32)
        if (isFinalResponse(method)) return
        if (results.length) return makeCheckpoint(args, { ...step.state, results }).summary
        return formatSummary(`已收到 ${step.state.silentSteps.length} 个工具步骤的结果。`, method,
          oneLine(args.next_purpose, 'next_purpose', 24))
      },
    })
  })

  ctx.systemPrompt.section({
    name: 'dsh-simple-answer:substep-checkpoints', order: 10310, interpolate: false,
    text: `取得可核实的阶段结果、准备切换目标或方法时，如果本轮可以直接调用 substep_checkpoint，先单独调用它尝试汇报进度。普通读取、同一目标下的连续操作或重试不逐次总结，任务结束时直接交付最终答案。
检查点三项各用一句。previous_result 最多 40 字符，next_method 最多 32 字符，next_purpose 最多 24 字符。evidence 须逐字引用本轮最近的工具结果，未完成的工作应如实标明。没有可引用的工具输出时，可直接简要汇报已核实的文字工作。
检查点只直接调用 substep_checkpoint。登记成功且进度仍适用时，先在普通助手消息中原样输出 summary 的三行「当前进度」「下一步」「目的」，保留换行和转义。校验失败或进度过时则继续原任务。已经汇报过的进度无需重复。完成后直接给最终答复。`,
  })

  ctx.tools.register(defineTool({
    name: TOOL,
    description: '将转入新的实质工作时先单独调用，用已有工具输出登记已核实的进度。参数填写原始纯文本。成功后在普通助手消息原样展示 summary。检查点失败或已经过时时，继续原任务。只剩答复时，直接交付最终答案。',
    parameters: {
      previous_result: { type: 'string', required: true, description: '最多40字符，一行一句说明当前已确认的进度，不列项目清单或逐项数值；未完成要明确说未完成。' },
      next_method: { type: 'string', required: true, description: '最多32字符，一行一句说明下一动作，不列操作清单。' },
      next_purpose: { type: 'string', required: true, description: '最多24字符，一行一句说明下一动作的目的。' },
      evidence: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
        tool_name: { type: 'string', required: true }, excerpt: { type: 'string', required: true, description: '最近工具输出中的逐字片段，至少 4 个字符。' },
      } } },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        checkpoint_id: { type: 'string', required: true }, summary: { type: 'string', required: true },
        duplicate: { type: 'boolean', required: true }, evidence_seqs: { type: 'array', items: { type: 'integer' }, required: true },
        summary_required: { type: 'boolean', required: true, description: '已登记、尚未展示的阶段总结。' },
        final_response: { type: 'boolean', required: true },
      } },
      render: (_, value) => [{ type: 'text', text: value.final_response
        ? '后续是交付答案，直接输出最终答复。'
        : value.summary_required
        ? `检查点 ${value.checkpoint_id} 已登记。若仍有后续工作且进度仍适用，先在普通助手消息原样展示以下三行，保留换行和转义，然后继续。只剩最终答复时直接作答。\n${value.summary}`
        : `已有检查点 ${value.checkpoint_id}。请继续原任务，完成后直接给最终答复。` }],
      presentationMeta: (_, value) => ({ kind: META, checkpoint_id: value.checkpoint_id, summary: value.summary, evidence_seqs: value.evidence_seqs, final_response: value.final_response }),
    },
    async execute(args, exec) {
      if (!exec.agent) throw checkpointError('检查点需要当前 Agent 的会话记录。')
      const state = stateOf(exec.agent)
      const checkpoint = makeCheckpoint(args, state)
      const final_response = isFinalResponse(args.next_method)
      const duplicate = state.checkpoints.some(c => c.checkpoint_id === checkpoint.checkpoint_id)
      return { ...checkpoint, ...(final_response ? { summary: '' } : {}), duplicate, final_response,
        summary_required: !final_response && (!duplicate || state.pending?.checkpoint_id === checkpoint.checkpoint_id) }
    },
  }))

  function rejection(exec) {
    if (!exec.agent) return
    const state = stateOf(exec.agent)
    let reason, code = DENIAL_CODE
    if (state.answerCorrections > 0) {
      reason = `[${ANSWER_CODE}] 本轮仅补写最终正文，禁止重新执行工具或登记检查点。请根据已有结果直接回答。`
      code = ANSWER_CODE
    } else if (exec.name === TOOL) {
      if (exec.parent) reason = '检查点只接受模型直接调用。'
      else if (state.assistantCalls.length !== 1 || !state.assistantCalls.some(c => c.id === exec.callId && c.name === TOOL)) {
        reason = '检查点需要单独调用。'
      }
      if (reason) reason = `${MARKER} ${reason} ${SKIP_CHECKPOINT}`
    }
    return reason ? { reason, info: { name: 'SubstepCheckpointError', code, reason } } : undefined
  }

  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next()
    if (decision.kind !== 'allow') return decision
    const denied = rejection(exec)
    if (!denied) return decision
    if (denied.info.code === ANSWER_CODE) answerDenials.add(exec.token)
    return { kind: 'deny', ...denied }
  })

  ctx.tools.guard(exec => {
    const denied = rejection(exec)
    if (denied?.info.code === ANSWER_CODE) answerDenials.add(exec.token)
    return denied?.reason
  })

  ctx.on('tools/result', exec => {
    if (answerDenials.delete(exec.token) && exec.agent) {
      exec.agent.cancel({ kind: 'hook', reason: `[${ANSWER_CODE}] 补答时仍尝试调用工具，已停止本轮以避免重复操作。尚未生成有效正文。` })
    }
  })

  ctx.on('agent/turn-stopping', ({ agent, signal }) => {
    if (signal.aborted) return
    const state = stateOf(agent)
    if (!state.invalidFinal) return
    if (state.answerCorrections > 0) {
      agent.cancel({ kind: 'hook', reason: `[${ANSWER_CODE}] 补答后仍未生成有效正文，已停止本轮。请重试或切换模型。` })
      return
    }
    agent.steer(createUserMessage({
      content: [{ type: 'text', text: `[${ANSWER_CODE}] 刚才的最终回复为空或只包含协议/闭合标签，尚未回答用户问题。请只根据已有信息补写一次可读的最终正文，不要重新执行工具、不要登记检查点，不输出控制标签、内部自我对话或草稿。若任务未完成，明确说明已完成部分、阻碍和影响，不得编造结果。` }],
      source: { kind: SOURCE, form: 'notice', summary: '最终正文缺失，请根据已有信息直接补答一次。', trigger: 'answer' },
    }))
  })
}
