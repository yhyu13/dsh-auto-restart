#!/usr/bin/env node
// External coding-agent driver for DeepSeek Harness (dsh-auto-restart HTTP API).
// Auth: GET the newest "dsh web: http://127.0.0.1:<port>/?token=..." URL once to obtain
// the dsh-auth cookie, then call the /dsh-auto-restart/* endpoints with that cookie.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function readLatestWebUrl(homeDir = process.env.DSH_AUTO_RESTART_HOME || path.join(os.homedir(), '.dsh', 'auto-restart')) {
  const out = path.join(homeDir, 'host-out.log')
  const text = fs.readFileSync(out, 'utf8')
  const matches = text.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+)/g) || []
  if (!matches.length) throw new Error('no dsh web URL found in ' + out)
  const url = matches[matches.length - 1].replace(/^dsh web: /, '')
  const canonical = new URL(url)
  return { origin: canonical.origin, tokenUrl: url, token: canonical.searchParams.get('token') || '' }
}

export async function createExternalDriver(options = {}) {
  const { origin, tokenUrl } = options.tokenUrl ? splitTokenUrl(options.tokenUrl) : readLatestWebUrl(options.homeDir)
  const fetchImpl = options.fetch || fetch
  // Exchange the token URL for the session cookie (DSH sets dsh-auth-* on the HTML response).
  const probe = await fetchImpl(tokenUrl, { redirect: 'manual' })
  const setCookie = typeof probe.headers.getSetCookie === 'function'
    ? probe.headers.getSetCookie()
    : (probe.headers.get('set-cookie') ? [probe.headers.get('set-cookie')] : [])
  const cookie = setCookie.map((value) => String(value).split(';')[0]).filter(Boolean).join('; ')
  if (!cookie) throw new Error('DSH did not set a session cookie for the token URL (HTTP ' + probe.status + ')')
  async function call(method, pathname, body) {
    const response = await fetchImpl(origin + pathname, {
      method,
      headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    let json = null
    try { json = JSON.parse(text) } catch { json = { raw: text } }
    return { status: response.status, json }
  }
  return {
    origin,
    status: () => call('GET', '/dsh-auto-restart/status'),
    restart: (body = {}) => call('POST', '/dsh-auto-restart/restart', body),
    cancel: (body = {}) => call('POST', '/dsh-auto-restart/cancel', body),
    prompt: (body = {}) => call('POST', '/dsh-auto-restart/prompt', body),
  }
}

function splitTokenUrl(tokenUrl) {
  const url = new URL(tokenUrl)
  return { origin: url.origin, tokenUrl, token: url.searchParams.get('token') || '' }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
if (isMain) {
  const [command, ...rest] = process.argv.slice(2)
  const arg = (name) => { const i = rest.indexOf('--' + name); return i >= 0 ? rest[i + 1] : undefined }
  const body = {}
  for (const name of ['reason', 'sessionId', 'continuePrompt', 'cwd', 'requestId', 'prompt', 'mode', 'clientTimeZone']) {
    const value = arg(name)
    if (value !== undefined) body[name] = value
  }
  createExternalDriver().then(async (driver) => {
    let result
    if (command === 'status') result = await driver.status()
    else if (command === 'restart') result = await driver.restart(body)
    else if (command === 'cancel') result = await driver.cancel(body)
    else if (command === 'prompt') result = await driver.prompt(body)
    else { console.error('usage: external-driver.mjs <status|restart|cancel|prompt> [--sessionId ...] [--prompt ...] [--continuePrompt ...]'); process.exitCode = 2; return }
    console.log(JSON.stringify(result.json, null, 2))
  }).catch((error) => { console.error(error.message); process.exitCode = 1 })
}
