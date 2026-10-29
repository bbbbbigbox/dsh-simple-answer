# DSH Substep Checkpoint Implementation Plan

> Execute inline with superpowers:executing-plans and test-driven-development.

**Goal:** 在真实阶段切换时，先显示简短三行总结，再执行下一阶段的工具。

**Architecture:** 保留现有独立风格提示词，新增 `substep_checkpoint` 工具。使用 DSH 的会话投影从已记录事件重建检查点状态、依据和消息顺序；工具门禁只拒绝已触发检查点后的违规执行，不猜测每次调用是否属于新阶段。总结由模型作为普通助手文本流式生成。

**Tech Stack:** JavaScript ESM, Cordis, DSH 0.2.1-rc.3, Zod, node:test.

**Scope:** 有工具结果依据的阶段检查点，以及总结先于后续执行的顺序约束。

## Global Constraints

- 用户已在本会话明确授权“开始实施”；继续执行，不重复进行设计确认。
- 当前桌面版确认为 `0.2.1-rc.3`；全局启动器 `0.1.5-rc.3` 不作为兼容性目标。
- 沿用当前已被桌面 Profile 链接的目录，使用 `codex/substep-checkpoint` 分支；不自动推送、发布或修改用户显示偏好。
- 不覆盖原生系统提示词、personaSuffix，不实现自定义折叠 UI，不读取或展示原始思考全文。
- 不删除用户原有文件；验证报告、预览和中间成果保留。

## Review Focus

- 同条助手消息把检查点与其他执行工具并列：整批拒绝，不能先执行其他工具。
- 文本在工具块之后才出现、只有工具卡片、旧总结或中断消息：均不能解锁。
- 重复检查点、插件重载和会话回放：不能重开已满足的门禁，也不能绕过未满足的门禁。
- 用户转向、下一回合和多会话：清除旧边界，彼此不串扰；插件自身纠正消息不冒充用户转向。
- 持续违规：限制自动纠正次数并结束当前回合，不无限注入或重试。

## Task 1: Real-runtime prototype and checkpoint protocol

**Files:** Create `checkpoint.js`, `test/checkpoint.test.js`; modify `index.js`, `test/plugin.test.js`, `package.json`, `pnpm-lock.yaml`.

**Interfaces:** `installCheckpoints(ctx)` registers the projection, tool and guard. Tool parameters: `previous_result`, `next_method`, `next_purpose`, `evidence: [{ tool_name, excerpt }]`. Success returns `checkpoint_id`, `summary`, `duplicate`; durable presentation metadata allows replay. Fields must be nonempty, summary fields single-line; evidence must match prior non-checkpoint tool output after the latest user boundary in this turn. This validates provenance, not truth of the model's interpretation.

- [x] Install exact target-version development runtime; add only production imports needed by the plugin to runtime dependencies.
- [x] Write tests against real Cordis, Tools, Session and SessionProjection services. First run must fail because the plugin has no checkpoint tool.
- [x] Implement registration, provenance checking, deterministic identity and replayable state. Avoid deprecated synchronous session event reads; use `sessionProjections.stateOf()`.
- [x] Run `pnpm test`; expect both existing style test and new protocol tests to pass.

## Task 2: Ordering, recovery and real Agent execution

**Files:** Extend `checkpoint.js`, `test/checkpoint.test.js`; create `test/agent-checkpoint.test.js` and shared test helpers if needed.

**Interfaces:** The pending checkpoint accepts only a later non-interrupted assistant message beginning with its three exact lines, before tool blocks. The checkpoint must be a standalone model-direct call. Guard failures return actionable instructions; after three invalid attempts the agent is canceled with a hook reason. A text-only ending gets at most one correction request; finishing the task without tools remains possible.

- [x] Write failing tests for same-message batches, missing/wrong/late summary, duplicate checkpoint, failed evidence, interrupted output, user steering, turn boundaries, reload and two sessions.
- [x] Implement a monotonic `tools.guard()` after the verified pre-execute policy stage so another plugin cannot allow a denied execution.
- [x] Test scripted streams through the actual DSH AgentLoop, not a mocked tool scheduler. Observe that summary text deltas and durable assistant text precede the next tool body; assert a forbidden batch never invokes its bodies.
- [x] Run `pnpm test`; expect all tests to pass with bounded recovery and no original style regressions.

## Task 3: Desktop regression and delivery

**Files:** Modify `README.md` and plugin version/files metadata; create `docs/verification/2026-10-29-substep-checkpoint.md`.

- [x] Update documentation: stage boundaries, exact three-line example, evidence interface, official collapse settings and limits (model-selected boundaries, pure text generation, no reasoning-stream requirement).
- [x] Inspect package contents with a package dry run; verify `checkpoint.js` and required runtime dependencies are included.
- [x] Reload the already-linked desktop plugin and run a new, harmless two-stage conversation. Inspect visible summary order and completed-turn folding without overriding preferences.
- [x] If desktop execution is blocked externally, document exact evidence and do not represent scripted Agent tests as real-model acceptance. (Desktop tests were available.)
- [x] Run final `pnpm test`, `git diff --check`, inspect changed files and independent code review. Preserve local changes for user review; no push or publication.

## Execution record

- Baseline: `pnpm test` passed, 1 test. Branch starts at `c8f7f82`; original `docs/` is untracked and preserved.
- API check: published `0.2.1-rc.3` AgentLoop settles `assistant/message` before tool execution; `tools.guard()` is a monotonic gate after `tools/pre-execute`. Tool success `value` is not durable, so replay must use tool-owned metadata.
- Task 1–2 complete: protocol tests first failed on the missing tool/guard, then passed. A real Agent stream regression exposed late text deltas hidden by final block order; fixed by reading only public text before the first tool stream chunk.
- Review fixes complete: regressions reproduce and cover call-ID reuse, unbounded pending/fulfilled duplicates, and error display rewriting. Result matching now uses the latest matching call within the same step; retry classification uses invocation/state facts, including recorded nested PTC denials. Duplicates explicitly state whether public summary is still required. `@deepseek-ai/dsh-llm` is a direct production dependency.
- Independent read-only review completed; its Important findings were fixed and the Minor duplicate instruction conflict was fixed with the same output-contract change. No deferred findings.
- Production package verified by packing, installing into an isolated temporary directory with `--omit=dev --ignore-scripts`, and importing the plugin successfully (24 production/peer packages installed).
- Desktop regression: session `session-validation-c1c27e2c`, DeepSeek-V4.1-Flash / High. Two turns completed: JSON parse → checkpoint → public summary → independent calculation (43); CSV parse → checkpoint → public summary → independent calculation (34). The second prompt did not remind the model to call a checkpoint.
- Ruling: preserve the user's existing compact/completion-collapse display preferences. The installed `0.2.1-rc.3` has no “collapsed replies: all” setting in its current UI; completed-turn intermediate replies fold with the process and remain available by expanding it. Document this compatibility limit instead of modifying upstream UI or user settings.
- Final visual repair: desktop screenshot showed soft line breaks collapsed and formula punctuation interpreted as Markdown. Return hard-break markers and escaped literal text; a failing formatting regression now passes. Third live turn tested a real formatting omission: the gate denied execution, the model corrected its public summary, and only then ran the calculation. Corrected summary renders as three separate lines with literal `a*b`.
- Final evidence: 23 tests pass; final package clean production install/import passes; desktop linked plugin is enabled. Verification record: `docs/verification/2026-10-29-substep-checkpoint.md`.
- Subsequent user instruction: update README and commit the implementation to the repository. README now includes the current version, install/reload steps, validation evidence, file map and 0.2.0 changes. Run the full test suite again before committing; publish the existing feature branch without merging or releasing a package.
