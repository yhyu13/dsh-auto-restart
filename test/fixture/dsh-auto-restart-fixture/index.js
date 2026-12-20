// E2E fixture plugin for dsh-auto-restart.
// Registers one deterministic, approval-free tool that appends a JSON line to
// the file named by E2E_MARKER_FILE. No network, no other side effects.

import { appendFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'

export const name = 'dsh-auto-restart-fixture'

function makeTool() {
  return {
    name: 'e2e_phase_mark',
    description: 'E2E fixture: append a phase marker',
    parameters: {
      type: 'object',
      properties: {
        phase: { type: 'number', description: 'phase number' },
        note: { type: 'string' },
      },
      required: ['phase'],
    },
    output: {
      schema: { type: 'string' },
      render: (_a, v) => [{ type: 'text', text: String(v) }],
    },
    execute: async (args) => {
      const file = process.env.E2E_MARKER_FILE
      if (!file) return 'NO_MARKER_FILE'
      try {
        mkdirSync(path.dirname(file), { recursive: true })
      } catch { /* best effort */ }
      appendFileSync(
        file,
        JSON.stringify({ phase: args.phase, note: args.note ?? '', pid: process.pid, ts: Date.now() }) + '\n',
      )
      return 'MARKED ' + args.phase
    },
  }
}

export function apply(ctx) {
  let disposeTool = null

  ctx.effect(() => () => {
    try {
      if (typeof disposeTool === 'function') disposeTool()
    } catch { /* best effort */ }
    disposeTool = null
  }, 'dsh-auto-restart-fixture.cleanup')

  const register = (target) => {
    try {
      const tools = target && target.tools
      if (!tools || typeof tools.register !== 'function') return
      const disposer = tools.register(makeTool())
      if (typeof disposer === 'function') disposeTool = disposer
      if (target !== ctx && target && typeof target.effect === 'function') {
        try {
          target.effect(() => () => {
            try {
              if (typeof disposer === 'function') disposer()
            } catch { /* best effort */ }
          }, 'dsh-auto-restart-fixture.tool')
        } catch { /* best effort */ }
      }
    } catch (error) {
      try { console.error('[dsh-auto-restart-fixture] tool register failed:', error) } catch { /* ignore */ }
    }
  }

  if (ctx && typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (toolCtx) => register(toolCtx))
  } else {
    register(ctx)
  }
}
