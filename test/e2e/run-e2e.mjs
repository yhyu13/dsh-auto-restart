#!/usr/bin/env node
// dsh-auto-restart isolated DSH end-to-end driver.
//
// Runs DSH web against a throw-away DSH_HOME (os.tmpdir()), installs the fixture
// plugin and dsh-auto-restart into an isolated "e2e" profile, drives Phase 1
// through the real Web UI with Playwright (drive_ui.py), waits for the real
// supervisor restart (new hostPid/bootId), verifies the Phase 2 marker tool ran
// in the new host, reopens the new tokenized URL and checks PHASE2_COMPLETE.
//
// Never touches the user's real ~/.dsh profile/sessions/settings (only copies
// .credentials.yaml and .env into the temp home, without printing contents).
// Tokens are redacted everywhere outside the temp directory.

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../../..')
const PLUGIN_DIR = path.resolve(__dirname, '../..')
const FIXTURE_DIR = path.resolve(__dirname, '../fixture/dsh-auto-restart-fixture')
const DRIVE_UI = path.join(__dirname, 'drive_ui.py')
const DEFAULT_DSH_CMD = 'C:/Users/yuhang/AppData/Local/Programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd'
const DEFAULT_EVIDENCE_BASE = path.join(REPO_ROOT, 'specs', '001-dsh-auto-restart-resume', 'evidence', 'e2e')
const PHASE1_PROMPT = 'Phase 1 of the two-phase restart test. Call the tool dsh_restart exactly once with reason "e2e two-phase" and continuePrompt "Phase 2: call the tool e2e_phase_mark with phase 2 and note E2E_TWO_PHASE_OK, then reply PHASE2_COMPLETE. Do not call any other tool." Do not do anything else.'
const PLUGIN_REQUIRED_FILES = ['package.json', 'index.js', 'src/plugin/index.mjs', 'src/supervisor/main.mjs']

// Deterministic fingerprint of the plugin source that this E2E run actually packages.
function computeCodeFingerprint(rootDir) {
  const files = []
  const walk = (rel) => {
    const abs = path.join(rootDir, rel)
    const st = fs.statSync(abs)
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(abs).sort()) {
        if (name === 'node_modules' || name === '.git' || name === 'test' || name === 'scripts') continue
        walk(path.join(rel, name))
      }
    } else if (st.isFile()) files.push(rel)
  }
  for (const top of ['package.json', 'index.js', 'cordis.patch.yml', 'src']) {
    if (fs.existsSync(path.join(rootDir, top))) walk(top)
  }
  files.sort()
  const h = crypto.createHash('sha256')
  for (const rel of files) {
    h.update(rel.replace(/\\/g, '/'))
    h.update('\0')
    h.update(fs.readFileSync(path.join(rootDir, rel)))
    h.update('\0')
  }
  return { algorithm: 'sha256', files: files.length, hash: h.digest('hex') }
}

class Stop extends Error {}

function envInt(name, fallback) {
  const n = Number(process.env[name])
  return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback
}

const TIMEOUTS = {
  host: envInt('E2E_HOST_TIMEOUT_MS', 90000),
  heartbeat: envInt('E2E_HEARTBEAT_TIMEOUT_MS', 60000),
  phase1Ui: envInt('E2E_PHASE1_UI_TIMEOUT_MS', 150000),
  restart: envInt('E2E_RESTART_TIMEOUT_MS', 120000),
  url: envInt('E2E_URL_TIMEOUT_MS', 30000),
  marker: envInt('E2E_MARKER_TIMEOUT_MS', 120000),
  phase2Ui: envInt('E2E_PHASE2_UI_TIMEOUT_MS', 120000),
  readyUi: envInt('E2E_READY_UI_TIMEOUT_MS', 90000),
  command: envInt('E2E_COMMAND_TIMEOUT_MS', 180000),
}

function printHelp() {
  console.log([
    'Usage: node test/e2e/run-e2e.mjs [--preflight] [--evidence-dir <dir>] [--no-model] [--headed]',
    '',
    '  --preflight          environment + profile init + fixture/plugin install + host start + UI READY check',
    '                       (skips the two-phase restart when dsh-auto-restart package is incomplete)',
    '  --evidence-dir DIR   copy evidence.json/screenshots/redacted logs into DIR',
    '                       (default: specs/001-dsh-auto-restart-resume/evidence/e2e/<timestamp>/)',
    '  --no-model           preflight only: skip the READY conversation check',
    '  --headed             pass --headed to Playwright (Chromium window visible)',
    '',
    'Environment: E2E_DSH_CMD, E2E_PYTHON, E2E_KEEP=1, E2E_EVIDENCE_DIR, and the E2E_*_TIMEOUT_MS overrides.',
    'All dsh invocations run with DSH_HOME=<temp>/home; tokens are redacted in all logs/reports.',
  ].join('\n'))
}

function parseArgs(argv) {
  const out = { preflight: false, evidenceDir: null, headed: false, noModel: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--preflight') out.preflight = true
    else if (a === '--headed') out.headed = true
    else if (a === '--no-model') out.noModel = true
    else if (a === '--help' || a === '-h') out.help = true
    else if (a === '--evidence-dir') {
      out.evidenceDir = argv[++i]
      if (!out.evidenceDir) throw new Error('--evidence-dir requires a value')
    } else if (a.startsWith('--evidence-dir=')) out.evidenceDir = a.slice('--evidence-dir='.length)
    else throw new Error('unknown argument: ' + a)
  }
  return out
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function redact(value) {
  if (typeof value !== 'string') return value
  return value
    .replace(/token=[A-Za-z0-9._~%+/-]+/g, 'token=[REDACTED]')
    .replace(/(Authorization\s*[:=]\s*Bearer\s+)[A-Za-z0-9._~+/-]+/gi, '$1[REDACTED]')
}

function sanitize(value) {
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) return value.map(sanitize)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (k.toLowerCase() === 'token' || k.toLowerCase() === 'authorization') out[k] = '[REDACTED]'
      else out[k] = sanitize(v)
    }
    return out
  }
  return value
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8') } catch { return '' }
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}

function tailText(text, maxChars = 4000) {
  const s = String(text == null ? '' : text)
  return s.length > maxChars ? s.slice(-maxChars) : s
}

function tailJsonl(file, maxLines = 40, maxChars = 24000) {
  const lines = readText(file).split(/\r?\n/).filter(Boolean)
  return lines.slice(-maxLines).join('\n').slice(-maxChars)
}

function parseJsonlFile(file) {
  const out = []
  for (const line of readText(file).split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    try { out.push(JSON.parse(t)) } catch { /* skip malformed */ }
  }
  return out
}

function writeJsonFile(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(sanitize(obj), null, 2) + '\n', 'utf8')
}

function writeTextFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, 'utf8')
}

function safeList(dir) {
  try { return fs.readdirSync(dir) } catch { return [] }
}

function safeMtime(file) {
  try { return fs.statSync(file).mtimeMs } catch { return 0 }
}

function formatStamp(d) {
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds())
}

function pngSize(file) {
  try {
    const fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(24)
    try { fs.readSync(fd, buf, 0, 24, 0) } finally { fs.closeSync(fd) }
    if (buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
    }
  } catch { /* ignore */ }
  return { width: null, height: null }
}

function snapshotScreenshot(file, name) {
  const info = { name, path: file, exists: fs.existsSync(file) }
  if (info.exists) {
    info.bytes = fs.statSync(file).size
    const dim = pngSize(file)
    info.width = dim.width
    info.height = dim.height
  }
  return info
}

function comspec() {
  return process.env.ComSpec || 'cmd.exe'
}

function dshSync(dshCmd, args, opts = {}) {
  const r = spawnSync(comspec(), ['/d', '/s', '/c', 'call', dshCmd, ...args], {
    cwd: opts.cwd,
    env: opts.env,
    encoding: 'utf8',
    timeout: opts.timeoutMs || 120000,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  })
  return {
    code: r.status,
    signal: r.signal || null,
    stdout: r.stdout || '',
    stderr: r.stderr || '',
    error: r.error ? String(r.error.message || r.error) : null,
  }
}

function npmPack(pkgDir, tgzDir, expectedName) {
  let r
  try {
    r = spawnSync(comspec(), ['/d', '/s', '/c', 'call', 'npm.cmd', 'pack', '--pack-destination', tgzDir, '--json'], {
      cwd: pkgDir,
      env: process.env,
      encoding: 'utf8',
      timeout: 120000,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    })
  } catch (err) {
    return { ok: false, error: String(err && err.message || err), filename: null, tgzPath: null, code: null, stderrTail: '' }
  }
  const stdout = r.stdout || ''
  const stderr = r.stderr || ''
  let filename = null
  try {
    const parsed = JSON.parse(stdout.trim())
    if (Array.isArray(parsed) && parsed[0] && parsed[0].filename) filename = parsed[0].filename
  } catch { /* fall through */ }
  if (!filename) {
    const m = stdout.match(/"filename"\s*:\s*"([^"]+)"/)
    if (m) filename = m[1]
  }
  if (!filename) {
    const candidates = safeList(tgzDir).filter((f) => f.endsWith('.tgz') && (!expectedName || f.startsWith(expectedName + '-')))
    if (candidates.length) filename = candidates.sort().slice(-1)[0]
  }
  if (!filename) {
    return { ok: false, filename: null, tgzPath: null, code: r.status, error: 'npm pack produced no tgz', stderrTail: tailText(stderr, 600) }
  }
  const tgzPath = path.join(tgzDir, filename)
  const ok = r.status === 0 && fs.existsSync(tgzPath)
  return {
    ok,
    filename,
    tgzPath: ok ? tgzPath : null,
    code: r.status,
    bytes: ok ? fs.statSync(tgzPath).size : 0,
    stderrTail: tailText(stderr, 600),
    error: ok ? null : 'npm pack failed exit=' + r.status,
  }
}

function findWebUrls(files) {
  const found = []
  for (const file of files) {
    const text = readText(file)
    const re = /dsh web:\s*(https?:\/\/[^\s]+)/g
    let m
    let index = 0
    while ((m = re.exec(text)) !== null) {
      found.push({ url: m[1], file, index: index++, mtimeMs: safeMtime(file) })
    }
  }
  found.sort((a, b) => (a.mtimeMs - b.mtimeMs) || (a.index - b.index))
  return found
}

async function checkHttp(url, timeoutMs = 8000) {
  try {
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
    try { if (res.body) await res.body.cancel() } catch { /* ignore */ }
    return { ok: res.status >= 200 && res.status < 500, status: res.status }
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) }
  }
}

async function waitFor(label, timeoutMs, intervalMs, fn) {
  const started = Date.now()
  for (;;) {
    let value
    try { value = await fn() } catch { value = undefined }
    if (value) return { ok: true, value, elapsedMs: Date.now() - started }
    if (Date.now() - started >= timeoutMs) return { ok: false, elapsedMs: Date.now() - started }
    await sleep(intervalMs || 300)
  }
}

function pidAlive(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return true
  } catch (err) {
    return Boolean(err && err.code === 'EPERM')
  }
}

function taskkill(pid, reason) {
  if (!pid) return { pid: null, ran: false, reason: reason || '' }
  const r = spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20000,
  })
  return {
    pid: Number(pid),
    ran: true,
    reason: reason || '',
    code: r.status,
    out: redact((r.stdout || '').trim()),
    err: redact((r.stderr || '').trim()),
  }
}

function getProcessCommandLine(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return ''
  const script = '$p = Get-CimInstance Win32_Process -Filter "ProcessId=' + n + '"; if ($p -and $p.CommandLine) { Write-Output $p.CommandLine }'
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
  })
  return (r.stdout || '').trim()
}

function normForMatch(text) {
  return String(text || '').replace(/\\/g, '/').toLowerCase()
}

function spawnDshHost(dshCmd, args, opts) {
  const outFd = fs.openSync(opts.outFile, 'w')
  const errFd = fs.openSync(opts.errFile, 'w')
  let child
  try {
    child = spawn(comspec(), ['/d', '/s', '/c', 'call', dshCmd, ...args], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['ignore', outFd, errFd],
      windowsHide: true,
    })
  } finally {
    try { fs.closeSync(outFd) } catch { /* ignore */ }
    try { fs.closeSync(errFd) } catch { /* ignore */ }
  }
  return child
}

function readProfilePackage(profileDir) {
  return readJson(path.join(profileDir, 'package.json'), null)
}

function bundlesOf(pkg) {
  const list = pkg && pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles
  return Array.isArray(list) ? list : []
}

function installViaCli(dshCmd, dshEnv, cwd, profileDir, name, tgzPath) {
  const r = dshSync(dshCmd, ['plugin', '--profile', 'e2e', 'add', tgzPath, '--offline', '--ignore-scripts'], {
    cwd,
    env: dshEnv,
    timeoutMs: TIMEOUTS.command,
  })
  const pkg = readProfilePackage(profileDir)
  const dependency = pkg && pkg.dependencies ? pkg.dependencies[name] : undefined
  const bundles = bundlesOf(pkg)
  const ok = r.code === 0 && Boolean(dependency) && bundles.includes(name)
  return {
    ok,
    method: 'dsh-plugin-cli',
    exitCode: r.code,
    dependency: dependency || null,
    bundles,
    stdoutTail: redact(tailText(r.stdout, 500)),
    stderrTail: redact(tailText(r.stderr || r.error || '', 500)),
  }
}

function manualInstallFallback(profileDir, name, sourceDir, tgzPath) {
  const pkgPath = path.join(profileDir, 'package.json')
  const pkg = readJson(pkgPath, {}) || {}
  pkg.dependencies = pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}
  pkg.dependencies[name] = 'file:' + tgzPath.replace(/\\/g, '/')
  pkg.dsh = pkg.dsh && typeof pkg.dsh === 'object' ? pkg.dsh : {}
  pkg.dsh.profile = pkg.dsh.profile && typeof pkg.dsh.profile === 'object' ? pkg.dsh.profile : {}
  pkg.dsh.profile.bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : []
  if (!pkg.dsh.profile.bundles.includes(name)) pkg.dsh.profile.bundles.push(name)
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
  const nodeModules = path.join(profileDir, 'node_modules')
  fs.mkdirSync(nodeModules, { recursive: true })
  const linkPath = path.join(nodeModules, name)
  try { fs.rmSync(linkPath, { recursive: true, force: true }) } catch { /* ignore */ }
  fs.symlinkSync(sourceDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
  return {
    ok: fs.existsSync(path.join(linkPath, 'package.json')),
    method: 'manual-fallback',
    dependency: pkg.dependencies[name],
    bundles: pkg.dsh.profile.bundles,
    linkPath,
    sourceDir,
  }
}

function installPluginTgz(dshCmd, dshEnv, cwd, profileDir, name, tgzPath, sourceDir) {
  const cli = installViaCli(dshCmd, dshEnv, cwd, profileDir, name, tgzPath)
  if (cli.ok) return cli
  let manual
  try {
    manual = manualInstallFallback(profileDir, name, sourceDir, tgzPath)
  } catch (err) {
    manual = { ok: false, method: 'manual-fallback', error: String(err && err.message || err) }
  }
  return { ok: Boolean(manual.ok), method: 'manual-fallback', cli, manual }
}

function checkDumpConfig(dshCmd, dshEnv, cwd) {
  const r = dshSync(dshCmd, ['--profile', 'e2e', '--dump-config'], { cwd, env: dshEnv, timeoutMs: TIMEOUTS.command })
  const out = r.stdout || ''
  return {
    exitCode: r.code,
    outputLength: out.length,
    hasFixture: /^\s*-\s*id:\s*dsh-auto-restart-fixture\s*$/m.test(out),
    hasPlugin: /^\s*-\s*id:\s*dsh-auto-restart\s*$/m.test(out),
    hasPluginName: /name:\s*['"]?dsh-auto-restart['"]?\s*$/m.test(out),
    stderrTail: redact(tailText(r.stderr || r.error || '', 400)),
  }
}

function detectPlaywright(evidence) {
  const candidates = []
  if (process.env.E2E_PYTHON) candidates.push(process.env.E2E_PYTHON)
  candidates.push('python')
  const tried = []
  for (const py of candidates) {
    const ver = spawnSync(py, ['--version'], { encoding: 'utf8', timeout: 15000, windowsHide: true })
    const chk = spawnSync(py, ['-c', "import playwright; from playwright.sync_api import sync_playwright; print('ok')"], {
      encoding: 'utf8',
      timeout: 30000,
      windowsHide: true,
    })
    const version = ((ver.stdout || '') + (ver.stderr || '')).trim()
    const ok = chk.status === 0 && (chk.stdout || '').includes('ok')
    tried.push({ python: py, version, ok, error: ok ? null : tailText((chk.stderr || chk.error && chk.error.message || '').trim(), 300) })
    if (ok) return { kind: 'python', command: py, version, tried, nodeCandidates: [], nodeFound: [] }
  }
  const nodeCandidates = []
  try {
    const nr = spawnSync(comspec(), ['/d', '/s', '/c', 'npm', 'root', '-g'], { encoding: 'utf8', timeout: 30000, windowsHide: true })
    if (nr.status === 0 && (nr.stdout || '').trim()) nodeCandidates.push(path.join(nr.stdout.trim(), 'playwright'))
  } catch { /* ignore */ }
  nodeCandidates.push(path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', 'playwright'))
  nodeCandidates.push(path.join(os.homedir(), '.dsh', 'profiles', 'web', 'node_modules', 'playwright'))
  const nodeFound = nodeCandidates.filter((p) => p && fs.existsSync(p))
  return { kind: null, command: null, version: null, tried, nodeCandidates, nodeFound }
}

function runChildCapture(cmd, args, opts) {
  return new Promise((resolve) => {
    const logFile = opts.logFile
    const outFd = fs.openSync(logFile, 'w')
    let child
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: opts.env,
        stdio: ['ignore', outFd, outFd],
        windowsHide: true,
      })
    } finally {
      try { fs.closeSync(outFd) } catch { /* ignore */ }
    }
    const started = Date.now()
    let settled = false
    let timedOut = false
    const timeoutMs = opts.timeoutMs || 150000
    const timer = setTimeout(() => {
      timedOut = true
      try { taskkill(child.pid, 'drive_ui timeout') } catch { /* ignore */ }
    }, timeoutMs)
    const finish = (code, signal, error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        code: code === undefined ? null : code,
        signal: signal || null,
        timedOut,
        error: error ? String(error.message || error) : null,
        logFile,
        pid: child.pid,
        durationMs: Date.now() - started,
      })
    }
    child.on('error', (err) => finish(null, null, err))
    child.on('exit', (code, signal) => finish(code, signal, null))
  })
}

function findFilesRecursive(dir, maxDepth = 6, limit = 300) {
  const out = []
  const walk = (current, depth) => {
    if (depth > maxDepth || out.length >= limit) return
    let entries
    try { entries = fs.readdirSync(current, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (out.length >= limit) return
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full, depth + 1)
      else if (entry.isFile()) out.push(full)
    }
  }
  walk(dir, 0)
  return out
}

function decodeZstdFrames(buf) {
  const magic = Buffer.from([0x28, 0xB5, 0x2F, 0xFD])
  const pos = []
  let p = 0
  while ((p = buf.indexOf(magic, p)) !== -1) { pos.push(p); p += 4 }
  if (pos.length === 0) return null
  let out = ''
  let i = 0
  while (i < pos.length) {
    let decoded = null
    let next = i + 1
    for (let j = i + 1; j <= pos.length; j++) {
      const start = pos[i]
      const end = j < pos.length ? pos[j] : buf.length
      try {
        decoded = zlib.zstdDecompressSync(buf.subarray(start, end))
        next = j
        break
      } catch { /* try a longer slice or skip this magic */ }
    }
    if (decoded) {
      out += decoded.toString('utf8')
      i = next
    } else {
      i++
    }
  }
  return out
}

function inspectSessionLogs(homeDir) {
  const sessionsDir = path.join(homeDir, 'sessions')
  const files = findFilesRecursive(sessionsDir).filter((f) => /session.*\.(zstd|zst|jsonl)$/i.test(f) || /\.jsonl\.zstd$/i.test(f))
  const result = { sessionsDirExists: fs.existsSync(sessionsDir), files: [], continuationFound: false, zstdSupported: typeof zlib.zstdDecompressSync === 'function', note: null }
  for (const file of files.slice(0, 30)) {
    const entry = { file: path.relative(homeDir, file).replace(/\\/g, '/'), bytes: (() => { try { return fs.statSync(file).size } catch { return 0 } })(), textFound: false }
    try {
      let buf = fs.readFileSync(file)
      let text
      if (buf.length > 3 && buf[0] === 0x28 && buf[1] === 0xB5 && buf[2] === 0x2F && buf[3] === 0xFD) {
        if (typeof zlib.zstdDecompressSync !== 'function') {
          entry.skipped = 'zstd unsupported by this Node build'
          result.files.push(entry)
          continue
        }
        const frames = decodeZstdFrames(buf)
        if (frames === null) throw new Error('no zstd frames decoded')
        text = frames
      } else {
        text = buf.toString('utf8')
      }
      entry.decompressedBytes = text.length
      if (text.includes('Phase 2') && text.includes('e2e_phase_mark') && text.includes('E2E_TWO_PHASE_OK')) {
        entry.textFound = true
        result.continuationFound = true
      }
    } catch (err) {
      entry.error = String(err && err.message || err).slice(0, 200)
    }
    result.files.push(entry)
  }
  if (!result.sessionsDirExists) result.note = 'sessions directory not present'
  else if (files.length === 0) result.note = 'no session log files found'
  return result
}

async function main() {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (err) {
    console.error(redact(String(err && err.message || err)))
    return 2
  }
  if (opts.help) {
    printHelp()
    return 0
  }

  const startedAt = new Date()
  const stamp = formatStamp(startedAt)
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auto-restart-e2e-'))
  const home = path.join(tempRoot, 'home')
  const work = path.join(tempRoot, 'work')
  const autoHome = path.join(home, 'auto-restart')
  const markerFile = path.join(tempRoot, 'marker.jsonl')
  const shotsDir = path.join(tempRoot, 'shots')
  const tgzDir = path.join(tempRoot, 'tgz')
  for (const dir of [home, work, shotsDir, tgzDir]) fs.mkdirSync(dir, { recursive: true })
  const profileDir = path.join(home, 'profiles', 'e2e')
  const hostOut = path.join(tempRoot, 'host-out.log')
  const hostErr = path.join(tempRoot, 'host-err.log')
  const dshCmd = process.env.E2E_DSH_CMD || DEFAULT_DSH_CMD
  const dshEnv = {
    ...process.env,
    DSH_HOME: home,
    E2E_MARKER_FILE: markerFile,
    DSH_AUTO_RESTART_HOME: autoHome,
    DSH_AUTO_RESTART_POLL_MS: '2000',
    DSH_AUTO_RESTART_IDLE_MS: '1000',
    DSH_AUTO_RESTART_GRACE_MS: '500',
    DSH_AUTO_RESTART_HEARTBEAT_MS: '250',
    DSH_AUTO_RESTART_READY_TIMEOUT_MS: '90000',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
  }

  const evidence = {
    version: 1,
    mode: opts.preflight ? 'preflight' : 'full',
    startedAt: startedAt.toISOString(),
    codeFingerprint: computeCodeFingerprint(PLUGIN_DIR),
    tempRoot,
    paths: { home, work, autoHome, markerFile, shotsDir, tgzDir, profileDir, hostOut, hostErr },
    environment: {
      node: process.version,
      platform: process.platform,
      dshCmd,
      copiedCredentials: {},
      python: null,
      playwright: null,
      timeouts: TIMEOUTS,
      phase1Prompt: PHASE1_PROMPT,
    },
    steps: [],
    screenshots: [],
    marker: [],
    logs: {},
    result: null,
  }
  const failureReasons = []
  const tracked = { launcherPid: null, childPids: new Set(), kills: [] }
  const phaseResults = {}
  let playwrightInfo = null
  let abortedReason = null

  function record(id, status, detail, extra) {
    const step = { id, status, detail: detail == null ? '' : String(detail), at: new Date().toISOString() }
    if (extra !== undefined) step.evidence = sanitize(extra)
    evidence.steps.push(step)
    console.log('[step] ' + id + ' ' + status + (step.detail ? ' - ' + redact(step.detail) : ''))
    return step
  }

  function stop(reason) {
    abortedReason = String(reason)
    throw new Stop(abortedReason)
  }

  function driveEnv() {
    return { ...process.env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' }
  }

  async function runDriveUi(subArgs, opts2) {
    const python = playwrightInfo && playwrightInfo.command ? playwrightInfo.command : 'python'
    const heading = opts.headed ? ['--headed'] : []
    const args = [DRIVE_UI, ...subArgs, ...heading]
    console.log('[drive_ui] ' + subArgs[0] + ' (log: ' + path.basename(opts2.logFile) + ')')
    const res = await runChildCapture(python, ['-u', ...args], {
      cwd: __dirname,
      env: driveEnv(),
      logFile: opts2.logFile,
      timeoutMs: opts2.timeoutMs,
    })
    return res
  }

  const heartbeatPath = path.join(autoHome, 'heartbeat.json')
  const requestPath = path.join(autoHome, 'request.json')
  let initialHeartbeat = null

  try {
    // ---------- environment checks ----------
    let envOk = true
    if (fs.existsSync(dshCmd)) {
      record('env-dsh-command', 'pass', 'dsh command found: ' + dshCmd)
    } else {
      record('env-dsh-command', 'fail', 'dsh command not found: ' + dshCmd + ' (set E2E_DSH_CMD)')
      failureReasons.push('dsh command not found')
      envOk = false
    }
    const nodeMajor = Number(process.version.replace(/^v/, '').split('.')[0])
    if (nodeMajor >= 22) record('env-node', 'pass', 'Node ' + process.version)
    else {
      record('env-node', 'fail', 'Node ' + process.version + ' is older than 22')
      failureReasons.push('Node >= 22 required')
      envOk = false
    }
    if (fs.existsSync(DRIVE_UI)) record('env-driver', 'pass', 'drive_ui.py present')
    else {
      record('env-driver', 'fail', 'drive_ui.py missing at ' + DRIVE_UI)
      failureReasons.push('drive_ui.py missing')
      envOk = false
    }
    playwrightInfo = detectPlaywright(evidence)
    evidence.environment.python = playwrightInfo.tried
    evidence.environment.playwright = {
      kind: playwrightInfo.kind,
      command: playwrightInfo.command,
      version: playwrightInfo.version,
      nodeCandidates: playwrightInfo.nodeCandidates,
      nodeFound: playwrightInfo.nodeFound,
    }
    if (playwrightInfo.kind === 'python') {
      record('env-python-playwright', 'pass', playwrightInfo.command + ' ' + playwrightInfo.version + ' (import playwright ok)')
    } else {
      record('env-python-playwright', 'fail', 'python playwright unavailable; node playwright candidates found: ' + JSON.stringify(playwrightInfo.nodeFound || []) + '; install python playwright or set E2E_PYTHON')
      failureReasons.push('python playwright unavailable')
      envOk = false
    }
    if (!envOk) stop('environment checks failed')

    // ---------- credentials (copy only, never print contents) ----------
    for (const name of ['.credentials.yaml', '.env']) {
      const src = path.join(os.homedir(), '.dsh', name)
      const dst = path.join(home, name)
      let copied = false
      if (fs.existsSync(src)) {
        try {
          fs.copyFileSync(src, dst)
          copied = true
        } catch (err) {
          record('credentials-' + name, 'fail', 'copy failed: ' + String(err && err.message || err))
          failureReasons.push('credential copy failed for ' + name)
        }
      }
      evidence.environment.copiedCredentials[name] = copied
      if (copied) record('credentials-' + name, 'pass', 'copied to isolated DSH_HOME (contents not logged)')
      else if (!failureReasons.some((r) => r.includes(name))) record('credentials-' + name, 'skip', 'source missing at ' + src + ' (model may be unavailable)')
    }

    // ---------- profile init ----------
    const initRes = dshSync(dshCmd, ['--profile', 'e2e', '--from-default-profile', 'web', '--dump-config'], {
      cwd: work,
      env: dshEnv,
      timeoutMs: TIMEOUTS.command,
    })
    if (initRes.code === 0 && fs.existsSync(path.join(profileDir, 'package.json'))) {
      const pkg0 = readProfilePackage(profileDir)
      record('profile-init', 'pass', 'isolated profile e2e initialized from default web template (DSH_HOME=<temp>/home)', {
        exitCode: initRes.code,
        bundles: bundlesOf(pkg0),
        dumpConfigBytes: (initRes.stdout || '').length,
      })
    } else {
      record('profile-init', 'fail', 'dsh profile init failed exit=' + initRes.code + ' stderr=' + redact(tailText(initRes.stderr || initRes.error || '', 600)))
      if (initRes.stdout) console.error(redact(tailText(initRes.stdout, 800)))
      failureReasons.push('profile init failed')
      stop('profile init failed')
    }

    // ---------- pack fixture ----------
    const fixturePack = npmPack(FIXTURE_DIR, tgzDir, 'dsh-auto-restart-fixture')
    if (fixturePack.ok) {
      record('pack-fixture', 'pass', 'fixture tgz ' + fixturePack.filename + ' (' + fixturePack.bytes + ' bytes)', {
        filename: fixturePack.filename,
        bytes: fixturePack.bytes,
      })
    } else {
      record('pack-fixture', 'fail', 'npm pack fixture failed: ' + (fixturePack.error || '') + ' ' + (fixturePack.stderrTail || ''))
      failureReasons.push('fixture npm pack failed')
      stop('fixture pack failed')
    }

    // ---------- pack plugin (optional in preflight when package incomplete) ----------
    const pluginMissing = PLUGIN_REQUIRED_FILES.filter((f) => !fs.existsSync(path.join(PLUGIN_DIR, f)))
    let pluginTgz = null
    if (pluginMissing.length > 0) {
      evidence.environment.pluginMissing = pluginMissing
      const detail = 'dsh-auto-restart package incomplete; missing: ' + pluginMissing.join(', ')
      if (opts.preflight) {
        record('pack-plugin', 'skip', detail + ' (preflight continues fixture-only)')
        console.log('[warn] ' + detail)
      } else {
        record('pack-plugin', 'fail', detail)
        failureReasons.push(detail)
        stop(detail)
      }
    } else {
      const pluginPack = npmPack(PLUGIN_DIR, tgzDir, 'dsh-auto-restart')
      if (pluginPack.ok) {
        pluginTgz = pluginPack.tgzPath
        record('pack-plugin', 'pass', 'plugin tgz ' + pluginPack.filename + ' (' + pluginPack.bytes + ' bytes)', {
          filename: pluginPack.filename,
          bytes: pluginPack.bytes,
        })
      } else {
        record('pack-plugin', 'fail', 'npm pack plugin failed: ' + (pluginPack.error || '') + ' ' + (pluginPack.stderrTail || ''))
        failureReasons.push('plugin npm pack failed')
        stop('plugin pack failed')
      }
    }

    // ---------- install fixture ----------
    const instFixture = installPluginTgz(dshCmd, dshEnv, work, profileDir, 'dsh-auto-restart-fixture', fixturePack.tgzPath, FIXTURE_DIR)
    if (instFixture.ok) {
      record('install-fixture', 'pass', 'installed dsh-auto-restart-fixture via ' + instFixture.method, {
        method: instFixture.method,
        exitCode: instFixture.exitCode === undefined ? null : instFixture.exitCode,
        dependency: instFixture.dependency || (instFixture.manual && instFixture.manual.dependency) || null,
        bundles: instFixture.bundles || (instFixture.manual && instFixture.manual.bundles) || null,
        stderrTail: instFixture.stderrTail || null,
      })
    } else {
      record('install-fixture', 'fail', 'fixture install failed (cli exit=' + instFixture.exitCode + '): ' + (instFixture.cli && instFixture.cli.stderrTail || '') + (instFixture.manual && instFixture.manual.error || ''))
      failureReasons.push('fixture install failed')
      stop('fixture install failed')
    }

    // ---------- install plugin ----------
    let pluginInstalled = false
    if (pluginTgz) {
      const instPlugin = installPluginTgz(dshCmd, dshEnv, work, profileDir, 'dsh-auto-restart', pluginTgz, PLUGIN_DIR)
      if (instPlugin.ok) {
        pluginInstalled = true
        record('install-plugin', 'pass', 'installed dsh-auto-restart via ' + instPlugin.method, {
          method: instPlugin.method,
          exitCode: instPlugin.exitCode === undefined ? null : instPlugin.exitCode,
          dependency: instPlugin.dependency || (instPlugin.manual && instPlugin.manual.dependency) || null,
          bundles: instPlugin.bundles || (instPlugin.manual && instPlugin.manual.bundles) || null,
          stderrTail: instPlugin.stderrTail || null,
        })
      } else {
        record('install-plugin', 'fail', 'plugin install failed (cli exit=' + instPlugin.exitCode + '): ' + (instPlugin.cli && instPlugin.cli.stderrTail || '') + (instPlugin.manual && instPlugin.manual.error || ''))
        failureReasons.push('plugin install failed')
        if (!opts.preflight) stop('plugin install failed')
      }
    } else {
      record('install-plugin', 'skip', 'plugin tgz unavailable in this preflight run')
    }

    // ---------- dump-config verification ----------
    const dc = checkDumpConfig(dshCmd, dshEnv, work)
    const dcOk = dc.exitCode === 0 && dc.hasFixture && (!pluginInstalled || dc.hasPlugin)
    if (dcOk) {
      record('dump-config', 'pass', 'dump-config lists dsh-auto-restart-fixture' + (pluginInstalled ? ' and dsh-auto-restart' : ' (fixture-only preflight)'), dc)
    } else {
      record('dump-config', 'fail', 'dump-config check failed: exit=' + dc.exitCode + ' fixture=' + dc.hasFixture + ' plugin=' + dc.hasPlugin + ' stderr=' + dc.stderrTail)
      failureReasons.push('dump-config verification failed')
      stop('dump-config verification failed')
    }

    // ---------- start host ----------
    let launcher = null
    let launcherExit = null
    try {
      launcher = spawnDshHost(dshCmd, ['--profile', 'e2e', '--host', '127.0.0.1', '--port', '0', '--no-open'], {
        cwd: work,
        env: dshEnv,
        outFile: hostOut,
        errFile: hostErr,
      })
      tracked.launcherPid = launcher.pid
      launcher.on('exit', (code, signal) => { launcherExit = { code, signal, at: Date.now() } })
      record('host-spawn', 'pass', 'launcher pid=' + launcher.pid + ' (cmd.exe wrapping dsh.cmd, cwd=<temp>/work, DSH_HOME=<temp>/home)')
    } catch (err) {
      record('host-spawn', 'fail', 'spawn failed: ' + String(err && err.message || err))
      failureReasons.push('host spawn failed')
      stop('host spawn failed')
    }
    const urlWait = await waitFor('host-url', TIMEOUTS.host, 300, () => {
      const urls = findWebUrls([hostOut])
      return urls.length ? urls[urls.length - 1].url : null
    })
    if (!urlWait.ok) {
      const errTail = redact(tailText(readText(hostErr), 1500))
      const outTail = redact(tailText(readText(hostOut), 800))
      evidence.logs.hostOutInitialTail = outTail
      evidence.logs.hostErrInitialTail = errTail
      record('host-url', 'fail', 'no "dsh web: <url>" within ' + TIMEOUTS.host + 'ms; launcherExit=' + JSON.stringify(launcherExit) + ' host-err tail: ' + errTail)
      failureReasons.push('host did not print web URL')
      stop('host url timeout')
    }
    const initialUrl = urlWait.value
    const initialUrlRedacted = redact(initialUrl)
    writeTextFile(path.join(tempRoot, 'current-url-1.txt'), initialUrl)
    record('host-url', 'pass', 'dsh web URL printed after ' + urlWait.elapsedMs + 'ms: ' + initialUrlRedacted)
    const httpWait = await waitFor('host-http', 20000, 400, async () => {
      const r = await checkHttp(initialUrl)
      return r.ok ? r : null
    })
    if (httpWait.ok) {
      record('host-http', 'pass', 'tokenized URL reachable HTTP ' + httpWait.value.status + ' after ' + httpWait.elapsedMs + 'ms')
    } else {
      const errTail = redact(tailText(readText(hostErr), 1200))
      record('host-http', 'fail', 'tokenized URL not reachable within 20s; host-err tail: ' + errTail)
      failureReasons.push('host URL not reachable')
      stop('host http timeout')
    }

    // ---------- initial heartbeat (plugin loaded) ----------
    if (pluginInstalled) {
      const hbWait = await waitFor('heartbeat', TIMEOUTS.heartbeat, 300, () => {
        const hb = readJson(heartbeatPath, null)
        return hb && typeof hb.bootId === 'string' && hb.bootId && Number.isFinite(hb.hostPid) ? hb : null
      })
      if (!hbWait.ok) {
        const diag = {
          hostErrTail: redact(tailText(readText(hostErr), 1500)),
          hostOutTail: redact(tailText(readText(hostOut), 600)),
          pluginLogTail: redact(tailJsonl(path.join(autoHome, 'plugin.log'), 30)),
          autoRestartFiles: safeList(autoHome),
          launcherExit,
        }
        evidence.logs.initialDiagnostics = diag
        record('heartbeat-initial', 'fail', 'no heartbeat.json with bootId within ' + TIMEOUTS.heartbeat + 'ms (plugin failed to load?); host-err tail: ' + diag.hostErrTail)
        failureReasons.push('initial heartbeat missing (plugin not loaded)')
        stop('heartbeat missing')
      }
      initialHeartbeat = hbWait.value
      evidence.initial = {
        hostPid: initialHeartbeat.hostPid,
        bootId: initialHeartbeat.bootId,
        killPid: initialHeartbeat.killPid == null ? null : initialHeartbeat.killPid,
        parentPid: initialHeartbeat.parentPid == null ? null : initialHeartbeat.parentPid,
        startedAt: initialHeartbeat.startedAt == null ? null : initialHeartbeat.startedAt,
        pluginVersion: initialHeartbeat.pluginVersion == null ? null : initialHeartbeat.pluginVersion,
        services: initialHeartbeat.services || null,
        launcherPid: tracked.launcherPid,
        urlRedacted: initialUrlRedacted,
      }
      record('heartbeat-initial', 'pass', 'bootId=' + initialHeartbeat.bootId + ' hostPid=' + initialHeartbeat.hostPid + ' killPid=' + (initialHeartbeat.killPid == null ? 'n/a' : initialHeartbeat.killPid) + ' (plugin loaded, services=' + JSON.stringify(initialHeartbeat.services || null) + ')', { heartbeat: initialHeartbeat })
    } else {
      record('heartbeat-initial', 'skip', 'dsh-auto-restart plugin not installed in this run (fixture-only preflight)')
    }

    // Diagnostic flag consumed by the final evidence writer.
    evidence.pluginInstalled = pluginInstalled

    // ---------- preflight branch ----------
    if (opts.preflight) {
      if (!opts.noModel) {
        const readyJson = path.join(tempRoot, 'ready-result.json')
        const readyRun = await runDriveUi(['ready', '--url-file', path.join(tempRoot, 'current-url-1.txt'), '--shots-dir', shotsDir, '--result', readyJson, '--timeout', '75'], {
          logFile: path.join(tempRoot, 'drive-ready.log'),
          timeoutMs: TIMEOUTS.readyUi + 25000,
        })
        const rr = readJson(readyJson, null)
        phaseResults.ready = rr
        evidence.phaseResults = phaseResults
        if (readyRun.code === 0 && rr && rr.readySeen) {
          record('ui-ready', 'pass', 'model replied READY through the Web UI in ' + (rr.elapsedMs == null ? '?' : rr.elapsedMs) + 'ms', {
            exitCode: readyRun.code,
            readySeen: true,
            elapsedMs: rr.elapsedMs == null ? null : rr.elapsedMs,
            modalsDismissed: rr.modalsDismissed || [],
            send: rr.send || null,
          })
        } else {
          const detail = 'READY reply not observed via Web UI (exit=' + readyRun.code + (rr && rr.error ? ', error=' + rr.error : '') + ')'
          record('ui-ready', 'fail', detail, {
            exitCode: readyRun.code,
            timedOut: readyRun.timedOut,
            readySeen: Boolean(rr && rr.readySeen),
            error: rr && rr.error ? rr.error : null,
          })
          failureReasons.push('preflight READY conversation failed')
        }
      } else {
        record('ui-ready', 'skip', '--no-model: READY conversation check skipped')
      }
      evidence.preflightModelConversation = Boolean(phaseResults.ready && phaseResults.ready.readySeen)
    } else {
      // ---------- full two-phase run ----------
      if (!initialHeartbeat) stop('initial heartbeat missing; cannot run two-phase restart')

      // Phase 1: send the instruction through the real UI.
      const promptFile = path.join(tempRoot, 'phase1-prompt.txt')
      writeTextFile(promptFile, PHASE1_PROMPT)
      const phase1Json = path.join(tempRoot, 'phase1-result.json')
      const storageStatePath = path.join(tempRoot, 'ui-storage.json')
      const drive1 = await runDriveUi([
        'phase1',
        '--url-file', path.join(tempRoot, 'current-url-1.txt'),
        '--prompt-file', promptFile,
        '--shots-dir', shotsDir,
        '--result', phase1Json,
        '--storage-out', storageStatePath,
        '--watch-file', requestPath,
        '--timeout', '140',
      ], {
        logFile: path.join(tempRoot, 'drive-phase1.log'),
        timeoutMs: TIMEOUTS.phase1Ui,
      })
      const p1 = readJson(phase1Json, null)
      phaseResults.phase1 = p1
      evidence.phaseResults = phaseResults
      if (!p1) {
        record('ui-phase1', 'fail', 'drive_ui.py phase1 produced no result JSON (exit=' + drive1.code + ', timedOut=' + drive1.timedOut + '): ' + redact(tailText(readText(drive1.logFile), 400)))
        failureReasons.push('phase 1 UI driver produced no result')
        stop('phase1 driver failed')
      }
      const p1Tool = Boolean(p1.toolSeen || p1.watchFileSeen)
      if (p1.approvalSeen) {
        record('ui-phase1', 'fail', 'approval/permission prompt appeared during phase 1 (not clicked): ' + JSON.stringify(p1.approvalButtons || []), {
          toolSeen: Boolean(p1.toolSeen),
          watchFileSeen: Boolean(p1.watchFileSeen),
          approvalButtons: p1.approvalButtons || [],
          send: p1.send || null,
        })
        failureReasons.push('phase 1 blocked by approval prompt')
        stop('approval prompt shown during phase 1 (not clicked)')
      }
      if (p1.ok && p1Tool) {
        record('ui-phase1', 'pass', 'phase 1 prompt submitted via Web UI; toolSeen=' + Boolean(p1.toolSeen) + ' watchFileSeen=' + Boolean(p1.watchFileSeen) + ' elapsedMs=' + (p1.elapsedMs == null ? '?' : p1.elapsedMs), {
          toolSeen: Boolean(p1.toolSeen),
          watchFileSeen: Boolean(p1.watchFileSeen),
          watchFile: p1.watchFile || null,
          send: sanitize(p1.send || null),
          modalsDismissed: p1.modalsDismissed || [],
        })
      } else {
        record('ui-phase1', 'fail', 'phase 1 tool call not observed via UI (exit=' + drive1.code + ', error=' + (p1.error || 'none') + ', toolSeen=' + Boolean(p1.toolSeen) + ', watchFileSeen=' + Boolean(p1.watchFileSeen) + ')', {
          exitCode: drive1.code,
          toolSeen: Boolean(p1.toolSeen),
          watchFileSeen: Boolean(p1.watchFileSeen),
          send: sanitize(p1.send || null),
          residualTail: p1.residualTail || null,
        })
        failureReasons.push('phase 1 tool call not observed')
        if (!p1.send || !p1.send.sent) stop('phase 1 prompt was not submitted')
      }

      // Wait for the real restart: request completed + new hostPid/bootId.
      const restartWait = await waitFor('restart', TIMEOUTS.restart, 300, () => {
        const req = readJson(requestPath, null)
        const hb = readJson(heartbeatPath, null)
        if (!req) return null
        if (req.status === 'failed' || req.status === 'cancelled' || req.status === 'superseded') {
          return { terminal: req.status, req, hb }
        }
        const newBoot = Boolean(hb && hb.bootId && hb.bootId !== initialHeartbeat.bootId && hb.hostPid !== initialHeartbeat.hostPid)
        if (req.status === 'completed' && newBoot) return { done: true, req, hb }
        return null
      })
      const finalReq = readJson(requestPath, null)
      const finalHb = readJson(heartbeatPath, null)
      evidence.request = sanitize(finalReq)
      evidence.heartbeatFinal = sanitize(finalHb)
      evidence.registry = sanitize(readJson(path.join(autoHome, 'resume-registry.json'), null))
      let restartOk = false
      const newBootSeen = Boolean(finalHb && finalHb.bootId && finalHb.bootId !== initialHeartbeat.bootId && finalHb.hostPid !== initialHeartbeat.hostPid)
      const expectedSessionId = finalReq && finalReq.requestedBy ? finalReq.requestedBy : null
      if (restartWait.ok && restartWait.value.done) {
        const req = restartWait.value.req
        const hb = restartWait.value.hb
        const rd = req.restart || {}
        const checks = {
          requestCompleted: req.status === 'completed',
          bootIdChanged: hb.bootId !== initialHeartbeat.bootId,
          hostPidChanged: hb.hostPid !== initialHeartbeat.hostPid,
          newBootIdRecorded: rd.newBootId === hb.bootId,
          newHostPidRecorded: rd.newHostPid === hb.hostPid,
          oldBootIdRecorded: rd.oldBootId === initialHeartbeat.bootId,
          oldHostPidRecorded: rd.oldHostPid === initialHeartbeat.hostPid,
        }
        const missing = Object.keys(checks).filter((k) => !checks[k])
        restartOk = missing.length === 0
        evidence.after = {
          hostPid: hb.hostPid,
          bootId: hb.bootId,
          killPid: hb.killPid == null ? null : hb.killPid,
          startedAt: hb.startedAt == null ? null : hb.startedAt,
        }
        if (restartOk) {
          record('restart-observed', 'pass', 'hostPid ' + initialHeartbeat.hostPid + ' -> ' + hb.hostPid + '; bootId ' + initialHeartbeat.bootId + ' -> ' + hb.bootId + '; request ' + req.id + ' completed (mode=' + req.mode + ', polls=' + (Array.isArray(req.polls) ? req.polls.length : 0) + ')', {
            checks,
            requestId: req.id,
            mode: req.mode,
            requestedBy: req.requestedBy || null,
            restart: rd,
            elapsedMs: restartWait.elapsedMs,
          })
        } else {
          record('restart-observed', 'fail', 'restart completed but checks failed: ' + missing.join(', '), { checks, requestId: req.id, restart: rd })
          failureReasons.push('restart verification failed: ' + missing.join(', '))
        }
      } else if (restartWait.ok && restartWait.value.terminal) {
        const req = restartWait.value.req
        const why = 'restart request reached terminal status=' + restartWait.value.terminal + (req.restart && req.restart.error ? ' error=' + req.restart.error : '')
        record('restart-observed', 'fail', why, { request: req })
        failureReasons.push(why)
      } else {
        const diag = {
          request: sanitize(finalReq),
          heartbeatFinal: sanitize(finalHb),
          lock: sanitize(readJson(path.join(autoHome, 'supervisor.lock'), null)),
          supervisorLogTail: redact(tailJsonl(path.join(autoHome, 'supervisor.log'), 50)),
          pluginLogTail: redact(tailJsonl(path.join(autoHome, 'plugin.log'), 40)),
          hostOutTail: redact(tailText(readText(hostOut), 800)),
          hostErrTail: redact(tailText(readText(hostErr), 800)),
          supervisorHostOutTail: redact(tailText(readText(path.join(autoHome, 'host-out.log')), 800)),
          supervisorHostErrTail: redact(tailText(readText(path.join(autoHome, 'host-err.log')), 800)),
        }
        evidence.restartTimeoutDiagnostics = diag
        record('restart-observed', 'fail', 'no completed restart within ' + TIMEOUTS.restart + 'ms; request=' + (finalReq ? finalReq.status : 'missing') + ' heartbeatBootId=' + (finalHb && finalHb.bootId) + '; supervisor log tail: ' + tailText(diag.supervisorLogTail, 600))
        failureReasons.push('restart not observed within ' + TIMEOUTS.restart + 'ms')
      }

      if (!newBootSeen) {
        record('new-url', 'skip', 'no new host boot observed; skipping new URL resolution')
        record('phase2-marker', 'skip', 'no new host boot observed')
        record('resume-registry', 'skip', 'no new host boot observed')
        record('ui-phase2', 'skip', 'no new host boot observed')
        stop('restart not observed')
      }

      // New URL from the supervisor's host-out.log (or the original host-out.log).
      const urlWait2 = await waitFor('new-url', TIMEOUTS.url, 300, () => {
        const urls = findWebUrls([hostOut, path.join(autoHome, 'host-out.log')])
        const fresh = urls.filter((u) => u.url !== initialUrl)
        if (fresh.length) return fresh[fresh.length - 1]
        return null
      })
      let newUrl = null
      let newUrlFresh = false
      if (urlWait2.ok) {
        newUrl = urlWait2.value.url
        newUrlFresh = true
      } else {
        const urls = findWebUrls([hostOut, path.join(autoHome, 'host-out.log')])
        if (urls.length) newUrl = urls[urls.length - 1].url
      }
      if (newUrl) {
        writeTextFile(path.join(tempRoot, 'current-url-2.txt'), newUrl)
        const http2 = await waitFor('new-url-http', 15000, 400, async () => {
          const r = await checkHttp(newUrl)
          return r.ok ? r : null
        })
        evidence.after = { ...(evidence.after || {}), hostPid: finalHb && finalHb.hostPid, bootId: finalHb && finalHb.bootId, urlRedacted: redact(newUrl) }
        if (http2.ok) {
          record('new-url', 'pass', (newUrlFresh ? 'new tokenized URL from logs' : 'no fresh URL printed; existing URL still reachable') + ': ' + redact(newUrl), {
            fresh: newUrlFresh,
            httpStatus: http2.value.status,
            waitedMs: urlWait2.elapsedMs,
          })
        } else {
          record('new-url', 'fail', 'URL after restart not reachable: ' + redact(newUrl))
          failureReasons.push('new URL not reachable after restart')
        }
        evidence.phaseResults = phaseResults
      } else {
        record('new-url', 'fail', 'no dsh web URL found in logs after restart')
        failureReasons.push('no URL after restart')
      }

      // Phase 2 marker tool + resume registry.
      const registryPath = path.join(autoHome, 'resume-registry.json')
      const pluginLogPath = path.join(autoHome, 'plugin.log')
      const markerWait = await waitFor('phase2-marker', TIMEOUTS.marker, 350, () => {
        const hbNow = readJson(heartbeatPath, null)
        const hostPidNow = hbNow ? hbNow.hostPid : null
        const lines = parseJsonlFile(markerFile)
        const p2 = lines.find((l) => Number(l.phase) === 2 && l.pid === hostPidNow && l.note === 'E2E_TWO_PHASE_OK')
        const reg = readJson(registryPath, null)
        const entries = reg && Array.isArray(reg.entries) ? reg.entries : []
        const resumed = entries.find((e) => e && e.status === 'resumed' && (expectedSessionId ? e.sessionId === expectedSessionId : true) && e.hostPid === hostPidNow)
        if (p2 && resumed) return { marker: p2, resumed, hostPidNow }
        return null
      })
      const allMarker = parseJsonlFile(markerFile)
      evidence.marker = allMarker
      const hbNow = readJson(heartbeatPath, null)
      const hostPidNow = hbNow ? hbNow.hostPid : null
      const phase2Line = allMarker.find((l) => Number(l.phase) === 2) || null
      const phase2LineWithPid = allMarker.find((l) => Number(l.phase) === 2 && l.pid === hostPidNow) || null
      const phase2Confirmed = Boolean(phase2LineWithPid && phase2LineWithPid.note === 'E2E_TWO_PHASE_OK')
      if (phase2Confirmed) {
        record('phase2-marker', 'pass', 'marker phase=2 note=E2E_TWO_PHASE_OK pid=' + phase2LineWithPid.pid + ' (matches new heartbeat.hostPid=' + hostPidNow + ')', {
          marker: phase2LineWithPid,
          waitedMs: markerWait.elapsedMs,
        })
      } else {
        const detail = phase2Line
          ? 'marker phase=2 found but pid/note mismatch: line=' + JSON.stringify(phase2Line) + ' newHostPid=' + hostPidNow
          : 'no phase=2 line in marker file after ' + TIMEOUTS.marker + 'ms'
        record('phase2-marker', 'fail', detail, { markerFile, lines: allMarker, newHostPid: hostPidNow })
        failureReasons.push('phase 2 marker not confirmed (pid=' + hostPidNow + ')')
      }
      const registryFinal = readJson(registryPath, null)
      evidence.registry = sanitize(registryFinal)
      const regEntries = registryFinal && Array.isArray(registryFinal.entries) ? registryFinal.entries : []
      const resumedEntry = regEntries.find((e) => e && e.status === 'resumed' && (expectedSessionId ? e.sessionId === expectedSessionId : true) && e.hostPid === hostPidNow)
      if (resumedEntry) {
        record('resume-registry', 'pass', 'registry entry ' + resumedEntry.id + ' resumed for session ' + resumedEntry.sessionId + ' (hostPid=' + resumedEntry.hostPid + ', bootId=' + resumedEntry.bootId + ')', {
          entry: resumedEntry,
        })
      } else {
        record('resume-registry', 'fail', 'no resumed registry entry for session=' + expectedSessionId + ' hostPid=' + hostPidNow, {
          statuses: regEntries.map((e) => ({ id: e.id, sessionId: e.sessionId, status: e.status, hostPid: e.hostPid || null })),
        })
        failureReasons.push('resume registry entry not resumed')
      }
      const pluginLogText = readText(pluginLogPath)
      if (/resume\.delivered/.test(pluginLogText)) {
        record('resume-log', 'pass', 'plugin.log contains resume.delivered')
      } else {
        record('resume-log', 'skip', 'plugin.log has no resume.delivered event (optional evidence)')
      }

      // Optional: persisted session log contains the continuation user message.
      const sessionLogInfo = inspectSessionLogs(home)
      evidence.sessionLogs = sessionLogInfo
      if (sessionLogInfo.continuationFound) {
        record('session-log', 'pass', 'persisted session log contains the Phase 2 continuation message', sessionLogInfo)
      } else {
        record('session-log', 'skip', 'persisted session log continuation text not verified: ' + (sessionLogInfo.note || 'not found in ' + sessionLogInfo.files.length + ' files'))
      }

      // Phase 2 UI: reopen the new tokenized URL with the saved browser storage state.
      if (newUrl) {
        const phase2Json = path.join(tempRoot, 'phase2-result.json')
        const p2Args = [
          'phase2',
          '--url-file', path.join(tempRoot, 'current-url-2.txt'),
          '--shots-dir', shotsDir,
          '--result', phase2Json,
          '--storage-in', storageStatePath,
          '--session-hint', 'Phase 1',
          '--timeout', '90',
        ]
        if (expectedSessionId) p2Args.push('--session-id', expectedSessionId)
        const drive2 = await runDriveUi(p2Args, {
          logFile: path.join(tempRoot, 'drive-phase2.log'),
          timeoutMs: TIMEOUTS.phase2Ui + 25000,
        })
        const p2 = readJson(phase2Json, null)
        phaseResults.phase2 = p2
        evidence.phaseResults = phaseResults
        const expectSeen = Boolean(p2 && p2.expectSeen)
        const continuationSeen = Boolean(p2 && p2.continuationSeen)
        const uiOk = drive2.code === 0 && p2 && (expectSeen || (phase2Confirmed && continuationSeen))
        if (uiOk) {
          record('ui-phase2', 'pass', 'new URL shows ' + (expectSeen ? 'PHASE2_COMPLETE' : 'Phase 2 continuation text') + ' (expectSeen=' + expectSeen + ', continuationSeen=' + continuationSeen + ', sessionActivation=' + JSON.stringify(p2.sessionActivation || null) + ')', {
            exitCode: drive2.code,
            expectSeen,
            continuationSeen,
            elapsedMs: p2.elapsedMs == null ? null : p2.elapsedMs,
            sessionActivation: p2.sessionActivation || null,
            sidebarSessions: p2.sidebarSessions || null,
          })
        } else {
          record('ui-phase2', 'fail', 'phase 2 UI text not verified (exit=' + drive2.code + ', expectSeen=' + expectSeen + ', continuationSeen=' + continuationSeen + (p2 && p2.error ? ', error=' + p2.error : '') + ')', {
            exitCode: drive2.code,
            expectSeen,
            continuationSeen,
            error: p2 && p2.error ? p2.error : null,
          })
          failureReasons.push('phase 2 UI verification failed')
        }
      } else {
        record('ui-phase2', 'skip', 'no reachable URL after restart')
      }
    }
  } catch (err) {
    if (err instanceof Stop) {
      evidence.aborted = String(err.message || err)
    } else {
      const msg = String(err && err.stack || err)
      record('unexpected-error', 'fail', redact(tailText(msg, 1200)))
      failureReasons.push('unexpected error: ' + String(err && err.message || err))
    }
  } finally {
    // ---------- collect artifacts, cleanup processes, write evidence ----------
    try {
      const finalHb2 = readJson(heartbeatPath, null)
      const finalReq2 = readJson(requestPath, null)
      if (finalReq2) evidence.request = sanitize(finalReq2)
      if (finalHb2) evidence.heartbeatFinal = sanitize(finalHb2)
      const registryNow = readJson(path.join(autoHome, 'resume-registry.json'), null)
      if (registryNow) evidence.registry = sanitize(registryNow)
      evidence.marker = evidence.marker && evidence.marker.length ? evidence.marker : parseJsonlFile(markerFile)
      if (initialHeartbeat && finalHb2) {
        evidence.initial = evidence.initial || {}
        evidence.after = {
          hostPid: finalHb2.hostPid == null ? null : finalHb2.hostPid,
          bootId: finalHb2.bootId == null ? null : finalHb2.bootId,
          killPid: finalHb2.killPid == null ? null : finalHb2.killPid,
          startedAt: finalHb2.startedAt == null ? null : finalHb2.startedAt,
          ...(evidence.after || {}),
        }
      }
      evidence.logs = {
        ...evidence.logs,
        hostOutInitialTail: redact(tailText(readText(hostOut), 3000)),
        hostErrInitialTail: redact(tailText(readText(hostErr), 3000)),
        supervisorHostOutTail: redact(tailText(readText(path.join(autoHome, 'host-out.log')), 3000)),
        supervisorHostErrTail: redact(tailText(readText(path.join(autoHome, 'host-err.log')), 3000)),
        pluginLogTail: redact(tailJsonl(path.join(autoHome, 'plugin.log'), 80)),
        supervisorLogTail: redact(tailJsonl(path.join(autoHome, 'supervisor.log'), 80)),
        lock: sanitize(readJson(path.join(autoHome, 'supervisor.lock'), null)),
        driveReadyTail: redact(tailText(readText(path.join(tempRoot, 'drive-ready.log')), 2500)),
        drivePhase1Tail: redact(tailText(readText(path.join(tempRoot, 'drive-phase1.log')), 2500)),
        drivePhase2Tail: redact(tailText(readText(path.join(tempRoot, 'drive-phase2.log')), 2500)),
      }
      evidence.phaseResults = phaseResults
      evidence.sessionLogs = evidence.sessionLogs || inspectSessionLogs(home)

      // Evidence directory: explicit --evidence-dir > E2E_EVIDENCE_DIR > default timestamped dir.
      let evidenceDir = opts.evidenceDir || process.env.E2E_EVIDENCE_DIR || path.join(DEFAULT_EVIDENCE_BASE, stamp)
      if (evidenceDir) {
        evidenceDir = path.resolve(evidenceDir)
        try {
          fs.mkdirSync(evidenceDir, { recursive: true })
          if (fs.existsSync(path.join(evidenceDir, 'evidence.json'))) {
            evidenceDir = evidenceDir + '-' + Math.random().toString(16).slice(2, 6)
            fs.mkdirSync(evidenceDir, { recursive: true })
          }
        } catch (err) {
          console.log('[warn] evidence dir create failed: ' + redact(String(err && err.message || err)))
          evidenceDir = null
        }
      }
      evidence.evidenceDir = evidenceDir

      // Copy redacted logs and screenshots into evidence dir before deleting temp.
      if (evidenceDir) {
        const logCopies = {
          'host-out.redacted.log': path.join(tempRoot, 'host-out.log'),
          'host-err.redacted.log': path.join(tempRoot, 'host-err.log'),
          'supervisor-host-out.redacted.log': path.join(autoHome, 'host-out.log'),
          'supervisor-host-err.redacted.log': path.join(autoHome, 'host-err.log'),
          'plugin.redacted.log': path.join(autoHome, 'plugin.log'),
          'supervisor.redacted.log': path.join(autoHome, 'supervisor.log'),
          'drive-ready.log': path.join(tempRoot, 'drive-ready.log'),
          'drive-phase1.log': path.join(tempRoot, 'drive-phase1.log'),
          'drive-phase2.log': path.join(tempRoot, 'drive-phase2.log'),
          'phase2-result.json': path.join(tempRoot, 'phase2-result.json'),
        }
        for (const [targetName, source] of Object.entries(logCopies)) {
          try {
            if (fs.existsSync(source)) fs.writeFileSync(path.join(evidenceDir, targetName), redact(fs.readFileSync(source, 'utf8')), 'utf8')
          } catch { /* ignore */ }
        }
      }

      const pngs = safeList(shotsDir).filter((f) => f.toLowerCase().endsWith('.png')).sort()
      evidence.screenshots = []
      for (const name of pngs) {
        const sourcePath = path.join(shotsDir, name)
        const info = snapshotScreenshot(sourcePath, name)
        if (evidenceDir) {
          try {
            const dest = path.join(evidenceDir, name)
            fs.copyFileSync(sourcePath, dest)
            info.copiedTo = dest
            info.path = dest
          } catch (err) {
            info.copyError = String(err && err.message || err)
          }
        }
        evidence.screenshots.push(info)
      }

      // Process cleanup: only our spawned launcher, our supervisor lock pid, and pids
      // provably belonging to this run by command line.
      const kills = []
      const lock = readJson(path.join(autoHome, 'supervisor.lock'), null)
      const lockPid = lock && lock.pid
      if (lockPid && pidAlive(lockPid)) {
        const cmd = getProcessCommandLine(lockPid)
        const own = cmd && (normForMatch(cmd).includes(normForMatch(autoHome)) || normForMatch(cmd).includes(normForMatch(tempRoot)))
        if (own) kills.push(taskkill(lockPid, 'supervisor lock pid (cmdline matches temp home)'))
        else kills.push({ pid: Number(lockPid), ran: false, reason: 'supervisor lock pid', skipped: 'command line does not match temp home' })
      }
      if (tracked.launcherPid && pidAlive(tracked.launcherPid)) {
        kills.push(taskkill(tracked.launcherPid, 'spawned launcher pid'))
      }
      for (const pid of tracked.childPids) {
        if (pidAlive(pid)) kills.push(taskkill(pid, 'spawned child pid'))
      }
      const hbCleanup = readJson(heartbeatPath, null)
      const reqCleanup = readJson(requestPath, null)
      const candidateHostPids = new Set()
      if (hbCleanup) {
        if (hbCleanup.hostPid) candidateHostPids.add(hbCleanup.hostPid)
        if (hbCleanup.killPid) candidateHostPids.add(hbCleanup.killPid)
      }
      if (reqCleanup && reqCleanup.restart) {
        if (reqCleanup.restart.newHostPid) candidateHostPids.add(reqCleanup.restart.newHostPid)
        if (reqCleanup.restart.killedPid) candidateHostPids.add(reqCleanup.restart.killedPid)
      }
      for (const pid of candidateHostPids) {
        if (!pidAlive(pid)) continue
        const cmd = getProcessCommandLine(pid)
        const own = cmd && (normForMatch(cmd).includes('--profile e2e') || normForMatch(cmd).includes(normForMatch(tempRoot)) || normForMatch(cmd).includes(normForMatch(autoHome)))
        if (own) kills.push(taskkill(pid, 'e2e host pid from temp heartbeat/request'))
        else kills.push({ pid: Number(pid), ran: false, reason: 'host pid', skipped: 'command line does not look like this e2e run' })
      }
      tracked.kills = kills
      await sleep(500)
      const hbAfter = readJson(heartbeatPath, null)
      if (hbAfter && hbAfter.hostPid && pidAlive(hbAfter.hostPid)) {
        const cmd = getProcessCommandLine(hbAfter.hostPid)
        if (cmd && normForMatch(cmd).includes('--profile e2e')) {
          kills.push(taskkill(hbAfter.hostPid, 'remaining e2e profile host'))
        }
      }
      evidence.process = {
        launcherPid: tracked.launcherPid,
        kills,
        tempKept: process.env.E2E_KEEP === '1',
      }
      const keepTemp = process.env.E2E_KEEP === '1'
      if (!keepTemp) {
        try {
          fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
        } catch (err) {
          record('cleanup', 'fail', 'temp cleanup failed: ' + String(err && err.message || err))
        }
        record('cleanup', 'pass', 'killed own processes (or none alive) and removed temp dir' + (evidenceDir ? '; artifacts copied to evidence dir' : ''))
      } else {
        record('cleanup', 'pass', 'E2E_KEEP=1: kept temp dir ' + tempRoot + '; killed own processes only')
      }

      // Final result + evidence JSON.
      const passed = failureReasons.length === 0 && !abortedReason
      const status = passed ? 'PASS' : 'FAIL'
      const keyParts = []
      if (evidence.initial) keyParts.push('hostPid=' + evidence.initial.hostPid + '->' + (evidence.after && evidence.after.hostPid))
      if (evidence.initial) keyParts.push('bootId=' + String(evidence.initial.bootId).slice(0, 8) + '->' + String(evidence.after && evidence.after.bootId).slice(0, 8))
      if (evidence.marker && evidence.marker.length) keyParts.push('marker=' + JSON.stringify(evidence.marker[evidence.marker.length - 1]))
      if (evidence.screenshots.length) keyParts.push('screenshots=' + evidence.screenshots.map((s) => s.name + '(' + s.width + 'x' + s.height + ',' + s.bytes + 'B)').join(','))
      if (evidenceDir) keyParts.push('evidence=' + evidenceDir)
      if (keepTemp) keyParts.push('temp=' + tempRoot)
      if (!passed) keyParts.push('reasons=' + JSON.stringify(failureReasons.concat(abortedReason ? [abortedReason] : [])))
      const summaryLine = 'SUMMARY E2E ' + status + ' ' + keyParts.join(' ')
      evidence.result = {
        status,
        exitCode: passed ? 0 : 1,
        mode: opts.preflight ? 'preflight' : 'full',
        failureReasons,
        aborted: abortedReason,
        warnings: opts.preflight && evidence.environment.pluginMissing && evidence.environment.pluginMissing.length
          ? ['dsh-auto-restart package incomplete; preflight ran fixture-only: missing ' + evidence.environment.pluginMissing.join(', ')]
          : [],
        summary: summaryLine,
      }
      evidence.finishedAt = new Date().toISOString()
      if (keepTemp || fs.existsSync(tempRoot)) {
        try { writeJsonFile(path.join(tempRoot, 'evidence.json'), evidence) } catch { /* temp may be removed */ }
      }
      if (evidenceDir) {
        try { writeJsonFile(path.join(evidenceDir, 'evidence.json'), evidence) } catch (err) { console.log('[warn] evidence.json write failed: ' + redact(String(err && err.message || err))) }
      }
      console.log(summaryLine)
      return passed ? 0 : 1
    } catch (err) {
      console.log('SUMMARY E2E FAIL reasons=' + JSON.stringify(['finalization error: ' + String(err && err.message || err)]))
      console.error(redact(String(err && err.stack || err)))
      return 1
    }
  }
}

const exitCode = await main()
process.exit(exitCode)
