/** Human-facing restart commands: same request logic as the dsh_restart tools. */
import { createToolDefinitions } from './tools.mjs'

function parseToolResult(text) {
  if (typeof text !== 'string') return null
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

/**
 * Register /restart-dsh (one-click manual restart with a 5s cancel grace) and
 * /restart-dsh-cancel. Reuses the dsh_restart / dsh_restart_cancel definitions
 * so humans get exactly the same request mode, locking and registry behavior.
 * No continuePrompt is added: a manual restart must not start a model turn.
 */
export function registerHumanRestartCommand(ctx, deps = {}) {
  if (!ctx || typeof ctx.inject !== 'function') return null
  const disposeCommands = []
  let disposed = false
  const disposeInject = ctx.inject(['commands'], (target) => {
    if (disposed) return
    const commands = target?.commands
    if (!commands || typeof commands.register !== 'function') return
    const definitions = Array.isArray(deps.definitions)
      ? deps.definitions
      : createToolDefinitions({ ...deps, ctx })
    const restartTool = definitions.find((definition) => definition && definition.name === 'dsh_restart')
    const cancelTool = definitions.find((definition) => definition && definition.name === 'dsh_restart_cancel')
    if (!restartTool || typeof restartTool.execute !== 'function') return
    const registerOne = (definition) => {
      try {
        const disposer = commands.register(definition)
        if (typeof disposer === 'function') disposeCommands.push(disposer)
      } catch { /* ignore */ }
    }
    registerOne({
      name: 'restart-dsh',
      description: '手动重启 DeepSeek Harness（5 秒内可取消）',
      handler: async (invocation) => {
        const agent = invocation?.agent
        try {
          const raw = await restartTool.execute(
            { reason: '用户通过设置页手动重启', manual: true },
            { agent, session: agent?.session },
          )
          const result = parseToolResult(raw)
          if (result && result.ok === true) {
            if (result.mode === 'deferred' || result.next === 'poll-wait') {
              return { kind: 'success', text: '重启已登记：当前还有其他会话或后台任务在运行，会在空闲后自动重启；等待期间可在重启入口取消。' }
            }
            return { kind: 'success', text: '重启请求已受理：5 秒内可取消；期满后若没有其他活动且未在输入，将自动重启 DeepSeek Harness。' }
          }
          return { kind: 'error', text: '重启请求失败：' + ((result && result.error) || '未知错误') }
        } catch (error) {
          return { kind: 'error', text: '重启请求失败：' + (error?.message || String(error)) }
        }
      },
    })
    if (cancelTool && typeof cancelTool.execute === 'function') {
      registerOne({
        name: 'restart-dsh-cancel',
        description: '取消待执行的手动重启',
        handler: async (invocation) => {
          const agent = invocation?.agent
          try {
            const raw = await cancelTool.execute({}, { agent, session: agent?.session })
            const result = parseToolResult(raw)
            if (result && result.cancelled === true) return { kind: 'success', text: '已取消待执行的重启。' }
            if (result && result.ok === true) return { kind: 'success', text: '没有待执行的重启。' }
            return { kind: 'error', text: '取消失败：' + ((result && result.error) || '未知错误') }
          } catch (error) {
            return { kind: 'error', text: '取消失败：' + (error?.message || String(error)) }
          }
        },
      })
    }
  })
  return function disposeHumanRestartCommand() {
    if (disposed) return
    disposed = true
    for (const dispose of disposeCommands.splice(0)) {
      try { if (typeof dispose === 'function') dispose() } catch { /* ignore */ }
    }
    try { if (typeof disposeInject === 'function') disposeInject() } catch { /* ignore */ }
  }
}
