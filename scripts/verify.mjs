#!/usr/bin/env node
// S0 acceptance verifier for spec 001-dsh-auto-restart-resume.
// Usage: node scripts/verify.mjs [--negative] [--quick] [--no-write]
//   --negative : run a deliberately failing check to prove the verifier can fail (expected exit 1)
//   --quick    : skip slow tests (npm test + real-process integration)
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pkgRoot = path.resolve(here, '..')
const ws = path.resolve(pkgRoot, '..')
const specDir = path.join(ws, 'specs', '001-dsh-auto-restart-resume')
const evidenceDir = path.join(specDir, 'evidence')
const args = process.argv.slice(2)
const negative = args.includes('--negative')
const quick = args.includes('--quick')
const noWrite = args.includes('--no-write')
const checks = []
function add(id, status, detail, evidence) {
  checks.push({ id, status, detail: String(detail || '').slice(0, 1200), evidence: evidence || null })
  console.log((status === 'pass' ? 'PASS ' : status === 'skip' ? 'SKIP ' : 'FAIL ') + id + ' :: ' + String(detail || '').slice(0, 300))
}
const exists = (p) => { try { return fs.statSync(p).isFile() } catch { return false } }
const size = (p) => { try { return fs.statSync(p).size } catch { return 0 } }
const readJson = (p, fb = null) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return fb } }
const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
const rel = (p) => path.relative(ws, p).replace(/\\/g, '/')
function runNode(scriptAbs, cwd, extraArgs) {
  const r = spawnSync(process.execPath, [scriptAbs, ...(extraArgs || [])], { cwd, encoding: 'utf8', timeout: 180000, windowsHide: true })
  return { status: r.status, signal: r.signal, stdout: String(r.stdout || ''), stderr: String(r.stderr || ''), error: r.error ? String(r.error) : null }
}
function runNpmTest() {
  const cmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const r = spawnSync(cmd, ['test'], { cwd: pkgRoot, encoding: 'utf8', timeout: 180000, shell: process.platform === 'win32', windowsHide: true })
  return { status: r.status, stdout: String(r.stdout || ''), stderr: String(r.stderr || ''), error: r.error ? String(r.error) : null }
}
function pngInfo(file) {
  try {
    const b = fs.readFileSync(file)
    if (b.length < 24 || b.toString('ascii', 1, 4) !== 'PNG') return null
    return { width: b.readUInt32BE(16), height: b.readUInt32BE(20), bytes: b.length }
  } catch { return null }
}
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
function listFilesRecursive(dir, acc = []) {
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return acc }
  for (const e of entries) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) listFilesRecursive(p, acc)
    else acc.push(p)
  }
  return acc
}

// 1) Negative self-test proves the verifier can fail.
if (negative) {
  add('negative-self-test', 'fail', 'deliberate failure: this check must make verify exit 1 (proves the verifier is not always-green)')
  finish()
}

// 2) Unit tests
if (quick) add('unit-npm-test', 'skip', 'skipped by --quick')
else {
  const r = runNpmTest()
  const m = r.stdout.match(/# tests (\d+)[\s\S]*?# pass (\d+)[\s\S]*?# fail (\d+)/)
  add('unit-npm-test', r.status === 0 && m && Number(m[3]) === 0 ? 'pass' : 'fail',
    'exit=' + r.status + (m ? ' tests=' + m[1] + ' pass=' + m[2] + ' fail=' + m[3] : ' summary-not-found') + ' stderr=' + r.stderr.slice(-300))
}

// 3) Real-process integration test
if (quick) add('integration-real-process', 'skip', 'skipped by --quick')
else {
  const r = runNode(path.join(pkgRoot, 'test', 'integration', 'run-integration.mjs'), pkgRoot)
  const pass = r.status === 0 && /INTEGRATION PASS/.test(r.stdout)
  const m = r.stdout.match(/INTEGRATION PASS checks=(\d+)/)
  add('integration-real-process', pass ? 'pass' : 'fail', 'exit=' + r.status + (m ? ' checks=' + m[1] : '') + ' tail=' + (r.stdout + r.stderr).slice(-500))
}

// 4) Isolated DSH e2e evidence: ONLY the newest evidence dir, must PASS and match current source fingerprint
const e2eRoot = path.join(evidenceDir, 'e2e')
let e2eDirs = []
try { e2eDirs = fs.readdirSync(e2eRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(e2eRoot, e.name)).filter((d) => exists(path.join(d, 'evidence.json'))).sort((a, b) => fs.statSync(path.join(b, 'evidence.json')).mtimeMs - fs.statSync(path.join(a, 'evidence.json')).mtimeMs) } catch {}
if (e2eDirs.length === 0) add('e2e-evidence', 'fail', 'no evidence dir under ' + rel(e2eRoot))
else {
  const latestDir = e2eDirs[0]
  const ev = readJson(path.join(latestDir, 'evidence.json'), null)
  const steps = ev ? (ev.checks || ev.steps || []) : []
  const phase2Shot = ev ? (ev.screenshots || []).find((s) => /phase2/.test(s.name || '')) : null
  const shotInfo = phase2Shot ? pngInfo(path.join(latestDir, phase2Shot.name)) : null
  const hasPhase2 = steps.some((s) => s.id === 'phase2-marker' && s.status === 'pass') && steps.some((s) => s.id === 'ui-phase2' && s.status === 'pass') && steps.some((s) => s.id === 'session-log' && s.status === 'pass')
  const currentFp = computeCodeFingerprint(pkgRoot)
  const fpOk = Boolean(ev && ev.codeFingerprint && ev.codeFingerprint.algorithm === 'sha256' && ev.codeFingerprint.hash === currentFp.hash)
  const ok = Boolean(ev && ev.result && ev.result.status === 'PASS' && ev.result.exitCode === 0 && steps.length >= 20 && steps.every((s) => s.status === 'pass') && hasPhase2 && shotInfo && shotInfo.width === 1440 && shotInfo.height === 1080 && fpOk)
  add('e2e-evidence', ok ? 'pass' : 'fail', 'latestDir=' + rel(latestDir) + ' (dirs=' + e2eDirs.length + ') result=' + (ev && ev.result ? ev.result.status + '/' + ev.result.exitCode : 'missing') + ' steps=' + steps.length + ' allPass=' + (steps.length > 0 && steps.every((s) => s.status === 'pass')) + ' phase2Checks=' + hasPhase2 + ' fingerprintMatch=' + fpOk + ' currentHash=' + currentFp.hash.slice(0, 12) + ' evidenceHash=' + (ev && ev.codeFingerprint ? String(ev.codeFingerprint.hash).slice(0, 12) : 'none'), rel(latestDir))
}

// 5) Workbench self-check + negative self-test
const wbCheck = path.join(ws, 'workbench', 'check-workbench.mjs')
if (!exists(wbCheck)) add('workbench-self-check', 'fail', 'missing workbench/check-workbench.mjs')
else {
  const r = runNode(wbCheck, ws)
  add('workbench-self-check', r.status === 0 ? 'pass' : 'fail', 'exit=' + r.status + ' tail=' + (r.stdout + r.stderr).slice(-400))
  const rn = runNode(wbCheck, ws, ['--self-test'])
  add('workbench-negative-self-test', rn.status === 0 ? 'pass' : 'fail', 'exit=' + rn.status + ' tail=' + (rn.stdout + rn.stderr).slice(-300))
}

// 6) Required docs / artifacts
const required = [
  ['specs/001-dsh-auto-restart-resume/spec.md', 2000],
  ['specs/001-dsh-auto-restart-resume/plan.md', 2000],
  ['specs/001-dsh-auto-restart-resume/tasks.md', 1500],
  ['specs/001-dsh-auto-restart-resume/research.md', 2000],
  ['specs/001-dsh-auto-restart-resume/data-model.md', 1500],
  ['specs/001-dsh-auto-restart-resume/evidence.md', 1500],
  ['specs/001-dsh-auto-restart-resume/dependencies.md', 500],
  ['specs/001-dsh-auto-restart-resume/sessions.md', 800],
  ['specs/001-dsh-auto-restart-resume/contracts/tools.md', 1000],
  ['specs/001-dsh-auto-restart-resume/contracts/files-and-supervisor.md', 1500],
  ['specs/001-dsh-auto-restart-resume/quickstart.md', 500],
  ['docs/PRODUCT-MANUAL.md', 5000],
  ['docs/TECHNICAL-MANUAL.md', 5000],
  ['HANDOFF.md', 3000],
  ['workbench/index.html', 20000],
  ['deliverables/v1/README.md', 1000],
]
const missingDocs = required.filter(([p, min]) => !exists(path.join(ws, p)) || size(path.join(ws, p)) < min)
add('required-docs', missingDocs.length === 0 ? 'pass' : 'fail', missingDocs.length ? 'bad/missing: ' + missingDocs.map((x) => x[0] + '(' + size(path.join(ws, x[0])) + ')').join(', ') : required.length + ' files present')

// 7) Tasks all checked
const tasksPath = path.join(specDir, 'tasks.md')
const tasksText = exists(tasksPath) ? fs.readFileSync(tasksPath, 'utf8') : ''
const taskRows = tasksText.split(/\r?\n/).map((l) => l.match(/^- \[( |x|~)\] (T\d+)/)).filter(Boolean)
const unchecked = taskRows.filter((m) => m[1] !== 'x').map((m) => m[2])
const taskIds = new Set(taskRows.map((m) => m[2]))
const missingTaskIds = []
for (let i = 1; i <= 22; i++) { const id = 'T' + String(i).padStart(3, '0'); if (!taskIds.has(id)) missingTaskIds.push(id) }
add('tasks-all-done', taskRows.length === 22 && unchecked.length === 0 && missingTaskIds.length === 0 ? 'pass' : 'fail', 'tasks=' + taskRows.length + ' unchecked=' + unchecked.join(',') + ' missing=' + missingTaskIds.join(','))

// 8) Screenshots
const shotSpecs = [
  ['docs/screenshots/workbench-v1-initial.png', 1000, 1000],
  ['docs/screenshots/workbench-v1-final.png', 1000, 1000],
  ['docs/screenshots/workbench-v1-mobile-390.png', 300, 1000],
  ['docs/screenshots/e2e-01-start.png', 1400, 1000],
  ['docs/screenshots/e2e-02-phase1.png', 1400, 1000],
  ['docs/screenshots/e2e-03-phase2.png', 1400, 1000],
]
const badShots = []
const shotDetails = []
for (const [p, minW, minH] of shotSpecs) {
  const info = pngInfo(path.join(ws, p))
  shotDetails.push(p.split('/').pop() + '=' + (info ? info.width + 'x' + info.height + '/' + info.bytes + 'B' : 'missing'))
  if (!info || info.width < minW || info.height < minH || info.bytes < 10000) badShots.push(p)
}
add('screenshots', badShots.length === 0 ? 'pass' : 'fail', shotDetails.join(' '))

// 9) Versioned deliverables: links resolve + manifest hashes
const v1 = path.join(ws, 'deliverables', 'v1')
const v1Readme = path.join(v1, 'README.md')
if (!exists(v1Readme)) add('deliverables-links', 'fail', 'missing deliverables/v1/README.md')
else {
  const text = fs.readFileSync(v1Readme, 'utf8')
  const links = [...text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)].map((m) => m[1]).filter((u) => !/^https?:|^mailto:|^#/.test(u))
  const broken = []
  for (const l of links) {
    const clean = decodeURIComponent(l.split('#')[0])
    const target = path.resolve(v1, clean)
    if (!exists(target) && !fs.existsSync(target)) broken.push(l)
  }
  const manifestPath = path.join(v1, 'MANIFEST.sha256.json')
  let manifestBad = []
  const manifest = readJson(manifestPath, null)
  if (!manifest || !Array.isArray(manifest.files)) manifestBad.push('manifest missing')
  else {
    for (const f of manifest.files) {
      const p = path.join(v1, f.path)
      if (!exists(p)) manifestBad.push('missing:' + f.path)
      else if (sha256(p) !== f.sha256) manifestBad.push('hash:' + f.path)
    }
  }
  const ok = links.length >= 8 && broken.length === 0 && manifestBad.length === 0
  add('deliverables-links', ok ? 'pass' : 'fail', 'links=' + links.length + ' broken=' + (broken.slice(0, 5).join(',') || 'none') + ' manifest=' + (manifestBad.slice(0, 5).join(',') || 'ok'))
}

// 10) Council/self review records (3 distinct models, R1 files, R2 convergence for every blocker id, no placeholders)
const reviewDir = path.join(specDir, 'review')
const readRev = (f) => { try { return fs.readFileSync(path.join(reviewDir, f), 'utf8') } catch { return null } }
const r1Required = ['council-r1-arch.md', 'council-r1-security.md', 'council-r1-minimal.md']
const missingReview = [...r1Required, 'self-review.md', 'council-r2.md'].filter((f) => readRev(f) === null)
const modelPatterns = [[/deepseek-v4-pro|deepseek-v4\.pro/i, 'deepseek-v4-pro'], [/\bdeepseek-flash\b/i, 'deepseek-flash'], [/\bd3-ultra\b/i, 'd3-ultra'], [/\bd3-turbo\b/i, 'd3-turbo']]
const declaredModels = []
const r1Bad = []
const blockerIds = new Set()
for (const f of r1Required) {
  const t = readRev(f)
  if (t === null) continue
  if (!/Verdict/i.test(t)) r1Bad.push(f + ':no-verdict')
  if (!/blocker/i.test(t)) r1Bad.push(f + ':no-blockers')
  const ids = [...t.matchAll(/\b(?:ARCH|SEC|MIN2?)[- ]?\d+\b/g)].map((m) => m[0].replace(/ /g, '-'))
  if (ids.length === 0) r1Bad.push(f + ':no-blocker-ids')
  for (const id of ids) blockerIds.add(id)
  const head = t.split(/\r?\n/).slice(0, 45).join('\n')
  let mm = head.match(/model\s*[:：]\s*([A-Za-z0-9._\/-]+)/i)
  let mname = mm ? mm[1] : null
  if (mname) mname = mname.replace(/[.。]+$/, '').split('/').filter(Boolean).pop()
  if (!mname) { for (const [re, name] of modelPatterns) if (re.test(head)) { mname = name; break } }
  if (mname) declaredModels.push({ file: f, model: mname })
  else r1Bad.push(f + ':no-model')
}
const uniqueModels = new Set(declaredModels.map((d) => d.model))
const r2Text = readRev('council-r2.md') || ''
const r2Placeholders = /待填写|待返回|待 R1 后|待 R1|R1 报告：待|极简席的 R1\/R2 记录仍需/.test(r2Text)
const r2Unresolved = []
for (const id of blockerIds) {
  const idx = r2Text.indexOf(id)
  if (idx === -1) { r2Unresolved.push(id + ':missing'); continue }
  const seg = r2Text.slice(idx, idx + 160)
  if (!/(已解决|已收敛|明确拒绝|已披露|CONVERGED|已修复|接受为)/i.test(seg)) r2Unresolved.push(id + ':no-status')
}
const r2Converged = /CONVERGED/i.test(r2Text)
const reviewOk = missingReview.length === 0 && r1Bad.length === 0 && uniqueModels.size >= 2 && !r2Placeholders && r2Unresolved.length === 0 && r2Converged
add('review-records', reviewOk ? 'pass' : 'fail', 'missing=' + (missingReview.join(',') || 'none') + ' r1Bad=' + (r1Bad.join(',') || 'none') + ' declaredModels=' + declaredModels.map((d) => d.file.replace('council-r1-', '').replace('.md', '') + ':' + d.model).join(',') + ' uniqueModels=' + [...uniqueModels].join('/') + ' blockerIds=' + blockerIds.size + ' r2Placeholders=' + r2Placeholders + ' r2Unresolved=' + (r2Unresolved.slice(0, 6).join(',') || 'none') + ' r2Converged=' + r2Converged)
const distinctOk = uniqueModels.size >= 3
add('council-distinct-models', distinctOk ? 'pass' : 'fail', 'distinctModels=' + uniqueModels.size + ' [' + [...uniqueModels].join(', ') + '] declared=' + declaredModels.map((d) => d.file.replace('council-r1-', '').replace('.md', '') + ':' + d.model).join(',') + (distinctOk ? '' : ' — A6 NOT FULLY MET: 3 seats returned but only 2 distinct models; third distinct routes blocked (vllm-sr d3-ultra/d3-turbo declined by router safety guard; xd/local-kilo/local-claude-code/local-cursor-cli/local-copilot-cli/local-qoder failed; Kilo free models hung or produced invalid output; no Ollama/Codex).'))

// 10b) Acceptance A1-A8 traceability (definitions in spec §9 and evidence E8)
{
  const specText = exists(path.join(specDir, 'spec.md')) ? fs.readFileSync(path.join(specDir, 'spec.md'), 'utf8') : ''
  const evText = exists(path.join(specDir, 'evidence.md')) ? fs.readFileSync(path.join(specDir, 'evidence.md'), 'utf8') : ''
  const missingA = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8'].filter((id) => !new RegExp('\\b' + id + '\\b').test(specText) || !new RegExp('\\b' + id + '\\b').test(evText))
  add('acceptance-traceability', missingA.length === 0 ? 'pass' : 'fail', missingA.length ? 'A1-A8 missing in spec/evidence: ' + missingA.join(',') : 'A1-A8 defined in spec §9 and traced in evidence E8')
}

// 11) Leak scan: raw tokenized URLs in repo evidence/deliverables
const leakRoots = [evidenceDir, v1, path.join(ws, 'workbench'), path.join(ws, 'docs')].filter((d) => fs.existsSync(d))
const leakRe = /[?&]token=(?!\[REDACTED\])([A-Za-z0-9_-]{12,})/
const leakHits = []
for (const rootDir of leakRoots) {
  for (const f of listFilesRecursive(rootDir)) {
    if (/\.(png|jpg|jpeg|webp|gz|tgz|zst)$/i.test(f)) continue
    let content = ''
    try { content = fs.readFileSync(f, 'utf8') } catch { continue }
    if (leakRe.test(content)) leakHits.push(rel(f))
  }
}
add('no-raw-token-leak', leakHits.length === 0 ? 'pass' : 'fail', leakHits.length ? 'hits: ' + leakHits.slice(0, 8).join(', ') : 'no raw token=[...] in evidence/deliverables/workbench/docs')

// 12) Desktop profile safety record
const desktopDryRunEvidence = /hash_unchanged=True/.test(exists(path.join(evidenceDir, '..', 'evidence.md')) ? fs.readFileSync(path.join(evidenceDir, '..', 'evidence.md'), 'utf8') : '')
add('desktop-untouched-record', desktopDryRunEvidence ? 'pass' : 'fail', desktopDryRunEvidence ? 'MANUAL RECORD (text attestation in evidence.md): real Desktop DryRun hash_unchanged=True; verify does not re-hash the user profile' : 'evidence.md missing Desktop DryRun hash record')

finish()

function finish() {
  const failed = checks.filter((c) => c.status === 'fail')
  const skipped = checks.filter((c) => c.status === 'skip')
  const passed = checks.filter((c) => c.status === 'pass')
  const verdict = failed.length === 0 ? 'PASS' : 'FAIL'
  console.log('VERIFY ' + verdict + ' pass=' + passed.length + ' fail=' + failed.length + ' skip=' + skipped.length + ' total=' + checks.length)
  const report = { spec: '001-dsh-auto-restart-resume', generatedAt: new Date().toISOString(), mode: negative ? 'negative-self-test' : quick ? 'quick' : 'full', verdict, pass: passed.length, fail: failed.length, skip: skipped.length, total: checks.length, checks }
  if (!noWrite) {
    try {
      fs.mkdirSync(evidenceDir, { recursive: true })
      const out = path.join(evidenceDir, negative ? 'verify-negative-report.json' : 'verify-report.json')
      fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n')
      console.log('report: ' + rel(out))
    } catch (e) { console.log('report write failed: ' + e.message) }
  }
  process.exit(failed.length === 0 ? 0 : 1)
}