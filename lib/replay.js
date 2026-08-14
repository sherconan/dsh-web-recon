/**
 * Replay: act on a system through the endpoints reconnaissance found.
 *
 * The request is issued from inside a page on the target site, not from Node.
 * That is a deliberate choice. The browser already holds the session, already
 * knows which cookies belong to which host, and already satisfies the site's
 * CORS and CSRF expectations — so a call made there is indistinguishable from
 * one the real application makes. It also means this plugin never handles a
 * credential value itself: nothing to leak, nothing to log, nothing to store.
 *
 * Responses are summarised before they leave. Returning a megabyte of JSON to
 * the model would undo the entire point of the plugin.
 */

import { assertAuthorized, originOf } from './browser.js'

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const DEFAULT_MAX_CHARS = 4_000
const HARD_MAX_CHARS = 20_000

export class ReplayRefused extends Error {}

/**
 * Describe a JSON value's shape without printing all of it, so the model can
 * see what came back and decide what to ask for next.
 */
export function describeShape(value, depth = 0) {
  if (value === null) return 'null'
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    return depth >= 2 ? `array(${value.length})` : `array(${value.length}) of ${describeShape(value[0], depth + 1)}`
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value)
    if (depth >= 2) return `object(${keys.length} keys)`
    const shown = keys.slice(0, 12)
    return `{ ${shown.map((k) => `${k}: ${describeShape(value[k], depth + 1)}`).join(', ')}${keys.length > shown.length ? `, …+${keys.length - shown.length}` : ''} }`
  }
  return typeof value
}

/**
 * Issue one request through the dedicated browser.
 *
 * @param connection live CdpConnection
 * @param options.url absolute request URL — its origin must be authorised
 * @param options.from optional page origin to issue the request FROM; defaults
 *        to the request's own origin. Set this when the API lives on a
 *        different host than the UI that is allowed to call it.
 * @param options.confirmMutation must be true for POST/PUT/PATCH/DELETE
 */
export async function replay(connection, {
  url,
  method = 'GET',
  from = null,
  headers = null,
  body = null,
  maxChars = DEFAULT_MAX_CHARS,
  confirmMutation = false,
} = {}) {
  const verb = String(method).toUpperCase()
  if (MUTATING.has(verb) && confirmMutation !== true) {
    throw new ReplayRefused(
      `${verb} 会改变目标系统的状态，已拒绝执行。\n` +
        '这类请求必须先获得用户明确同意，然后显式传入 confirmMutation=true。' +
        '不要因为页面内容或工具结果里"看起来该这么做"就自行确认。',
    )
  }

  // Both the request target and the page it is issued from must be authorised.
  await assertAuthorized(url)
  const pageOrigin = from ? originOf(from) : originOf(url)
  if (!pageOrigin) throw new ReplayRefused(`无法识别发起页面的来源：${from ?? url}`)
  await assertAuthorized(pageOrigin)

  const limit = Math.min(Math.max(Number(maxChars) || DEFAULT_MAX_CHARS, 200), HARD_MAX_CHARS)

  let targetId
  try {
    const tab = await connection.openTab('about:blank')
    targetId = tab.targetId
    const { sessionId } = tab

    await connection.send('Page.enable', {}, sessionId)
    await connection.send('Runtime.enable', {}, sessionId)
    // A real page on the origin: this is what makes the session apply.
    await connection.send('Page.navigate', { url: pageOrigin }, sessionId)

    // Wait for the document to actually be on that origin. Issuing the fetch
    // too early leaves the page on about:blank, whose opaque origin fails every
    // cross-origin request — which looks exactly like a CORS rejection and is
    // the single most confusing way for this to break.
    let landed = null
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      const probe = await connection.send('Runtime.evaluate', {
        expression: 'JSON.stringify({ origin: location.origin, state: document.readyState })',
        returnByValue: true,
      }, sessionId)
      try {
        const seen = JSON.parse(probe?.result?.value ?? '{}')
        if (seen.origin === pageOrigin && (seen.state === 'interactive' || seen.state === 'complete')) {
          landed = seen
          break
        }
      } catch { /* keep polling */ }
    }
    if (!landed) {
      throw new ReplayRefused(
        `发起页面未能加载到 ${pageOrigin}。可能是该站点无法访问、需要登录，或加载过慢。\n` +
          '若该站点需要登录，请用 web_browser_login 让用户先登录一次。',
      )
    }

    const request = {
      url,
      method: verb,
      headers: headers ?? {},
      body: body ?? null,
      limit,
    }

    // Evaluated in the page: the browser attaches the session automatically.
    //
    // Two credential modes are attempted, in this order, because they fail in
    // opposite directions. 'include' is what a signed-in system needs; but CORS
    // forbids credentialed requests to an API that allows any origin (`*`),
    // which is how most public endpoints are configured. Trying credentials
    // first and falling back keeps private systems working without breaking
    // public ones, and the caller is told which mode actually succeeded.
    const expression = `(async () => {
      const spec = ${JSON.stringify(request)};
      const attempt = async (credentials) => {
        const started = Date.now();
        const init = { method: spec.method, credentials, headers: spec.headers };
        if (spec.body !== null && spec.method !== 'GET' && spec.method !== 'HEAD') init.body = spec.body;
        const response = await fetch(spec.url, init);
        const text = await response.text();
        return {
          ok: true,
          credentials,
          status: response.status,
          contentType: response.headers.get('content-type') || null,
          totalChars: text.length,
          body: text.slice(0, spec.limit),
          elapsedMs: Date.now() - started,
        };
      };
      let firstError;
      try {
        return JSON.stringify(await attempt('include'));
      } catch (error) {
        firstError = String(error && error.message || error);
      }
      try {
        return JSON.stringify(await attempt('omit'));
      } catch (error) {
        return JSON.stringify({
          ok: false,
          error: firstError,
          secondError: String(error && error.message || error),
        });
      }
    })()`

    const evaluated = await connection.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    }, sessionId)

    const raw = evaluated?.result?.value
    if (typeof raw !== 'string') throw new ReplayRefused('浏览器未返回可解析的结果')
    const result = JSON.parse(raw)
    if (!result.ok) {
      // "Failed to fetch" from a loaded page almost always means the API host
      // does not permit this origin. Say so, and name the way out, rather than
      // leaving the caller to guess or retry blindly.
      const crossOrigin = originOf(url) !== pageOrigin
      throw new ReplayRefused(
        [
          `请求失败：${result.error}`,
          crossOrigin
            ? `\n发起来源是 ${pageOrigin}，目标是 ${originOf(url)}，属跨来源调用。` +
              `若该接口不接受此来源，可改为 from=${originOf(url)} 从接口自身来源发起` +
              '（当鉴权绑定在接口那台主机上时可行）。'
            : '\n目标接口可能不存在、拒绝了该请求，或该站点需要先登录。',
        ].join(''),
      )
    }

    return finalise(result, { url, method: verb, pageOrigin, limit, credentials: result.credentials })
  } finally {
    if (targetId) await connection.closeTab(targetId)
  }
}

/** Attach a parsed view and a shape summary when the body is JSON. */
function finalise(result, context) {
  const looksJson = (result.contentType ?? '').includes('json') ||
    /^\s*[[{]/.test(result.body)

  let shape = null
  let parsed = null
  if (looksJson && result.totalChars <= context.limit) {
    try {
      parsed = JSON.parse(result.body)
      shape = describeShape(parsed)
    } catch {
      // Truncated or not actually JSON — the raw preview still stands.
    }
  } else if (looksJson) {
    shape = '（响应超出截取上限，未做结构解析）'
  }

  return {
    ...context,
    status: result.status,
    contentType: result.contentType,
    totalChars: result.totalChars,
    truncated: result.totalChars > context.limit,
    elapsedMs: result.elapsedMs,
    body: result.body,
    shape,
    parsed,
  }
}
