import { createHash } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'

const TOOL = 'substep_checkpoint'
// Keep persisted identifiers stable so sessions created before the package rename still replay.
const KEY = 'dsh-concise-replies:checkpoints'
const MARKER = '[SUBSTEP_CHECKPOINT]'
const META = 'dsh-concise-replies/checkpoint/v1'
const SOURCE = 'dsh-concise-replies'
const MAX_SILENT_STEPS = 3
const DENIAL_CODE = 'SUBSTEP_CHECKPOINT_DENIED'
const SUMMARY_CODE = 'SUBSTEP_SUMMARY_REQUIRED'
const ANSWER_CODE = 'FINAL_ANSWER_REQUIRED'
const textOf = content => content.filter(b => b.type === 'text').map(b => b.text).join('')
const callSchema = z.object({ id: z.string(), name: z.string() })
const checkpointSchema = z.object({
  checkpoint_id: z.string(), summary: z.string(), evidence_seqs: z.array(z.number().int()),
})
const stateSchema = z.object({
  turn: z.number(), boundary: z.number(),
  last: z.object({ seq: z.number(), step: z.number(), calls: z.array(callSchema) }).nullable(),
  calls: z.array(callSchema.extend({ step: z.number() })),
  results: z.array(z.object({ seq: z.number(), name: z.string(), text: z.string(), isError: z.boolean() })),
  checkpoints: z.array(checkpointSchema),
  pending: checkpointSchema.nullable(), failures: z.number(), lastFailureStep: z.number().nullable(), stopCorrections: z.number(),
  silentSteps: z.array(z.number()), reminderSent: z.boolean(),
  resume: z.object({ summary: z.string(), reminded: z.boolean() }).nullable(),
  lastSummarySeq: z.number(),
  invalidFinal: z.boolean(), answerCorrections: z.number(),
})

function initial(turn = 0, boundary = -1) {
  return { turn, boundary, last: null, calls: [], results: [], checkpoints: [], pending: null,
    failures: 0, lastFailureStep: null, stopCorrections: 0, silentSteps: [], reminderSent: false, resume: null, lastSummarySeq: -1,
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
// Drain the batch which reached the cap; pause only a later model step.
const toolsNeedProgress = state => progressDue(state) && hasEvidence(state) && !state.silentSteps.includes(state.last?.step)

function failedStep(state, step) {
  return state.lastFailureStep === step ? state : { ...state, failures: state.failures + 1, lastFailureStep: step }
}

function isCheckpointFailure(name, isError, text, error) {
  return isError && (name === TOOL || error?.code === DENIAL_CODE || error?.code === SUMMARY_CODE ||
    text.startsWith(`Error: ${MARKER}`) || text.startsWith(MARKER))
}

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

const currentLabels = summary => summary.replace(/^上一(?:小)?步/u, '当前进度').replace(/(\n)下一小步/u, '$1下一步')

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
  if (incomplete(actual[1]) !== incomplete(reference[1])) return
  return { length: actual[0].length }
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
      if (data.source.trigger === 'resume') return state.resume
        ? { ...state, resume: { ...state.resume, reminded: true } } : state
      return { ...state, stopCorrections: state.stopCorrections + 1 }
    }
    return state
  }
  if (type === 'assistant/message') {
    const content = data.message.content
    const prefix = publicPrefix(data)
    const expected = state.pending?.summary
    const displayed = !data.interrupted && expected ? matchSummary(prefix, expected) : undefined
    const satisfied = !!displayed
    const resumedSummary = !data.interrupted && state.resume ? matchSummary(prefix, state.resume.summary) : undefined
    const finalText = !data.interrupted && prefix && state.resume && (satisfied
      ? prefix.slice(displayed.length).trim().length > 0
      : !state.pending && (!resumedSummary || prefix.slice(resumedSummary.length).trim().length > 0))
    return {
      ...state,
      last: { seq, step: data.step, calls: content.filter(b => b.type === 'tool-call').map(b => ({ id: b.id, name: b.name })) },
      invalidFinal: !data.interrupted && unusableAnswer(content),
      ...(satisfied ? { pending: null, failures: 0, lastFailureStep: null, silentSteps: [], reminderSent: false, lastSummarySeq: seq } : {}),
      ...(finalText ? { resume: null } : {}),
    }
  }
  if (type === 'tool/call') return { ...state, calls: [...state.calls, { id: data.callId, name: data.name, step: data.step }] }
  if (type === 'tool/ptc-dispatch' && isCheckpointFailure(data.name, data.isError, textOf(data.content), data.error)) return { ...state, failures: state.failures + 1 }
  if (type !== 'tool/result') return state
  const call = state.calls.findLast(c => c.id === data.message.toolCallId && c.step === data.step)
  if (!call) return state
  const text = textOf(data.message.content)
  if (isCheckpointFailure(call.name, data.message.isError, text, data.error)) {
    const failed = failedStep(state, data.step)
    const blockedWork = call.name !== TOOL && state.pending && (data.error?.code === SUMMARY_CODE || text.includes('尚未显示阶段总结'))
    return blockedWork ? { ...failed, resume: state.resume ?? { summary: state.pending.summary, reminded: false } } : failed
  }
  if (call.name === TOOL) {
    if (data.message.isError || data.meta?.kind !== META) return state
    const parsed = checkpointSchema.safeParse(data.meta)
    if (!parsed.success) return state
    if (state.checkpoints.some(c => c.checkpoint_id === parsed.data.checkpoint_id)) {
      const failed = failedStep(state, data.step)
      return data.meta.final_response ? { ...failed, pending: null, resume: null, reminderSent: true } : failed
    }
    if (data.meta.final_response) return { ...state, pending: null, resume: null, reminderSent: true,
      checkpoints: [...state.checkpoints, parsed.data], failures: 0, lastFailureStep: null }
    return { ...state, pending: parsed.data, checkpoints: [...state.checkpoints, parsed.data], failures: 0, lastFailureStep: null }
  }
  return { ...state, failures: 0, lastFailureStep: null, resume: null,
    silentSteps: state.silentSteps.includes(data.step) ? state.silentSteps : [...state.silentSteps, data.step].slice(-MAX_SILENT_STEPS),
    results: [...state.results, { seq, name: call.name, text, isError: !!data.message.isError }].slice(-32) }
}

function oneLine(value, field, maxChars = Infinity) {
  if (typeof value !== 'string' || !value.trim() || /[\r\n\u2028\u2029]/u.test(value)) {
    throw new Error(`${MARKER} ${field} 必须是非空的一行文字。`)
  }
  const text = value.trim()
  if ([...text].length > maxChars) {
    throw new Error(`${MARKER} ${field} 最多 ${maxChars} 字符。请压缩成一句阶段结论；省去项目清单、逐项数值和过程细节，必要细节留到最终回答。不要向用户输出本次过长草稿。`)
  }
  return text
}

function literalMarkdown(value) {
  return value.replace(/[\\`*_\[\]<>&]/gu, character => '\\' + character)
}

function makeCheckpoint(args, state) {
  const previous = oneLine(args.previous_result, 'previous_result', 40)
  const method = oneLine(args.next_method, 'next_method', 32)
  const purpose = oneLine(args.next_purpose, 'next_purpose', 24)
  if (!Array.isArray(args.evidence) || args.evidence.length === 0 || args.evidence.length > 8) {
    throw new Error(`${MARKER} evidence 需要 1–8 条已记录的工具输出依据。`)
  }
  const seqs = args.evidence.map(item => {
    const name = oneLine(item.tool_name, 'tool_name')
    if (typeof item.excerpt !== 'string' || item.excerpt.trim().length < 4) {
      throw new Error(`${MARKER} excerpt 至少需要 4 个非空白字符，请逐字引用工具结果。`)
    }
    const result = state.results.findLast(r => r.name === name && r.text.includes(item.excerpt.trim()))
    if (!result) throw new Error(`${MARKER} 找不到 ${name} 的结果依据；请引用本轮最近 32 条工具结果中的原文，不能引用计划或检查点卡片。`)
    return result.seq
  })
  const summary = [`当前进度：${literalMarkdown(previous)}`, `下一步：${literalMarkdown(method)}`, `目的：${literalMarkdown(purpose)}`].join('\\' + '\n')
  const evidence_seqs = [...new Set(seqs)].sort((a, b) => a - b)
  // Preserve identities already stored with the original display labels.
  const identitySummary = summary.replace(/^当前进度/u, '上一小步').replace(/(\n)下一步/u, '$1下一小步')
  const digest = createHash('sha256').update(JSON.stringify([state.turn, state.boundary, identitySummary, evidence_seqs])).digest('hex').slice(0, 32)
  return { checkpoint_id: `substep-${digest}`, summary, evidence_seqs }
}

export function installCheckpoints(ctx) {
  ctx.sessionProjections.register({ key: KEY, stateVersion: 6, stateSchema, init: () => initial(), apply: fold })
  const stateOf = agent => ctx.sessionProjections.stateOf(agent.session, KEY)
  const visibility = new WeakMap()
  const denials = new Map()
  const liveFailures = new WeakMap()
  const correction = state => `${MARKER} 尚未显示阶段总结。下一条助手消息须先逐行输出以下普通文本，再调用执行工具；不要再次登记检查点：\n${currentLabels(state.pending.summary)}`
  const checkpointRequest = `${MARKER} 已连续完成 ${MAX_SILENT_STEPS} 个有结果的工具步骤，仍没有阶段进度总结。若任务已完成，直接给最终结果；若还需继续工具工作，先单独调用 substep_checkpoint，依据最近已有的工具结果登记已完成/未完成的进展，再原样输出返回的三行总结，然后才继续。不要额外执行工具来凑依据，不要再次省略检查点。`
  const plainProgressRequest = '连续工具工作尚无进度总结，但最近结果没有足够的可引用文字。若任务已完成，直接给最终结果；若还需继续，先在普通回复中简短说明当前进度、下一步和目的。不要编造依据或额外调用工具来凑检查点。'
  const canCheckpoint = agent => ctx.tools.schemas(agent).some(tool => tool.name === TOOL) &&
    (visibility.get(agent) ?? (agent.session.requestHeader()?.tools.some(tool => tool.name === TOOL) ?? true))

  ctx.on('system-prompt/assemble', async (_, context, next) => {
    const assembly = await next()
    if (context.agent) {
      // Newer DSH adds tools only after this hook; use its admitted step set.
      const tools = assembly.tools ?? (context.toolSet ? ctx.tools.schemas(context.agent, context.toolSet) : [])
      visibility.set(context.agent, tools.some(tool => tool.name === TOOL))
    }
    return assembly
  })

  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    if (signal.aborted || decision.kind !== 'enter' || decision.messages.some(message => message.source.kind === 'user')) return decision
    const state = stateOf(agent)
    if (!progressDue(state) || state.reminderSent || !canCheckpoint(agent)) return decision
    return { ...decision, messages: [...decision.messages, createUserMessage({
      content: [{ type: 'text', text: hasEvidence(state) ? checkpointRequest : plainProgressRequest }],
      source: { kind: SOURCE, form: 'notice', summary: '连续工具工作尚无阶段总结，请先补上进度再继续。', trigger: 'progress' },
    })] }
  })

  ctx.systemPrompt.section({
    name: 'dsh-simple-answer:substep-checkpoints', order: 10310, interpolate: false,
    text: `按任务实际推进识别阶段：取得可核实的阶段结果、准备转入不同目标或方法时，先单独调用 substep_checkpoint 登记转段。普通读取、同一目标下的连续操作或重试不逐次总结；尚无可核实结果时不造总结，任务结束直接给最终结果。整理答案、汇总结论和交付结果不算下一步，不为这些动作登记检查点或再写三项总结。不要为了检查点额外调用工具。\n检查点三项各用一句：previous_result 最多40字符，next_method 最多32字符，next_purpose 最多24字符；三项只交代阶段结论、下一动作及目的，不罗列项目名、star数、文件名或操作经过。示例：当前进度「已核实主要竞品，少量项目仍待补查。」；下一步「补查剩余项目的状态。」；目的「形成可靠的同类项目清单。」。evidence 从本轮最近的工具结果逐字引用，失败必须明确未完成。它只能核对引用来源，不能替你证明任务成功。没有可引用的工具输出时，不虚构依据，直接用同样简短的三行格式总结已确认的文字工作。\n检查点必须作为模型直接调用的唯一工具，不要与下一阶段的执行工具并列，不要嵌入 run_code。返回后，下一条普通助手消息先原样流式输出 summary 的三行「当前进度：…」「下一步：…」「目的：…」，不再扩写，然后才能调用下一阶段工具；工具卡片不算总结。下一阶段确有新的文字工作时也先写总结再写内容；仅给最终答复时不登记检查点；即使误登记，发现不再有实际工作时也直接给最终答案，不把三项总结拼到正文。重复登记得到同一检查点时，不重复已经显示的总结。\n用户改变目标时重新判断边界和授权；中断或检查点失败只报告已确认的进展，不声称下一阶段已执行。缺少总结被拦截后，按提示补写再继续；不要重复调用失败工具。只总结可核实工作，不引用、输出或宣称取得未提供的原始思考流。`,
  })

  ctx.tools.register(defineTool({
    name: TOOL,
    description: '在取得可核实的阶段结果、准备切换目标或方法且仍有实质工作时登记检查点。整理最终答案不算新阶段，直接回答即可；误登记的明确答案交付会返回 final_response=true，此时不要输出三项。各字段用原始纯文本，不加 Markdown 转义。必须单独调用，不与其他工具并列；返回后先在普通助手消息中原样输出 summary，保留转义及行尾反斜杠换行，再执行下一阶段。不是每次读文件或重试都调用。依据为已有工具输出，不是原始思考。',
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
        summary_required: { type: 'boolean', required: true },
        final_response: { type: 'boolean', required: true },
      } },
      render: (_, value) => [{ type: 'text', text: value.final_response
        ? '后续只有交付答案，直接输出最终答复；不要输出当前进度、下一步和目的，不要再次登记检查点，也不要把三项总结放进最终正文。'
        : value.summary_required
        ? `检查点 ${value.checkpoint_id}${value.duplicate ? '（已登记，请勿重复调用）' : ' 已登记'}。工具卡片不算总结；下一条普通助手消息先原样输出（保留行尾反斜杠换行及文字转义，以便三项分行显示）：\n${value.summary}\n输出后再执行下一步；若用户改变目标则重新判断。`
        : `检查点 ${value.checkpoint_id} 已登记且总结已显示，无须重复总结或再次登记。按当前任务继续，结束时直接给最终结果。` }],
      presentationMeta: (_, value) => ({ kind: META, checkpoint_id: value.checkpoint_id, summary: value.summary, evidence_seqs: value.evidence_seqs, final_response: value.final_response }),
    },
    async execute(args, exec) {
      if (!exec.agent) throw new Error(`${MARKER} 检查点需要当前 Agent 的会话记录。`)
      const state = stateOf(exec.agent)
      const checkpoint = makeCheckpoint(args, state)
      const final_response = isFinalResponse(args.next_method)
      if (!final_response && state.pending && state.pending.checkpoint_id !== checkpoint.checkpoint_id) throw new Error(correction(state))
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
    } else if (exec.name === TOOL && exec.parent) reason = `${MARKER} 检查点必须作为模型直接调用的独立工具，不能嵌入 run_code 或其他工具。`
    else if (state.last?.calls.some(c => c.name === TOOL) && state.last.calls.length !== 1) {
      reason = `${MARKER} 检查点不能与任何其他工具在同一条助手消息中并列；本批执行已拦截。请下一条仅调用 ${TOOL}。`
    } else if (exec.name === TOOL && !state.last?.calls.some(c => c.id === exec.callId && c.name === TOOL)) {
      reason = `${MARKER} 检查点必须有对应的独立助手工具调用。`
    } else if (state.pending && exec.name !== TOOL) { reason = correction(state); code = SUMMARY_CODE }
    else if (exec.name !== TOOL && toolsNeedProgress(state) && canCheckpoint(exec.agent)) reason = checkpointRequest
    return reason ? { reason, info: { name: 'SubstepCheckpointError', code, reason } } : undefined
  }

  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next()
    if (decision.kind !== 'allow') return decision
    const denied = rejection(exec)
    if (!denied) return decision
    denials.set(exec.token, denied)
    return { kind: 'deny', ...denied }
  })

  ctx.tools.guard(exec => {
    const denied = rejection(exec)
    if (denied) denials.set(exec.token, denied)
    return denied?.reason
  })

  ctx.on('tools/result', (exec, result) => {
    const denied = denials.get(exec.token)
    denials.delete(exec.token)
    if (!exec.agent) return
    if (denied?.info.code === ANSWER_CODE) {
      exec.agent.cancel({ kind: 'hook', reason: `[${ANSWER_CODE}] 补答时仍尝试调用工具，已停止本轮以避免重复操作；尚未生成有效正文。` })
      return
    }
    const state = stateOf(exec.agent)
    const duplicate = exec.name === TOOL && !result.isError && result.value.duplicate
    const failure = result.isError && (exec.name === TOOL || denied)
    if (!failure && !duplicate) { liveFailures.delete(exec.agent.session); return }
    const saved = liveFailures.get(exec.agent.session)
    const previous = saved?.turn === state.turn && saved.boundary === state.boundary && saved.lastSummarySeq === state.lastSummarySeq
      ? saved : { turn: state.turn, boundary: state.boundary, failures: state.failures, step: state.lastFailureStep }
    const newAttempt = exec.parent !== undefined || previous.step !== state.last?.step
    const failures = previous.failures + (newAttempt ? 1 : 0)
    liveFailures.set(exec.agent.session, { turn: state.turn, boundary: state.boundary, lastSummarySeq: state.lastSummarySeq, failures, step: state.last?.step })
    if (failures >= 3) {
      exec.agent.cancel({ kind: 'hook', reason: `${MARKER} 连续三次检查点调用、重复登记或顺序校验未推进任务，已停止本轮。` })
    }
  })

  ctx.on('agent/turn-stopping', ({ agent, signal }) => {
    if (signal.aborted) return
    const state = stateOf(agent)
    if (!state.pending && !state.resume && state.invalidFinal) {
      if (state.answerCorrections > 0) {
        agent.cancel({ kind: 'hook', reason: `[${ANSWER_CODE}] 补答后仍未生成有效正文，已停止本轮。请重试或切换模型。` })
        return
      }
      agent.steer(createUserMessage({
        content: [{ type: 'text', text: `[${ANSWER_CODE}] 刚才的最终回复为空或只包含协议/闭合标签，尚未回答用户问题。请只根据已有信息补写一次可读的最终正文，不要重新执行工具、不要登记检查点，不输出控制标签、内部自我对话或草稿。若任务未完成，明确说明已完成部分、阻碍和影响，不得编造结果。` }],
        source: { kind: SOURCE, form: 'notice', summary: '最终正文缺失，请根据已有信息直接补答一次。', trigger: 'answer' },
      }))
      return
    }
    if (!state.pending) {
      if (!state.resume) return
      if (state.resume.reminded) {
        agent.cancel({ kind: 'hook', reason: `${MARKER} 已补总结但仍未继续被拦截的原任务，已停止本轮。` })
        return
      }
      agent.steer(createUserMessage({
        content: [{ type: 'text', text: '阶段总结已显示，但刚才被拦截的后续工作尚未完成。请继续原任务，不要再次只输出总结；若任务已结束或无法继续，请给出明确的最终结果或未完成原因。' }],
        source: { kind: SOURCE, form: 'notice', summary: '请继续刚才被拦截的原任务，阶段总结不代表任务完成。', trigger: 'resume' },
      }))
      return
    }
    if (state.stopCorrections > 0) {
      agent.cancel({ kind: 'hook', reason: `${MARKER} 纠正后仍未输出阶段总结，已停止本轮；下一阶段未执行。` })
      return
    }
    agent.steer(createUserMessage({
      content: [{ type: 'text', text: correction(state) }],
      source: { kind: SOURCE, form: 'notice', summary: '请先输出阶段总结，再继续或如实说明任务已结束。' },
    }))
  })
}
