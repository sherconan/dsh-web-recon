/**
 * Reconnaissance: watch what a page actually does, then distil it.
 *
 * The premise of this plugin is that clicking through a web system by looking
 * at screenshots is the most expensive way to automate it, and the least
 * reliable. Underneath the buttons there is an HTTP API; underneath the pixels
 * there is an accessibility tree. Both are cheap and stable. This module
 * captures both once, and reduces them to something small enough to keep.
 *
 * What leaves this module is a summary. Raw request logs and full trees stay
 * here — surfacing them would reintroduce the very cost we are removing.
 */

import { assertAuthorized } from './browser.js'

/** Request types that represent an application API call rather than an asset. */
const API_TYPES = new Set(['XHR', 'Fetch'])

/** Headers that carry authority, and which a replay must therefore reproduce. */
const AUTH_HEADERS = [
  'authorization', 'cookie', 'x-csrf-token', 'x-xsrf-token', 'x-auth-token',
  'x-api-key', 'x-access-token', 'x-requested-with', 'x-tenant-id',
]

/**
 * Third-party services that appear on nearly every page and never carry the
 * application's own data. Excluded as noise rather than reported.
 */
const NOISE_DOMAINS = [
  'google-analytics.com', 'googletagmanager.com', 'doubleclick.net', 'google.com',
  'gstatic.com', 'googleapis.com', 'facebook.net', 'facebook.com', 'hotjar.com',
  'sentry.io', 'segment.com', 'segment.io', 'newrelic.com', 'nr-data.net',
  'cookiebot.com', 'usercentrics.eu', 'onetrust.com', 'cloudflareinsights.com',
  'clarity.ms', 'baidu.com', 'cnzz.com', 'umeng.com', 'growingio.com', 'sensorsdata.cn',
]

/** Multi-part public suffixes we meet often enough to matter. */
const TWO_PART_TLDS = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'co.jp', 'or.jp', 'ne.jp',
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'com.hk', 'com.tw',
  'com.au', 'com.br', 'com.sg', 'co.kr', 'co.in', 'com.mx',
])

/**
 * Approximate the registrable domain, so that a UI on app.example.com and its
 * API on api.example.com are recognised as one system.
 *
 * Deliberately a heuristic, not a public-suffix database: a dependency-free
 * plugin cannot ship the real list, and being wrong here costs an endpoint
 * being labelled external rather than anything unsafe.
 */
export function registrableDomain(hostname) {
  const labels = String(hostname).toLowerCase().split('.')
  if (labels.length <= 2) return labels.join('.')
  const lastTwo = labels.slice(-2).join('.')
  return TWO_PART_TLDS.has(lastTwo) ? labels.slice(-3).join('.') : lastTwo
}

const isNoise = (hostname) =>
  NOISE_DOMAINS.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`))

/** Interactive roles worth remembering from the accessibility tree. */
const USEFUL_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio',
  'tab', 'menuitem', 'listbox', 'switch', 'slider',
])

/**
 * Collapse volatile path segments so that /orders/88213 and /orders/88214
 * describe one endpoint rather than two.
 */
export function normalizePath(pathname) {
  return pathname
    .split('/')
    .map((segment) => {
      if (/^\d+$/.test(segment)) return ':id'
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) return ':uuid'
      if (/^[0-9a-f]{24,}$/i.test(segment)) return ':hash'
      return segment
    })
    .join('/')
}

/**
 * Run one reconnaissance pass over a URL.
 *
 * @param connection live CdpConnection
 * @param url page to visit — must already be authorised
 * @param options.settleMs how long to keep listening after load, for lazy XHR
 * @param options.interact optional CSS selector to click once, to reveal the
 *        calls a specific action makes
 */
export async function recon(connection, url, { settleMs = 4_000, interact = null } = {}) {
  const origin = await assertAuthorized(url)

  const requests = new Map() // requestId -> record
  const statuses = new Map() // requestId -> status

  // Declared before the listener is registered: the listener closes over
  // sessionId, and a temporal-dead-zone reference would be swallowed silently
  // by the connection's per-listener error guard.
  let sessionId
  let targetId

  const detach = connection.on((method, params, session) => {
    if (session !== sessionId) return
    if (method === 'Network.requestWillBeSent') {
      const request = params.request ?? {}
      requests.set(params.requestId, {
        method: request.method,
        url: request.url,
        type: params.type,
        headers: request.headers ?? {},
        hasBody: Boolean(request.postData),
        bodyBytes: request.postData ? request.postData.length : 0,
      })
    } else if (method === 'Network.responseReceived') {
      statuses.set(params.requestId, params.response?.status ?? null)
    }
  })

  let title = null
  let finalUrl = url
  let axNodes = []

  try {
    ({ sessionId, targetId } = await connection.openTab('about:blank'))
    await connection.send('Network.enable', {}, sessionId)
    await connection.send('Page.enable', {}, sessionId)
    await connection.send('Runtime.enable', {}, sessionId)

    await connection.send('Page.navigate', { url }, sessionId)
    await new Promise((resolve) => setTimeout(resolve, settleMs))

    if (interact) {
      // A single scripted click, to surface the calls one action triggers.
      await connection.send('Runtime.evaluate', {
        expression: `document.querySelector(${JSON.stringify(interact)})?.click()`,
        awaitPromise: false,
      }, sessionId)
      await new Promise((resolve) => setTimeout(resolve, settleMs))
    }

    const info = await connection.send('Runtime.evaluate', {
      expression: 'JSON.stringify({ title: document.title, url: location.href })',
      returnByValue: true,
    }, sessionId)
    try {
      const parsed = JSON.parse(info.result?.value ?? '{}')
      title = parsed.title ?? null
      finalUrl = parsed.url ?? url
    } catch { /* title is cosmetic */ }

    try {
      await connection.send('Accessibility.enable', {}, sessionId)
      const tree = await connection.send('Accessibility.getFullAXTree', {}, sessionId)
      axNodes = tree.nodes ?? []
    } catch {
      // Some pages refuse the AX tree; the API findings still stand.
    }
  } finally {
    detach()
    if (targetId) await connection.closeTab(targetId)
  }

  return distil({ origin, url: finalUrl, title, requests, statuses, axNodes })
}

/** Reduce the captured traffic and tree into the playbook-shaped summary. */
function distil({ origin, url, title, requests, statuses, axNodes }) {
  const endpoints = new Map()
  const systemDomain = registrableDomain(new URL(origin).hostname)
  let noiseCount = 0

  for (const [requestId, record] of requests) {
    if (!API_TYPES.has(record.type)) continue
    let parsed
    try {
      parsed = new URL(record.url)
    } catch {
      continue
    }
    if (isNoise(parsed.hostname)) {
      noiseCount += 1
      continue
    }
    // Same registrable domain, or a different one: both are the application's
    // real API surface. A separate API host is the norm for a SPA, and dropping
    // it would discard exactly what reconnaissance is for.
    const external = registrableDomain(parsed.hostname) !== systemDomain
    const key = `${record.method} ${parsed.host}${normalizePath(parsed.pathname)}`
    const existing = endpoints.get(key)
    const auth = AUTH_HEADERS.filter((header) =>
      Object.keys(record.headers).some((name) => name.toLowerCase() === header),
    )
    if (existing) {
      existing.count += 1
      for (const a of auth) existing.auth.add(a)
      continue
    }
    endpoints.set(key, {
      method: record.method,
      host: parsed.host,
      external,
      path: normalizePath(parsed.pathname),
      sample: `${parsed.pathname}${parsed.search}`,
      query: [...parsed.searchParams.keys()],
      auth: new Set(auth),
      hasBody: record.hasBody,
      status: statuses.get(requestId) ?? null,
      count: 1,
    })
  }

  // Interactive controls, keyed by their accessible name — the stable handle.
  const controls = []
  for (const node of axNodes) {
    const role = node.role?.value
    if (!USEFUL_ROLES.has(role)) continue
    const name = node.name?.value?.trim()
    if (!name) continue
    if (controls.length >= 40) break
    controls.push({ role, name: name.slice(0, 60) })
  }

  const authMechanisms = new Set()
  for (const endpoint of endpoints.values()) {
    for (const header of endpoint.auth) authMechanisms.add(header)
  }

  return {
    origin,
    systemDomain,
    url,
    title,
    endpoints: [...endpoints.values()]
      .map((e) => ({ ...e, auth: [...e.auth] }))
      .sort((a, b) => b.count - a.count),
    apiHosts: [...new Set([...endpoints.values()].map((e) => e.host))],
    controls,
    authMechanisms: [...authMechanisms],
    noiseCount,
    axNodeCount: axNodes.length,
    totalRequests: requests.size,
  }
}
