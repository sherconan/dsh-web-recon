/**
 * Registrable-domain approximation, shared by the allow-list and the analyser.
 *
 * Deliberately a heuristic rather than a public-suffix database: a
 * dependency-free plugin cannot ship the real list. Where it errs, it errs
 * toward treating two hosts as DIFFERENT sites, which costs an extra explicit
 * authorisation rather than widening any fence.
 */

/** Multi-part public suffixes we meet often enough to matter. */
const TWO_PART_TLDS = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'co.jp', 'or.jp', 'ne.jp',
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'com.hk', 'com.tw',
  'com.au', 'com.br', 'com.sg', 'co.kr', 'co.in', 'com.mx',
])

export function registrableDomain(hostname) {
  const labels = String(hostname).toLowerCase().split('.')
  if (labels.length <= 2) return labels.join('.')
  const lastTwo = labels.slice(-2).join('.')
  return TWO_PART_TLDS.has(lastTwo) ? labels.slice(-3).join('.') : lastTwo
}

/** Do two hosts belong to the same registrable domain? */
export function sameSite(hostA, hostB) {
  return registrableDomain(hostA) === registrableDomain(hostB)
}
