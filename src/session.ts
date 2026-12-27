import type { ActiveSession } from './cloudSync'

export type Identity = { setup?: boolean; configured: boolean; session?: ActiveSession; message?: string }
const guest = { configured: false }

async function fetchIdentity(): Promise<Identity> {
  const response = await fetch('/api/session', { cache: 'no-store', signal: AbortSignal.timeout(5000) })
  if (!response.ok) throw Error()
  const { configured, setup, user, csrf } = await response.json()
  if (user && (!/^\d+$/.test(user.id) || !csrf)) throw Error()
  return { configured, setup, session: user ? { user, csrf } : undefined }
}

export async function identity(): Promise<Identity> {
  if (import.meta.env.MODE === 'showcase') return guest
  const auth = new URLSearchParams(location.search).get('auth')
  if (auth) history.replaceState(null, '', location.pathname + location.hash)
  const state = await fetchIdentity().catch(() => ({
    ...guest, session: undefined, message: '暂时无法连接登录服务，当前为游客模式。请稍后刷新。'
  }))
  const current = state.session
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('contriblens:session') : null
  let leaving = false
  function leave(expired: boolean) {
    if (leaving) return
    leaving = true
    document.getElementById('root')!.replaceChildren()
    location.replace(expired ? '/?auth=expired' : '/')
  }
  async function refresh() {
    if (leaving) return
    const check = await fetchIdentity().catch(() => null)
    if (check && check.session?.csrf !== current?.csrf) leave(false)
  }
  window.addEventListener('contriblens:session-ended', () => leave(true))
  window.addEventListener('pageshow', e => { if (e.persisted) leave(false) })
  window.addEventListener('pagehide', () => {
    if (current) document.documentElement.style.visibility = 'hidden'
    channel?.close()
  })
  if (state.configured) {
    if (channel) {
      channel.onmessage = () => void refresh()
      channel.postMessage('verify')
    }
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh() })
  }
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
  location.replace('/')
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
