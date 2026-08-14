/**
 * Rendering for the model.
 *
 * Everything here is written to be small. A reconnaissance pass may observe
 * hundreds of requests and a thousand accessibility nodes; what comes back is a
 * page or two. If this file ever starts printing raw captures, the plugin has
 * lost its reason to exist.
 */

const AUTH_ZH = {
  cookie: 'Cookie 会话',
  authorization: 'Authorization 令牌',
  'x-csrf-token': 'CSRF 令牌',
  'x-xsrf-token': 'XSRF 令牌',
  'x-auth-token': '自定义鉴权令牌',
  'x-api-key': 'API Key',
  'x-access-token': '访问令牌',
  'x-requested-with': 'AJAX 标记',
  'x-tenant-id': '租户标识',
}

const authLabel = (key) => AUTH_ZH[key] ?? key

export function formatRecon(findings, saved, derivedOrigins = []) {
  const { origin, url, title, endpoints, apiHosts, controls, authMechanisms, noiseCount, totalRequests, axNodeCount } = findings

  const out = [
    `# 侦察结果：${title || origin}`,
    '',
    `目标页面：${url}`,
    `本次观察到 ${totalRequests} 个网络请求，识别出 ${endpoints.length} 类应用接口` +
      (noiseCount ? `（另剔除 ${noiseCount} 个统计/同意管理类噪音请求）` : '') +
      `；可访问性树 ${axNodeCount} 个节点。`,
  ]

  if (apiHosts.length) {
    out.push('', `接口所在主机：${apiHosts.join('、')}`)
    if (apiHosts.some((h) => !h.includes(new URL(origin).hostname.split('.').slice(-2).join('.')))) {
      out.push('（界面与接口不在同一主机上，这是单页应用的常态——自动化要打的是接口那台。）')
    }
  }

  // ---- 接口 --------------------------------------------------------------
  out.push('', '## 真实接口（自动化应当直接调用这些，而不是点界面）')
  if (endpoints.length === 0) {
    out.push(
      '本次未捕获到应用接口调用。可能原因：',
      '- 页面是服务端渲染的，数据随 HTML 一起返回，没有单独的接口；',
      '- 接口在用户操作后才触发——用 interact 参数指定一个选择器，让侦察时点一下再观察；',
      '- 页面需要登录，当前停在登录页。',
    )
  } else {
    out.push('', '| 方法 | 主机 | 路径 | 查询参数 | 鉴权 | 请求体 | 次数 |', '| --- | --- | --- | --- | --- | --- | --- |')
    for (const e of endpoints.slice(0, 25)) {
      out.push(
        `| ${e.method} | ${e.host} | \`${e.path}\` | ${e.query.length ? e.query.slice(0, 4).join(', ') : '—'} ` +
          `| ${e.auth.length ? e.auth.map(authLabel).join(' + ') : '无'} | ${e.hasBody ? '有' : '—'} | ${e.count} |`,
      )
    }
    if (endpoints.length > 25) out.push(`| … | 另有 ${endpoints.length - 25} 类接口已记入手册 | | | | | |`)
  }

  // ---- 鉴权 --------------------------------------------------------------
  out.push('', '## 鉴权方式')
  if (authMechanisms.length === 0) {
    out.push('未在接口请求上观察到鉴权凭据。该站点可能无需登录，或本次访问尚未进入需要登录的区域。')
  } else {
    out.push(
      `该站接口依赖：${authMechanisms.map(authLabel).join('、')}。`,
      '',
      '含义：重放这些接口时必须带上同样的凭据。凭据由专用浏览器的登录态提供，',
      '不要把任何凭据值写进手册、日志或对话中。',
    )
  }

  // ---- 控件 --------------------------------------------------------------
  if (controls.length) {
    out.push('', `## 关键控件（共 ${controls.length} 个，按可访问名定位，比坐标稳定）`)
    const grouped = new Map()
    for (const c of controls) {
      if (!grouped.has(c.role)) grouped.set(c.role, [])
      grouped.get(c.role).push(c.name)
    }
    for (const [role, names] of grouped) {
      out.push(`- **${role}**：${names.slice(0, 12).map((n) => `「${n}」`).join(' ')}${names.length > 12 ? ` 等 ${names.length} 个` : ''}`)
    }
  }

  if (derivedOrigins.length) {
    out.push(
      '',
      '## 授权已扩展',
      `以下接口主机由该站点自身在本次侦察中暴露，且与目标站同属一个主域，已自动纳入授权：`,
      ...derivedOrigins.map((o) => `- ${o}`),
      '跨主域的接口不会自动纳入，仍需用户明确授权。可用 web_site_list 查看完整授权记录。',
    )
  }

  // ---- 手册 --------------------------------------------------------------
  if (saved) {
    out.push(
      '',
      '## 已固化',
      `手册：${saved.name}（累计 ${saved.endpointCount} 类接口）`,
      `位置：${saved.path}`,
      '',
      '下次处理该系统时，先用 web_playbook_get 读这份手册，不要重新侦察——',
      '这正是本插件存在的意义：摸索一次，之后直接用。',
    )
  }

  return out.join('\n')
}

export function formatPlaybook(playbook) {
  if (!playbook) return '没有这份手册。用 web_playbook_list 看已有哪些，或用 web_recon 先侦察一次。'
  const out = [
    `# 作战手册：${playbook.origin}`,
    playbook.note ? `备注：${playbook.note}` : null,
    `侦察 ${playbook.reconCount} 次，首次 ${playbook.firstSeen.slice(0, 10)}，最近更新 ${playbook.updatedAt.slice(0, 10)}`,
    '',
    `## 鉴权`,
    playbook.authMechanisms.length ? playbook.authMechanisms.map(authLabel).join('、') : '未观察到鉴权凭据',
    '',
    playbook.apiHosts?.length ? `接口主机：${playbook.apiHosts.join('、')}` : null,
    '',
    `## 接口（${playbook.endpoints.length} 类）`,
    '| 方法 | 主机 | 路径 | 鉴权 | 请求体 |',
    '| --- | --- | --- | --- | --- |',
    ...playbook.endpoints.slice(0, 40).map(
      (e) => `| ${e.method} | ${e.host ?? '—'} | \`${e.path}\` | ${e.auth?.length ? e.auth.map(authLabel).join(' + ') : '无'} | ${e.hasBody ? '有' : '—'} |`,
    ),
  ].filter((line) => line !== null)

  if (playbook.pages?.length) {
    out.push('', '## 已侦察页面', ...playbook.pages.slice(-8).map((p) => `- ${p.title || '(无标题)'} — ${p.url}`))
  }
  return out.join('\n')
}

export function formatReplay(result) {
  const ok = result.status >= 200 && result.status < 300
  const out = [
    `${ok ? '✅' : '⚠️'} ${result.method} ${result.url}`,
    `状态 ${result.status} · 耗时 ${result.elapsedMs}ms · 响应 ${result.totalChars} 字符` +
      (result.truncated ? `（已截取前 ${result.body.length} 字符）` : ''),
    `发起来源：${result.pageOrigin}` +
      (result.credentials === 'omit'
        ? '（该接口不接受带凭据的跨来源请求，已自动改为不带凭据调用并成功——说明它是公开接口）'
        : '（带专用浏览器的登录态调用）'),
  ]

  if (result.status === 401 || result.status === 403) {
    out.push(
      '',
      '该状态码通常意味着登录态失效或权限不足。请用 web_browser_login 让用户重新登录一次，',
      '不要反复重试，也不要猜测其他可能可用的接口。',
    )
  }

  if (result.shape) out.push('', `## 响应结构`, '```', result.shape, '```')

  out.push('', '## 响应内容' + (result.truncated ? '（截取）' : ''), '```', result.body, '```')

  if (result.truncated) {
    out.push(
      '',
      '响应被截取了。如需更多内容，加大 maxChars，或用接口自身的分页与字段筛选参数——',
      '缩小请求比扩大返回更省。',
    )
  }
  return out.join('\n')
}

export function formatPlaybookList(playbooks) {
  if (!playbooks.length) {
    return '尚无任何作战手册。用 web_site_authorize 授权一个站点，再用 web_recon 侦察，即可生成第一份。'
  }
  return [
    `已有 ${playbooks.length} 份作战手册：`,
    '',
    ...playbooks.map(
      (p) => `- **${p.name}** — ${p.endpoints.length} 类接口，鉴权：${p.authMechanisms.length ? p.authMechanisms.map(authLabel).join('、') : '无'}，更新于 ${p.updatedAt.slice(0, 10)}`,
    ),
    '',
    '用 web_playbook_get 读取其中一份的完整内容。',
  ].join('\n')
}
