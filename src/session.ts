import type { ActiveSession } from './cloudSync'

export type Identity = { configured: boolean; session?: ActiveSession; message?: string }
const guest = { configured: false }

async function fetchIdentity(): Promise<Identity> {
  const response = await fetch('/api/session', { cache: 'no-store', signal: AbortSignal.timeout(5000) })
  if (!response.ok) throw Error()
  const { configured, user, csrf } = await response.json()
  if (user && (!/^\d+$/.test(user.id) || !csrf)) throw Error()
  return { configured, session: user ? { user, csrf } : undefined }
}

export async function identity(): Promise<Identity> {
  if (import.meta.env.MODE === 'showcase') return guest
  const auth = new URLSearchParams(location.search).get('auth')
  if (auth) history.replaceState(null, '', location.pathname)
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
