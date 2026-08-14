/**
 * A minimal Chrome DevTools Protocol client, with no dependencies.
 *
 * CDP is JSON over a WebSocket, and Node ships a WebSocket client, so driving a
 * browser needs no Playwright, no Puppeteer, and no downloaded browser binary.
 * That matters for a plugin: users install it and it works, with no build step
 * and no 300 MB of browsers.
 *
 * Scope is deliberately small — connect, call methods, listen to events. The
 * reconnaissance logic lives in recon.js.
 */

const DEFAULT_TIMEOUT_MS = 30_000

export class CdpError extends Error {}

/**
 * Discover the browser-level WebSocket endpoint of a running Chrome.
 * @param port the --remote-debugging-port the browser was started with
 */
export async function browserEndpoint(port, { timeoutMs = 5_000 } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new CdpError(`调试端口 ${port} 返回 HTTP ${response.status}`)
  const info = await response.json()
  if (!info.webSocketDebuggerUrl) throw new CdpError(`调试端口 ${port} 未提供调试地址`)
  return { url: info.webSocketDebuggerUrl, browser: info.Browser }
}

/**
 * One live CDP connection.
 *
 * Sessions: CDP multiplexes per-target sessions over a single browser socket
 * ("flat" mode). Every call and event therefore carries an optional sessionId,
 * which is how one connection can drive several tabs.
 */
export class CdpConnection {
  #socket
  #nextId = 0
  #pending = new Map()
  #listeners = new Set()
  #closed = false

  constructor(socket) {
    this.#socket = socket
    socket.addEventListener('message', (event) => this.#receive(event.data))
    socket.addEventListener('close', () => this.#failAll(new CdpError('浏览器连接已关闭')))
    socket.addEventListener('error', () => this.#failAll(new CdpError('浏览器连接出错')))
  }

  /** Open a connection to an endpoint returned by browserEndpoint(). */
  static async open(url, { timeoutMs = 10_000 } = {}) {
    const socket = new WebSocket(url)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new CdpError('连接浏览器超时')), timeoutMs)
      socket.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new CdpError('无法连接浏览器')) }, { once: true })
    })
    return new CdpConnection(socket)
  }

  #receive(raw) {
    let message
    try {
      message = JSON.parse(raw)
    } catch {
      return
    }
    if (message.id !== undefined && this.#pending.has(message.id)) {
      const { resolve, reject, timer } = this.#pending.get(message.id)
      clearTimeout(timer)
      this.#pending.delete(message.id)
      if (message.error) reject(new CdpError(`${message.error.message ?? 'CDP 调用失败'}`))
      else resolve(message.result ?? {})
      return
    }
    if (message.method) {
      for (const listener of this.#listeners) {
        try {
          listener(message.method, message.params ?? {}, message.sessionId)
        } catch {
          // A listener must never take the connection down with it.
        }
      }
    }
  }

  #failAll(error) {
    this.#closed = true
    for (const { reject, timer } of this.#pending.values()) {
      clearTimeout(timer)
      reject(error)
    }
    this.#pending.clear()
  }

  /** Invoke a CDP method; resolves with its result. */
  send(method, params = {}, sessionId) {
    if (this.#closed) return Promise.reject(new CdpError('连接已关闭'))
    const id = ++this.#nextId
    const payload = { id, method, params }
    if (sessionId) payload.sessionId = sessionId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new CdpError(`${method} 超时未响应`))
      }, DEFAULT_TIMEOUT_MS)
      this.#pending.set(id, { resolve, reject, timer })
      this.#socket.send(JSON.stringify(payload))
    })
  }

  /** Subscribe to every event; returns a disposer. */
  on(listener) {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** Open a tab and attach to it, returning its sessionId. */
  async openTab(url = 'about:blank') {
    const { targetId } = await this.send('Target.createTarget', { url })
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true })
    return { targetId, sessionId }
  }

  async closeTab(targetId) {
    try {
      await this.send('Target.closeTarget', { targetId })
    } catch {
      // Closing a tab that already went away is not an error worth surfacing.
    }
  }

  close() {
    this.#closed = true
    try {
      this.#socket.close()
    } catch {
      // Already closed.
    }
  }
}
