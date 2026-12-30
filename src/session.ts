import type { ActiveSession } from './cloudSync'

export type Identity = {
  local?: boolean
  localCodex?: boolean
  setup?: boolean
  configured: boolean
  unavailable?: boolean
  accessExpired?: boolean
  session?: ActiveSession
  message?: string
}
const guest = { configured: false }

async function fetchIdentity(): Promise<Identity> {
  const response = await fetch('/api/session', { cache: 'no-store', signal: AbortSignal.timeout(5000) })
  // A protected hosting gateway can return an HTML sign-in page before the
  // request reaches ContribLens. Do not parse it as a disabled OAuth provider.
  if (response.status === 401)
    return {
      ...guest,
      unavailable: true,
      accessExpired: true,
      message: '站点访问已过期，请重新登录后重试。',
    }
  if (!response.ok) throw Error()
  const { configured, setup, local, localCodex, user, csrf } = await response.json()
  if (typeof configured !== 'boolean' || (user && (!/^(local-)?\d+$/.test(user.id) || !csrf))) throw Error()
  return { configured, setup, local, localCodex: localCodex === true, session: user ? { user, csrf } : undefined }
}

export async function identity(): Promise<Identity> {
  if (import.meta.env.MODE === 'showcase') return guest
  const auth = new URLSearchParams(location.search).get('auth')
  if (auth) history.replaceState(null, '', location.pathname + location.hash)
  const state: Identity = await fetchIdentity().catch(() => ({
    ...guest, unavailable: true, message: '暂时无法连接登录服务，当前为游客模式。请稍后刷新。'
  }))
  const current = state.session
  const lifetime = new AbortController()
  if (current) current.ended = lifetime.signal
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('contriblens:session') : null
  let checking = false
  function leave(expired: boolean) {
    if (lifetime.signal.aborted) return
    lifetime.abort()
    channel?.close()
    // A conflict or a pending write can trigger beforeunload. If the browser
    // cancels navigation, keep a safe recovery action in place of private data.
    const destination = expired ? '/?auth=expired' : '/'
    const panel = document.createElement('main')
    panel.className = 'card session-recovery'
    const title = document.createElement('h1')
    title.textContent = expired ? '登录已失效' : '登录状态已更改'
    document.title = title.textContent + ' · ContribLens'
    const hint = document.createElement('p')
    hint.textContent = '请返回首页重新确认身份。登录原账号后，可继续处理已保存在本机的草稿。'
    const retry = document.createElement('button')
    retry.className = 'btn primary'
    retry.textContent = '返回首页'
    retry.onclick = () => location.replace(destination)
    panel.append(title, hint, retry)
    document.getElementById('root')?.replaceWith(panel)
    document.documentElement.style.removeProperty('visibility')
    retry.focus()
    location.replace(destination)
  }
  async function refresh() {
    if (lifetime.signal.aborted || checking || (state.unavailable && document.hidden)) return
    checking = true
    const check = await fetchIdentity().catch(() => null)
    checking = false
    if (!check || lifetime.signal.aborted) return
    if (check.accessExpired) {
      if (current) leave(true)
      return
    }
    if (state.unavailable) {
      // Re-mount with the correct storage namespace and preserve the current route.
      if (!document.activeElement?.matches('input,textarea,[contenteditable]')) location.reload()
    } else if (check.session?.csrf !== current?.csrf) leave(false)
  }
  window.addEventListener('contriblens:session-ended', () => leave(true))
  window.addEventListener('contriblens:signed-out', () => leave(false))
  window.addEventListener('pageshow', e => { if (e.persisted) leave(false) })
  window.addEventListener('pagehide', () => {
    if (current && !lifetime.signal.aborted) document.documentElement.style.visibility = 'hidden'
    channel?.close()
  })
  if (state.configured || state.local || state.unavailable) {
    if (channel) {
      channel.onmessage = () => void refresh()
      if (state.configured || state.local) channel.postMessage('verify')
    }
    if (state.unavailable) window.setTimeout(refresh, 15000)
    window.addEventListener('online', refresh)
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh() })
  }
  if (state.unavailable) return state
  if (auth === 'setup-error') return { ...state, message: 'GitHub App 创建未完成，请在个人空间重试。' }
  if (auth === 'error') return { ...state, message: 'GitHub 授权未完成，请重新登录。' }
  if (auth === 'expired' && !current) return { ...state, message: '登录已失效，请重新登录以继续同步。' }
  return state
}

export async function logout(session: ActiveSession) {
  const response = await fetch('/api/logout', {
    method: 'POST', cache: 'no-store', body: '{}', signal: AbortSignal.timeout(10000),
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrf },
  })
  if (!response.ok && response.status !== 401) throw Error()
  window.dispatchEvent(new Event('contriblens:signed-out'))
}

// A normal browser form takes the owner to GitHub's confirmation screen.
// The browser never sees GitHub's client secret or app private key.
export async function startGitHubSetup() {
  const response = await fetch('/api/auth/github/setup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    cache: 'no-store', signal: AbortSignal.timeout(12000),
  })
  const data = await response.json()
  if (!response.ok || !data.manifest || !data.state) throw Error(data.error || '未能开始创建，请稍后重试。')
  const form = document.createElement('form')
  form.method = 'post'
  form.action = 'https://github.com/settings/apps/new?state=' + encodeURIComponent(data.state)
  const input = document.createElement('input')
  input.type = 'hidden'
  input.name = 'manifest'
  input.value = JSON.stringify(data.manifest)
  form.append(input)
  document.body.append(form)
  form.submit()
  form.remove()
}
