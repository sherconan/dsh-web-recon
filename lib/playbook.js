/**
 * Playbooks: what reconnaissance leaves behind.
 *
 * The expensive part of automating a web system is working out how it works.
 * That cost should be paid once. A playbook is the durable record of one
 * system — its real endpoints, how it authenticates, and the controls worth
 * knowing about — so later sessions can act without rediscovering any of it.
 *
 * Stored as plain JSON under $DSH_HOME/web-recon/playbooks, readable and
 * editable by hand: a user who knows the system can correct it.
 */

import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { stateDir } from './browser.js'

const playbookDir = () => join(stateDir(), 'playbooks')

/** Turn an origin into a stable, filesystem-safe playbook name. */
export function playbookName(origin) {
  return String(origin)
    .replace(/^https?:\/\//, '')
    .replace(/[^a-zA-Z0-9.-]/g, '_')
    .toLowerCase()
}

export async function savePlaybook(findings, { note } = {}) {
  const dir = playbookDir()
  await mkdir(dir, { recursive: true })
  const name = playbookName(findings.origin)
  const path = join(dir, `${name}.json`)

  const existing = await loadPlaybook(name)
  const merged = mergeFindings(existing, findings)

  const playbook = {
    name,
    origin: findings.origin,
    note: note ?? existing?.note ?? null,
    firstSeen: existing?.firstSeen ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    reconCount: (existing?.reconCount ?? 0) + 1,
    apiHosts: [...new Set(merged.endpoints.map((e) => e.host).filter(Boolean))],
    authMechanisms: merged.authMechanisms,
    endpoints: merged.endpoints,
    controls: merged.controls,
    pages: merged.pages,
  }
  await writeFile(path, `${JSON.stringify(playbook, null, 2)}\n`, 'utf8')
  return { path, name, endpointCount: playbook.endpoints.length }
}

/**
 * Merge a new pass into what is already known. Endpoints accumulate rather than
 * replace: each reconnaissance run sees only the calls that page made, and the
 * union across runs is what actually describes the system.
 */
function mergeFindings(existing, findings) {
  const endpoints = new Map()
  const keyOf = (e) => `${e.method} ${e.host ?? ''}${e.path}`
  for (const endpoint of existing?.endpoints ?? []) {
    endpoints.set(keyOf(endpoint), endpoint)
  }
  for (const endpoint of findings.endpoints) {
    const key = keyOf(endpoint)
    const prior = endpoints.get(key)
    endpoints.set(key, prior
      ? { ...prior, seenCount: (prior.seenCount ?? 1) + 1, auth: [...new Set([...(prior.auth ?? []), ...endpoint.auth])] }
      : { method: endpoint.method, host: endpoint.host, external: endpoint.external, path: endpoint.path, sample: endpoint.sample, query: endpoint.query, auth: endpoint.auth, hasBody: endpoint.hasBody, status: endpoint.status, seenCount: 1 })
  }

  const controls = new Map()
  for (const control of [...(existing?.controls ?? []), ...findings.controls]) {
    controls.set(`${control.role}:${control.name}`, control)
  }

  const pages = new Map()
  for (const page of existing?.pages ?? []) pages.set(page.url, page)
  pages.set(findings.url, { url: findings.url, title: findings.title, seenAt: new Date().toISOString() })

  return {
    endpoints: [...endpoints.values()],
    controls: [...controls.values()].slice(0, 60),
    pages: [...pages.values()].slice(-20),
    authMechanisms: [...new Set([...(existing?.authMechanisms ?? []), ...findings.authMechanisms])],
  }
}

export async function loadPlaybook(name) {
  try {
    const raw = await readFile(join(playbookDir(), `${playbookName(name)}.json`), 'utf8')
    return JSON.parse(raw)
  } catch {
    return null
  }
}

export async function listPlaybooks() {
  try {
    const files = await readdir(playbookDir())
    const names = files.filter((f) => f.endsWith('.json'))
    const loaded = await Promise.all(names.map((f) => loadPlaybook(f.replace(/\.json$/, ''))))
    return loaded.filter(Boolean)
  } catch {
    return []
  }
}
