/**
 * dsh-ai-history 客户端半边：/h 命令的可见反馈。
 *
 * 原理：
 * - DSH 的 `command/executed` 是**浏览器本地事件**，只在命令 handler 返回时触发一次
 *   （服务端 ctx.emit('command/executed') 不会跨端到浏览器）。
 * - 因此 /h 后台生成完成后，服务端通过 `session.append('ai-history/interpret-status', data)`
 *   写入一条 log-only 会话事件（不进模型上下文），由宿主实时流式推送到客户端的
 *   `binding.eventSource`。
 * - 这里同时监听两条链路，并用去重键保证「开始」与「完成/失败」各只弹一次：
 *     1) `command/executed`：立即显示“AI 正在工作”（并顺手挂上 eventSource 订阅）；
 *     2) `eventSource` 中的 `ai-history/interpret-status`：stage=started / completed 更新状态。
 * - 通知复用 DSH 原生 `conversation.input.for(scope).notify('info', text)`，在输入框上方
 *   持久展示（欢迎页 hero 与普通输入框 composer 均可见）。
 *
 * 纪律：fail-open；只监听 h 命令与 ai-history 自有事件；不修改会话、不触发模型。
 */
window.__ModuleLoader__.load({
  id: 'dsh-ai-history',
  factory: function () {
    var module = { exports: {} }
    var STATUS_EVENT = 'ai-history/interpret-status'
    var latest = null
    var hostCtx = null
    var lastSeqBySession = Object.create(null)
    var subscribedSourceBySession = Object.create(null)
    var disposers = []
    var notifiedKeys = Object.create(null)
    var notifiedOrder = []

    function sessionsService() {
      try {
        if (hostCtx) {
          if (hostCtx.sessions) return hostCtx.sessions
          if (typeof hostCtx.get === 'function') {
            var s = hostCtx.get('sessions')
            if (s) return s
          }
        }
      } catch (e) { /* fail-open */ }
      return null
    }

    function notify(sessionId, level, text) {
      try {
        var sessions = sessionsService()
        if (!sessions || typeof sessions.scope !== 'function') return false
        var actx = sessions.scope(sessionId)
        if (!actx) return false
        var conversation = typeof actx.get === 'function'
          ? actx.get('conversation')
          : actx.conversation
        if (!conversation || !conversation.input || typeof conversation.input.for !== 'function') return false
        var machine = conversation.input.for(actx)
        if (!machine || typeof machine.notify !== 'function') return false
        machine.notify(level, text)
        return true
      } catch (e) {
        return false
      }
    }

    // 同一通知键只弹一次（用于合并 command/executed 与 session 事件两条路径），并限制容量。
    function claimNotice(key) {
      if (notifiedKeys[key]) return false
      notifiedKeys[key] = true
      notifiedOrder.push(key)
      if (notifiedOrder.length > 500) {
        var oldest = notifiedOrder.shift()
        delete notifiedKeys[oldest]
      }
      return true
    }

    function emitStatusNotice(sessionId, data) {
      var stage = data && data.stage
      var kind = data && data.kind === 'error' ? 'error' : 'success'
      var text = data && typeof data.text === 'string' && data.text
        ? data.text
        : (kind === 'error' ? 'ai-history /h 执行失败' : 'ai-history /h 已执行')
      latest = { sessionId: sessionId, kind: kind, text: text }

      var key
      var noticeText
      if (stage === 'completed') {
        key = 'done|' + kind + '|' + text
        noticeText = kind === 'error' ? '写入失败：' + text : '写入完成：' + text
      } else if (kind === 'error') {
        key = 'err|' + text
        noticeText = text
      } else if (
        stage === 'started' ||
        text.indexOf('已开始后台生成') !== -1 ||
        text.indexOf('已把任务交给当前会话的执行 AI') !== -1
      ) {
        key = 'start|' + text
        noticeText = 'AI 正在工作：' + text
      } else {
        // 非后台路径（如裸 /h 生成会话实录）同步返回时直接提示已完成
        key = 'done|success|' + text
        noticeText = 'ai-history 已完成：\n' + text
      }
      if (!claimNotice(key)) return
      notify(sessionId, 'info', noticeText)
    }

    function maxSeqOf(win) {
      var max = -1
      if (!win || !Array.isArray(win.entries)) return max
      for (var i = 0; i < win.entries.length; i++) {
        var ev = win.entries[i] && win.entries[i].event
        if (ev && typeof ev.seq === 'number' && ev.seq > max) max = ev.seq
      }
      return max
    }

    function handleWindow(sessionId, win) {
      if (!win) return
      var change = win.change
      var list = change && (change.kind === 'append' || change.kind === 'replace')
        ? change.entries
        : win.entries
      if (!Array.isArray(list) || list.length === 0) return
      var prevSeq = typeof lastSeqBySession[sessionId] === 'number' ? lastSeqBySession[sessionId] : -1
      var maxSeq = prevSeq
      var pending = []
      for (var i = 0; i < list.length; i++) {
        var ev = list[i] && list[i].event
        if (!ev || typeof ev.seq !== 'number' || ev.seq <= prevSeq) continue
        if (ev.seq > maxSeq) maxSeq = ev.seq
        if (ev.type === STATUS_EVENT) pending.push(ev.data || {})
      }
      lastSeqBySession[sessionId] = maxSeq
      for (var j = 0; j < pending.length; j++) {
        emitStatusNotice(sessionId, pending[j])
      }
    }

    function resolveEventSource(sessions, sessionId) {
      var binding = null
      try {
        if (typeof sessions.binding === 'function') binding = sessions.binding(sessionId)
        else if (typeof sessions.get === 'function') binding = sessions.get(sessionId)
      } catch (e) { binding = null }
      if (binding) {
        if (binding.eventSource) return binding.eventSource
        if (binding.session && binding.session.eventSource) return binding.session.eventSource
      }
      try {
        var actx = typeof sessions.scope === 'function' ? sessions.scope(sessionId) : null
        if (actx) {
          if (actx.eventSource) return actx.eventSource
          if (actx.session && actx.session.eventSource) return actx.session.eventSource
        }
      } catch (e) { /* fail-open */ }
      return null
    }

    function ensureSessionSubscription(sessionId) {
      try {
        var sessions = sessionsService()
        if (!sessions || !sessionId) return false
        var source = resolveEventSource(sessions, sessionId)
        if (!source || typeof source.subscribe !== 'function' || typeof source.getSnapshot !== 'function') return false
        if (subscribedSourceBySession[sessionId] === source) return true
        // 初次挂载（或换代重挂）以当前窗口最大 seq 为水位，避免把历史完成事件当成新通知重放。
        lastSeqBySession[sessionId] = maxSeqOf(source.getSnapshot())
        var unsub = source.subscribe(function () {
          try {
            handleWindow(sessionId, source.getSnapshot())
          } catch (e) { /* fail-open */ }
        })
        subscribedSourceBySession[sessionId] = source
        if (typeof unsub === 'function') disposers.push(unsub)
        return true
      } catch (e) {
        return false
      }
    }

    function apply(ctx) {
      hostCtx = ctx
      try {
        if (typeof ctx.effect === 'function') {
          ctx.effect(function () {
            return function () {
              for (var i = 0; i < disposers.length; i++) {
                try { disposers[i]() } catch (e) { /* ignore */ }
              }
              disposers = []
            }
          }, 'ai-history: interpret status subscriptions')
        }
      } catch (e) { /* fail-open */ }
      try {
        if (typeof ctx.on === 'function') {
          ctx.on('command/executed', function (sessionId, name, result) {
            if (name !== 'h') return
            ensureSessionSubscription(sessionId)
            emitStatusNotice(sessionId, {
              kind: result && result.kind === 'error' ? 'error' : 'success',
              text: result && typeof result.text === 'string' ? result.text : undefined,
              stage: result && result.stage,
            })
          })
        }
      } catch (e) { /* fail-open */ }
    }

    module.exports = {
      inject: ['sessions'],
      apply: apply,
      __test: {
        latest: function () { return latest },
      },
    }
    return module.exports
  },
})
