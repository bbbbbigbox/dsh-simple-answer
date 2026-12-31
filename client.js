// DSH loads this entry only in the browser. No session events are rewritten.
window.__ModuleLoader__.load({
  id: 'dsh-simple-answer',
  factory() {
    const kind = 'dsh-simple-answer:input'

    function projectInput(node) {
      if (node?.visibility !== 'visible' || node.groupTree !== 'input') return node
      if (node.kind !== 'steering' && node.kind !== 'user') return node
      const turn = node.location?.turn
      if (turn?.status !== 'closed' || turn.end?.data?.reason?.kind !== 'completed') return node

      const process = turn.data?.get?.('turn-process')
      if (process?.controlAnchorSeq == null || process.answerAnchorSeq == null) return node
      if (!(node.anchorSeq > process.controlAnchorSeq && node.anchorSeq < process.answerAnchorSeq)) return node

      // A turn-local input pins the whole process open. Keep it in the same
      // transcript position as a session input so Chat can still match its RPC
      // against the pending bubble, even on an answer completed in one frame.
      return { ...node, location: { kind: 'session' } }
    }

    function apply(ctx) {
      const { events, groups } = ctx.uiConversation
      if (!groups || typeof events?.forEvent !== 'function' ||
        typeof events.entries !== 'function' || typeof events.register !== 'function') return
      const input = events.entries().find(entry => entry.target === 'chat' && entry.kind === 'input-message')
      if (typeof input?.buildViewNode !== 'function' || typeof input.match !== 'function') return

      events.register({
        ...input,
        kind,
        match: {
          'user/message'(event) {
            if (event.data.source?.kind !== 'user') return null
            const match = input.match(event)
            if (!match || match.exclusive) return null
            // An exclusive match suppresses other Chat handlers for this event.
            // Leave specialized messages to any other interested renderer.
            for (const route of events.forEvent(event.type)) {
              const other = route.definition
              if (other.target !== 'chat' || other.kind === kind || other.kind === input.kind) continue
              if (route.match(event)) return null
            }
            return { ...match, exclusive: true }
          },
        },
        buildViewNode: context => projectInput(input.buildViewNode(context)),
      })
    }

    return { inject: ['uiConversation'], apply }
  },
});
