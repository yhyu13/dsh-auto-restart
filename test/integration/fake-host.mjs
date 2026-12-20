import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const homeDir = process.argv[2]
if (!homeDir) { console.error('fake-host: homeDir arg required'); process.exit(2) }
fs.mkdirSync(homeDir, { recursive: true })
const bootId = randomUUID()
const startedAt = Date.now()
const heartbeatPath = path.join(homeDir, 'heartbeat.json')
const controlPath = path.join(homeDir, 'control.json')
const bootsPath = path.join(homeDir, 'host-boots.log')
fs.appendFileSync(bootsPath, JSON.stringify({ pid: process.pid, bootId, startedAt }) + '\n')

let lastActivityAt = startedAt
let quietSince = null
let prevActive = 0

function readControl() {
  try {
    const c = JSON.parse(fs.readFileSync(controlPath, 'utf8'))
    return c && typeof c === 'object' ? c : {}
  } catch { return {} }
}

function writeHeartbeat() {
  const c = readControl()
  const activeCount = Number.isFinite(Number(c.activeCount)) ? Number(c.activeCount) : 0
  const activeAgents = Array.isArray(c.activeAgents) ? c.activeAgents : []
  const runningJobs = Array.isArray(c.runningJobs) ? c.runningJobs : []
  const now = Date.now()
  if (activeCount > 0) {
    lastActivityAt = now
    quietSince = null
  } else if (prevActive > 0 || quietSince === null) {
    quietSince = Number.isFinite(Number(c.quietSince)) ? Number(c.quietSince) : now
  }
  prevActive = activeCount
  const hb = {
    version: 1, bootId, hostPid: process.pid, parentPid: process.ppid, killPid: process.pid,
    targetKind: 'cli', startedAt, updatedAt: now, pluginVersion: 'test',
    activeAgents, runningJobs, activeCount, lastActivityAt, quietSince,
    services: { jobs: true, sessionController: true },
  }
  const tmp = heartbeatPath + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(hb, null, 2))
  fs.renameSync(tmp, heartbeatPath)
}

writeHeartbeat()
setInterval(writeHeartbeat, 60)
process.on('SIGTERM', () => process.exit(0))
