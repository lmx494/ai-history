/**
 * dsh-ai-history 客户端半边：/h 命令的可见反馈。
 *
 * /h 是后台生成命令，服务端立即返回一条 success 文本；但 DSH 的 chat 视图
 * 不激活“只有 command 节点、没有 conversation 节点”的空会话，命令卡片不可见。
 * 这里订阅客户端本地的 `command/executed` 事件，调用 DSH 原生
 * `conversation.input.for(scope).notify('info', text)`，在输入框上方显示
 * 持久的“AI 正在工作”状态。该通知在欢迎页(hero)和普通输入框(composer)都可见。
 *
 * 纪律：fail-open；只监听 h 命令；不修改会话、不触发模型。
 */
window.__ModuleLoader__.load({
  id: 'dsh-ai-history',
  factory: function () {
    var module = { exports: {} }
    var latest = null
    var hostCtx = null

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

    function apply(ctx) {
      hostCtx = ctx
      try {
        if (typeof ctx.on === 'function') {
          ctx.on('command/executed', function (sessionId, name, result) {
            if (name !== 'h') return
            var kind = result && result.kind === 'error' ? 'error' : 'success'
            var text = result && typeof result.text === 'string' && result.text
              ? result.text
              : (kind === 'error' ? 'ai-history /h 执行失败' : 'ai-history /h 已执行')
            latest = { sessionId: sessionId, kind: kind, text: text }
            var noticeText = kind === 'success'
              ? 'AI 正在工作：' + text
              : text
            notify(sessionId, 'info', noticeText)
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
