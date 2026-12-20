#!/usr/bin/env node
// Install / uninstall dsh-auto-restart into a DSH profile (default: desktop).
// Usage: node install-desktop.mjs [--dry-run] [--uninstall] [--profile-dir <dir>] [--local-plugins-dir <dir>] [--source-dir <dir>]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const pluginName = 'dsh-auto-restart'
const here = path.dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
function takeFlag(name) { return args.includes(name) }
function takeOption(name, fallback) {
  const i = args.indexOf(name)
  if (i === -1) return fallback
  if (i + 1 >= args.length) fail('missing value for ' + name)
  return args[i + 1]
}
function say(msg) { console.log('[dsh-auto-restart] ' + msg) }
function fail(msg) { console.error('[dsh-auto-restart] ERROR: ' + msg); process.exit(1) }

const dryRun = takeFlag('--dry-run')
const uninstall = takeFlag('--uninstall')
const profileDir = path.resolve(takeOption('--profile-dir', path.join(os.homedir(), '.dsh', 'profiles', 'desktop')))
const localPluginsDir = path.resolve(takeOption('--local-plugins-dir', path.join(os.homedir(), '.dsh', 'local-plugins')))
const sourceDir = path.resolve(takeOption('--source-dir', path.resolve(here, '..')))
const profilePkgPath = path.join(profileDir, 'package.json')
const linkDir = path.join(localPluginsDir, pluginName)
const nmLink = path.join(profileDir, 'node_modules', pluginName)
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')) }
function writeJsonAtomic(file, value) {
  const tmp = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, file)
}
function linkType(p) {
  try { const st = fs.lstatSync(p); return st.isSymbolicLink() ? 'link' : (st.isDirectory() ? 'dir' : 'file') } catch { return 'missing' }
}
function linkTarget(p) {
  try { return path.resolve(path.dirname(p), fs.readlinkSync(p)) } catch { return '' }
}
function removeLinkSafe(p) {
  const lt = linkType(p)
  if (lt !== 'link') fail('refusing to remove non-link path: ' + p)
  try { fs.unlinkSync(p) } catch { fs.rmdirSync(p) }
}
function validateSource(dir) {
  const pkgPath = path.join(dir, 'package.json')
  if (!fs.existsSync(pkgPath)) fail('source package.json not found: ' + dir)
  const pkg = readJson(pkgPath)
  if (pkg.name !== pluginName) fail('source dir is not ' + pluginName + ' (name=' + pkg.name + ')')
  for (const rel of ['index.js', 'cordis.patch.yml', 'src/plugin/index.mjs', 'src/supervisor/main.mjs']) {
    if (!fs.existsSync(path.join(dir, rel))) fail('source missing required file: ' + rel)
  }
}
function copyPlugin(src, dest) {
  fs.mkdirSync(dest, { recursive: true })
  const top = ['package.json', 'index.js', 'cordis.patch.yml', 'README.md']
  for (const f of top) if (fs.existsSync(path.join(src, f))) fs.copyFileSync(path.join(src, f), path.join(dest, f))
  for (const d of ['src', 'scripts']) {
    const from = path.join(src, d)
    if (fs.existsSync(from)) fs.cpSync(from, path.join(dest, d), { recursive: true })
  }
}
function ensureParentDirs(p) { fs.mkdirSync(path.dirname(p), { recursive: true }) }

say('mode: ' + (dryRun ? 'DRY-RUN' : uninstall ? 'UNINSTALL' : 'INSTALL'))
say('profile dir: ' + profileDir)
say('local plugins dir: ' + localPluginsDir)
say('source dir: ' + sourceDir)
if (!fs.existsSync(profilePkgPath)) fail('profile package.json not found: ' + profilePkgPath)
const profile = readJson(profilePkgPath)
if (!profile.dependencies || typeof profile.dependencies !== 'object') profile.dependencies = {}
if (!profile.dsh || typeof profile.dsh !== 'object') profile.dsh = {}
if (!profile.dsh.profile || typeof profile.dsh.profile !== 'object') profile.dsh.profile = {}
if (!Array.isArray(profile.dsh.profile.bundles)) profile.dsh.profile.bundles = []

if (uninstall) {
  const backup = profilePkgPath + '.bak-' + stamp + '-dsh-auto-restart'
  delete profile.dependencies[pluginName]
  profile.dsh.profile.bundles = profile.dsh.profile.bundles.filter((b) => b !== pluginName)
  if (linkType(nmLink) !== 'missing') {
    if (dryRun) say('would remove node_modules link: ' + nmLink + ' (type=' + linkType(nmLink) + ')')
    else if (linkType(nmLink) === 'link') { removeLinkSafe(nmLink); say('removed link: ' + nmLink) }
    else say('WARN: ' + nmLink + ' is not a link (' + linkType(nmLink) + '); leaving untouched')
  }
  if (fs.existsSync(linkDir)) {
    const dst = linkDir + '.bak-' + stamp
    if (dryRun) say('would move local plugin copy to: ' + dst)
    else { fs.renameSync(linkDir, dst); say('moved local plugin copy to: ' + dst) }
  }
  if (dryRun) say('would update profile package.json (remove dependency + bundle) and backup to ' + backup)
  else { fs.copyFileSync(profilePkgPath, backup); writeJsonAtomic(profilePkgPath, profile); say('updated profile package.json (backup: ' + backup + ')') }
  say('Uninstall complete. Fully quit and restart DeepSeek Harness.')
  process.exit(0)
}

validateSource(sourceDir)
const backup = profilePkgPath + '.bak-' + stamp + '-dsh-auto-restart'
if (fs.existsSync(linkDir)) {
  const old = linkDir + '.bak-' + stamp
  if (dryRun) say('would move existing plugin copy to ' + old)
  else { fs.renameSync(linkDir, old); say('moved old plugin copy to: ' + old) }
}
if (dryRun) say('would copy ' + sourceDir + ' -> ' + linkDir)
else { fs.mkdirSync(localPluginsDir, { recursive: true }); copyPlugin(sourceDir, linkDir); say('copied plugin to: ' + linkDir) }

const linkSpec = 'link:' + linkDir.replace(/\\/g, '/')
profile.dependencies[pluginName] = linkSpec
if (!profile.dsh.profile.bundles.includes(pluginName)) profile.dsh.profile.bundles.push(pluginName)
if (dryRun) say('would update profile package.json: dependencies[' + pluginName + ']=' + linkSpec + '; bundles+=' + pluginName + '; backup=' + backup)
else { fs.copyFileSync(profilePkgPath, backup); writeJsonAtomic(profilePkgPath, profile); say('updated profile package.json (backup: ' + backup + ')') }

const existingType = linkType(nmLink)
if (existingType !== 'missing') {
  const same = existingType === 'link' && linkTarget(nmLink).toLowerCase() === path.resolve(linkDir).toLowerCase()
  if (same) say('node_modules link already points to plugin: ' + nmLink)
  else if (dryRun) say('would replace node_modules entry at ' + nmLink + ' (type=' + existingType + ')')
  else {
    if (existingType === 'link') removeLinkSafe(nmLink)
    else { fs.renameSync(nmLink, nmLink + '.bak-' + stamp); say('moved non-link node_modules entry to ' + nmLink + '.bak-' + stamp) }
    ensureParentDirs(nmLink)
    fs.symlinkSync(linkDir, nmLink, 'junction')
    say('created junction: ' + nmLink + ' -> ' + linkDir)
  }
} else if (dryRun) say('would create junction: ' + nmLink + ' -> ' + linkDir)
else {
  ensureParentDirs(nmLink)
  fs.symlinkSync(linkDir, nmLink, 'junction')
  say('created junction: ' + nmLink + ' -> ' + linkDir)
}

if (dryRun) say('DRY-RUN complete: no files changed. Re-run without --dry-run to install.')
else {
  say('INSTALL complete. Next: fully quit and restart DeepSeek Harness once.')
  say('After restart, tools dsh_restart / dsh_resume_register / dsh_restart_cancel / dsh_restart_status should be available.')
  say('State/logs live under %USERPROFILE%\\.dsh\\auto-restart (override with DSH_AUTO_RESTART_HOME).')
  say('Rollback: run this script with --uninstall, then restart DeepSeek Harness.')
}
