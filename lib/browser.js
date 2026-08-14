/**
 * The dedicated automation browser, and the origin allow-list that fences it.
 *
 * Design decision, deliberately conservative: this plugin never touches the
 * user's everyday browser profile. It runs its own Chrome against its own
 * user-data directory, so the only sessions it can ever reach are the ones the
 * user chose to sign into inside it. A prompt-injected page cannot reach a
 * mailbox or a bank that was never logged into here.
 *
 * On top of that, every navigation is checked against an explicit origin
 * allow-list. Reconnaissance on an unauthorised origin is refused, not warned.
 */

import { spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { browserEndpoint, CdpConnection, CdpError } from './cdp.js'
import { sameSite } from './domain.js'

const DEFAULT_PORT = 9339

/** Where this plugin keeps its browser profile, allow-list and playbooks. */
export function stateDir() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'web-recon')
}

const allowlistPath = () => join(stateDir(), 'authorized-origins.json')

/** Chrome locations, in the order we try them. */
const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
]

function findChrome() {
  const configured = process.env.DSH_WEB_RECON_CHROME
  if (configured && existsSync(configured)) return configured
  return CHROME_CANDIDATES.find((path) => existsSync(path)) ?? null
}

/** Normalise any URL to its origin, e.g. https://example.com:8443 */
export function originOf(url) {
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

export async function readAllowlist() {
  try {
    const raw = await readFile(allowlistPath(), 'utf8')
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed.origins) ? parsed : { origins: [] }
  } catch {
    return { origins: [] }
  }
}

/**
 * Authorise one origin. Records who asked and when, so the allow-list doubles
 * as an audit trail rather than an opaque list of permissions.
 */
export async function authorizeOrigin(url, note) {
  const origin = originOf(url)
  if (!origin) throw new CdpError(`无法识别为有效网址：${url}`)
  await mkdir(stateDir(), { recursive: true })
  const current = await readAllowlist()
  if (current.origins.some((entry) => entry.origin === origin)) {
    return { origin, alreadyAuthorized: true }
  }
  current.origins.push({ origin, authorizedAt: new Date().toISOString(), note: note ?? null })
  await writeFile(allowlistPath(), `${JSON.stringify(current, null, 2)}\n`, 'utf8')
  return { origin, alreadyAuthorized: false }
}

export async function revokeOrigin(url) {
  const origin = originOf(url)
  const current = await readAllowlist()
  const before = current.origins.length
  current.origins = current.origins.filter((entry) => entry.origin !== origin)
  await mkdir(stateDir(), { recursive: true })
  await writeFile(allowlistPath(), `${JSON.stringify(current, null, 2)}\n`, 'utf8')
  return { origin, removed: before !== current.origins.length }
}

/**
 * Extend authorisation to API hosts the site itself revealed during
 * reconnaissance — but only those on the same registrable domain.
 *
 * Rationale: a SPA on app.example.com calling api.example.com is one system,
 * and making the user authorise both halves of the same site is friction with
 * no safety gain. A call to an unrelated domain is a different matter and still
 * requires an explicit decision. Each derived entry records where it came from,
 * so the allow-list stays auditable.
 */
export async function authorizeDerivedHosts(hosts, sourceOrigin) {
  const source = originOf(sourceOrigin)
  if (!source) return []
  const sourceHost = new URL(source).hostname
  const added = []
  for (const host of hosts ?? []) {
    const bare = String(host).split(':')[0]
    if (!sameSite(bare, sourceHost)) continue
    const origin = `https://${host}`
    const { alreadyAuthorized } = await authorizeOrigin(origin, `侦察 ${source} 时由该站点自身暴露`)
    if (!alreadyAuthorized) added.push(origin)
  }
  return added
}

/** Throws unless the URL's origin has been authorised. */
export async function assertAuthorized(url) {
  const origin = originOf(url)
  if (!origin) throw new CdpError(`无法识别为有效网址：${url}`)
  const { origins } = await readAllowlist()
  if (!origins.some((entry) => entry.origin === origin)) {
    throw new CdpError(
      `站点 ${origin} 未被授权。本插件只在你显式授权过的站点上工作。\n` +
        `如确需对该站点作业，请先让用户确认，再用 web_site_authorize 授权。`,
    )
  }
  return origin
}

/** Is the dedicated browser already listening? */
async function probe(port) {
  try {
    return await browserEndpoint(port, { timeoutMs: 1_500 })
  } catch {
    return null
  }
}

/**
 * Ensure the dedicated browser is running, and return a CDP connection to it.
 *
 * Headless by default: routine reconnaissance must never throw a window in
 * front of someone who is working. Signing in is the one case that needs a
 * visible window, and it is requested explicitly via `headed`.
 *
 * Both modes share one persistent profile, so a sign-in done once in the headed
 * window is reused by every later headless pass. Chrome refuses two instances
 * on the same profile, so the two modes are mutually exclusive by nature.
 */
export async function connectBrowser({ port = DEFAULT_PORT, launch = true, headed = false } = {}) {
  let endpoint = await probe(port)

  if (!endpoint) {
    if (!launch) throw new CdpError(`专用浏览器未在端口 ${port} 上运行`)
    const chrome = findChrome()
    if (!chrome) {
      throw new CdpError(
        '未找到 Chrome/Chromium/Edge。请安装其一，或用环境变量 DSH_WEB_RECON_CHROME 指定可执行文件路径。',
      )
    }
    const profileDir = join(stateDir(), 'browser-profile')
    await mkdir(profileDir, { recursive: true })
    const child = spawn(
      chrome,
      [
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        // Keep this profile out of the user's signed-in Chrome sync entirely.
        '--disable-sync',
        ...(headed ? [] : ['--headless=new']),
        'about:blank',
      ],
      { detached: true, stdio: 'ignore' },
    )
    child.unref()

    // Poll rather than sleep a fixed amount: cold starts vary a lot.
    for (let attempt = 0; attempt < 30 && !endpoint; attempt += 1) {
      await new Promise((r) => setTimeout(r, 500))
      endpoint = await probe(port)
    }
    if (!endpoint) throw new CdpError(`专用浏览器启动后仍未在端口 ${port} 上就绪`)
  }

  const connection = await CdpConnection.open(endpoint.url)
  return { connection, browser: endpoint.browser, port, profileDir: join(stateDir(), 'browser-profile') }
}

/**
 * Shut the dedicated browser down, if it is running.
 *
 * Needed because headless and headed cannot share a profile at the same time:
 * switching to a visible window for sign-in means closing the headless one.
 */
export async function shutdownBrowser({ port = DEFAULT_PORT } = {}) {
  const endpoint = await probe(port)
  if (!endpoint) return { wasRunning: false }
  const connection = await CdpConnection.open(endpoint.url)
  try {
    await connection.send('Browser.close')
  } catch {
    // A browser that dies mid-request has still done what we asked.
  } finally {
    connection.close()
  }
  // Give the port a moment to free up before anyone relaunches.
  for (let attempt = 0; attempt < 10; attempt += 1) {
    if (!(await probe(port))) break
    await new Promise((r) => setTimeout(r, 300))
  }
  return { wasRunning: true }
}

export { DEFAULT_PORT }
