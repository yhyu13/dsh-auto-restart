#!/usr/bin/env node
// Retrospective log report for dsh-auto-restart.
// Usage: node scripts/log-report.mjs [days=7] [--json] [--home <dir>]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { redactText, classifyEvent } from '../src/shared/logging.mjs'

function parseArgs(argv) {
  const args = { days: 7, json: false, home: process.env.DSH_AUTO_RESTART_HOME || path.join(os.homedir(), '.dsh', 'auto-restart') }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json') args.json = true
    else if (argv[i] === '--home') args.home = argv[++i]
    else if (/^\d+$/.test(argv[i])) args.days = Number(argv[i])
  }
  return args
}

function readJsonl(file, since) {
  if (!fs.existsSync(file)) return []
  const out = []
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const value = JSON.parse(line)
      if (!since || typeof value.ts !== 'number' || value.ts >= since) out.push(value)
    } catch { /* skip corrupt line */ }
  }
  return out
}

function count(rows, event) { return rows.filter((r) => r.event === event).length }
function groupBy(rows, fn) {
  const out = {}
  for (const r of rows) { const key = fn(r); out[key] = (out[key] || 0) + 1 }
  return out
}

/** Build a retrospective summary from the JSONL log files. */
export function buildReport({ homeDir, days = 7, now } = {}) {
  const at = typeof now === 'number' ? now : Date.now()
  const since = at - days * 24 * 60 * 60 * 1000
  const plugin = readJsonl(path.join(homeDir, 'plugin.log'), since)
  const supervisor = readJsonl(path.join(homeDir, 'supervisor.log'), since)
  const hostErr = fs.existsSync(path.join(homeDir, 'host-err.log'))
    ? fs.readFileSync(path.join(homeDir, 'host-err.log'), 'utf8').split(/\r?\n/).filter(Boolean)
    : []
  const windowFailures = supervisor.filter((r) => /^window\.(focus|restore)$/.test(r.event || '') && r.ok === false)
  const windowSuccess = supervisor.filter((r) => /^window\.(focus|restore)$/.test(r.event || '') && r.ok === true)
  const reasons = groupBy(windowFailures, (r) => r.error || 'UNKNOWN')
  const hours = groupBy(windowFailures, (r) => new Date(r.ts || 0).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }).slice(0, 13) + 'h')
  const decisions = supervisor.filter((r) => r.event === 'decision')
  const ready = supervisor.filter((r) => r.event === 'ready')
  const resumeFailed = plugin.filter((r) => r.event === 'resume.failed')
  const transient = [...plugin, ...supervisor].filter((r) => r.level === 'transient' || r.transient === true)
  const errorEvents = [...plugin, ...supervisor].filter((r) => {
    const level = r.level || classifyEvent(r).level
    return level === 'error' || level === 'warn'
  })
  return {
    generatedAt: new Date(at).toISOString(),
    windowDays: days,
    since: new Date(since).toISOString(),
    totals: {
      pluginEvents: plugin.length,
      supervisorEvents: supervisor.length,
      decisions: decisions.length,
      ready: ready.length,
      restartRequests: count(plugin, 'request.created'),
      superseded: count(plugin, 'request.superseded'),
      cancelled: count(plugin, 'request.cancelled'),
      resumeDelivered: count(plugin, 'resume.delivered'),
      resumeFailed: resumeFailed.length,
      windowSuccess: windowSuccess.length,
      windowFailure: windowFailures.length,
      transient: transient.length,
      hostErrLines: hostErr.length,
    },
    windowFailureReasons: reasons,
    windowFailureByHour: hours,
    windowSuccessRate: windowSuccess.length + windowFailures.length
      ? Math.round((windowSuccess.length / (windowSuccess.length + windowFailures.length)) * 1000) / 10
      : null,
    errorCategories: groupBy(errorEvents, (r) => r.event || 'unknown'),
    transientCategories: groupBy(transient, (r) => r.event || 'unknown'),
    sampleErrors: errorEvents.slice(-10).map((r) => redactText({ ts: r.ts, event: r.event, error: r.error, reason: r.reason, mode: r.mode })),
    insights: [
      windowFailures.length > 0 ? `窗口相关失败 ${windowFailures.length} 次，主因 ${Object.entries(reasons).sort((a, b) => b[1] - a[1])[0]?.[0]}；${Object.keys(hours).length} 个小时段出现` : '窗口无失败记录',
      resumeFailed.length > 0 ? `续跑失败 ${resumeFailed.length} 次，需检查 resume 投递链路` : '续跑无失败记录',
      transient.length > 0 ? `重启瞬态连接错误 ${transient.length} 次（已按 transient 归类，非主流程异常）` : '无瞬态连接错误',
    ],
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
if (isMain) {
  const args = parseArgs(process.argv.slice(2))
  const report = buildReport({ homeDir: args.home, days: args.days })
  console.log(args.json ? JSON.stringify(report, null, 2) : [
    `# dsh-auto-restart 近 ${report.windowDays} 天日志报告`,
    `窗口还原成功率：${report.windowSuccessRate ?? 'n/a'}%（成功 ${report.totals.windowSuccess} / 失败 ${report.totals.windowFailure}）`,
    `重启决策 ${report.totals.decisions}，ready ${report.totals.ready}，request.created ${report.totals.restartRequests}，resume.delivered ${report.totals.resumeDelivered}，resume.failed ${report.totals.resumeFailed}`,
    `窗口失败原因：${JSON.stringify(report.windowFailureReasons)}`,
    `失败小时分布：${JSON.stringify(report.windowFailureByHour)}`,
    `瞬态错误：${report.totals.transient}`,
    `洞察：${report.insights.join('；')}`,
  ].join('\n'))
}
