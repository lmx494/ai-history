/**
 * dsh-ai-history 客户端半边：/h 命令的可见反馈。
 *
 * 原理：
 * - DSH 的 `command/executed` 是**浏览器本地事件**，只在命令 handler 返回时触发一次
 *   （服务端 ctx.emit('command/executed') 不会跨端到浏览器）。
 * - /h 后台生成完成后，服务端把进度状态写进**进程内内存**（不写 session 日志——
 *   自定义会话事件类型会让 harness 拒绝恢复该会话日志，导致该会话永远打不开/新建失败），
 *   客户端在 `/h` 发起后轮询 `GET /ai-history/status?session=<id>[&since=<seq>]` 获取
 *   started/completed 状态。
 * - 通知复用 DSH 原生 `conversation.input.for(scope).notify('info', text)`，在输入框上方
 *   持久展示（欢迎页 hero 与普通输入框 composer 均可见）。
 *
 * 纪律：fail-open；只监听 h 命令、只轮询 ai-history 自有只读状态接口；不修改会话、不触发模型。
 */
window.__ModuleLoader__.load({
  id: 'dsh-ai-history',
  factory: function () {
    var module = { exports: {} }
    var STATUS_API = '/ai-history/status'
    var POLL_INTERVAL_MS = 1500
    var POLL_MAX_MS = 50 * 60 * 1000
    var latest = null
    var hostCtx = null
    var pollBySession = Object.create(null)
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

    // 同一通知键只弹一次（用于合并 command/executed 与轮询状态两条路径），并限制容量。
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

    /* ------------------------------------------------- 状态轮询（/ai-history/status） */

    function stopPolling(sessionId) {
      var st = pollBySession[sessionId]
      if (!st) return
      delete pollBySession[sessionId]
      if (st.timer && typeof clearTimeout === 'function') {
        try { clearTimeout(st.timer) } catch (e) { /* fail-open */ }
      }
    }

    function schedulePoll(sessionId, st) {
      if (pollBySession[sessionId] !== st) return
      if (typeof setTimeout !== 'function') return
      st.timer = setTimeout(function () { pollOnce(sessionId) }, POLL_INTERVAL_MS)
    }

    function fetchStatus(sessionId, cursor) {
      var url = STATUS_API + '?session=' + encodeURIComponent(sessionId)
      if (typeof cursor === 'number') url += '&since=' + cursor
      if (typeof fetch !== 'function') return null
      try {
        return fetch(url, { headers: { accept: 'application/json' } })
      } catch (e) {
        return null
      }
    }

    function pollOnce(sessionId) {
      var st = pollBySession[sessionId]
      if (!st) return
      if (Date.now() - st.startedAt > POLL_MAX_MS) {
        stopPolling(sessionId)
        return
      }
      var pending = fetchStatus(sessionId, st.cursor)
      if (!pending || typeof pending.then !== 'function') {
        stopPolling(sessionId)
        return
      }
      pending
        .then(function (res) {
          if (!res || typeof res.json !== 'function') return null
          if (res.ok === false) return null
          return res.json()
        })
        .then(function (body) {
          if (pollBySession[sessionId] !== st) return
          if (!body || body.ok === false) {
            stopPolling(sessionId)
            return
          }
          if (typeof body.nextSeq === 'number') st.cursor = body.nextSeq
          var items = Array.isArray(body.items) ? body.items : []
          var done = false
          for (var i = 0; i < items.length; i++) {
            var it = items[i] || {}
            emitStatusNotice(sessionId, it)
            if (it.stage === 'completed') done = true
          }
          if (done) {
            stopPolling(sessionId)
            return
          }
          schedulePoll(sessionId, st)
        })
        .catch(function () {
          stopPolling(sessionId)
        })
    }

    function ensurePolling(sessionId) {
      if (!sessionId || pollBySession[sessionId]) return
      var st = { cursor: null, timer: null, startedAt: Date.now() }
      pollBySession[sessionId] = st
      pollOnce(sessionId)
    }

    function apply(ctx) {
      hostCtx = ctx
      try {
        if (typeof ctx.effect === 'function') {
          ctx.effect(function () {
            return function () {
              var ids = Object.keys(pollBySession)
              for (var i = 0; i < ids.length; i++) {
                try { stopPolling(ids[i]) } catch (e) { /* ignore */ }
              }
            }
          }, 'ai-history: interpret status polling')
        }
      } catch (e) { /* fail-open */ }
      try {
        if (typeof ctx.on === 'function') {
          ctx.on('command/executed', function (sessionId, name, result) {
            if (name !== 'h') return
            var text = result && typeof result.text === 'string' ? result.text : ''
            emitStatusNotice(sessionId, {
              kind: result && result.kind === 'error' ? 'error' : 'success',
              text: text || undefined,
              stage: result && result.stage,
            })
            // 只有后台任务（事后解读/任务模式）才需要继续轮询完成状态；同步返回/报错不轮询。
            var isBackground = result && result.kind !== 'error' && (
              text.indexOf('已开始后台生成') !== -1 ||
              text.indexOf('已把任务交给当前会话的执行 AI') !== -1
            )
            if (isBackground) ensurePolling(sessionId)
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
