import { useState } from 'react'
import { Check, Cloud, CloudAlert, Github, LogOut, RefreshCw, UserRound } from 'lucide-react'
import { Dialog } from './Controls'
import { logout, type Identity } from './session'
import type { AccountData } from './accountData'
import type { CloudStatus } from './cloudSync'

const labels: Record<CloudStatus, string> = {
  synced: '已同步', syncing: '同步中', idle: '正在连接', pending: '待同步',
  conflict: '版本冲突', offline: '离线', error: '同步异常',
}

export function Account({ identity, data, status, syncNow }: {
  identity: Identity
  data: AccountData
  status: CloudStatus
  syncNow: () => Promise<void>
}) {
  const [open, show] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { configured, session } = identity
  const close = () => show(false)
  if (!session) return (
    <>
      <button className="account guest" aria-label="GitHub 登录"
        title={configured ? '游客数据仅保存在当前浏览器' : '登录服务未配置，查看设置说明'}
        onClick={() => configured ? location.assign('/api/auth/github') : show(true)}>
        <Github size={18} />
        <span>GitHub 登录<small>游客模式</small></span>
      </button>
      {open && <Dialog title="游客模式" close={close}>
        <div className="account-details">
          <p>当前服务还没有启用 GitHub 登录。收藏、偏好和草稿会保存在这个浏览器里，登录后也不会自动上传。</p>
          <p>部署者需要连接 PostgreSQL，执行数据库迁移，并在后端配置 GitHub OAuth App。回调地址为</p>
          <code>{location.origin}/api/auth/github/callback</code>
        </div>
        <footer><button className="btn primary" onClick={close}>继续使用游客模式</button></footer>
      </Dialog>}
    </>
  )
  const active = data.status === 'idle' || ['offline', 'conflict', 'error'].includes(status) ? status : data.status
  const warn = ['offline', 'error', 'conflict'].includes(active)
  const Icon = warn ? CloudAlert : active === 'synced' ? Check : Cloud
  const label = labels[active]
  const name = session.user.login
  const conflict = data.conflict
  async function signOut() {
    setBusy(true)
    try {
      // Flush a recent edit before revoking the cookie, without blocking sign-out
      // indefinitely if the server is unavailable. The local outbox survives logout.
      if (navigator.onLine && !warn) {
        await Promise.race([syncNow(), new Promise(resolve => window.setTimeout(resolve, 3000))])
      }
      await logout(session!)
    } catch {
      setError('退出失败，当前设备仍可能处于登录状态。请连接网络后重试。')
      setBusy(false)
    }
  }
  return (
    <>
      <button className={'account' + (warn ? ' warning' : '')} aria-label="账户与同步"
        title={'@' + name + ' · ' + label} onClick={() => show(true)}>
        <b>{name.slice(0, 1).toUpperCase()}</b>
        <span><strong>{name}</strong><small><Icon size={12}/>{label}</small></span>
      </button>
      {open && <Dialog title="账户与同步" close={close}>
        <div className="account-details">
          <div className="account-summary">
            <span><UserRound size={17}/> @{name}</span>
            <span className={warn ? 'warning' : ''}><Icon size={16}/> {label}</span>
          </div>
          <p>推荐偏好、收藏、核对进度、草稿和 PR 跟进记录在同一账号下同步。切换设备后需要重新载入源码并运行验证。</p>
          <label><input type="checkbox" checked={data.sharing} onChange={e => data.consentToChats(e.target.checked)} />
            在此设备同步 Pi 对话</label>
          <p>开启后使用独立的云端会话，每条 Issue 保留最近 10 轮问答。已有本地聊天不会上传。问答中请勿填写密钥或私有代码。关闭后云端记录仍保留。</p>
          <p>退出后回到游客空间。此浏览器仍保留分账户缓存，请仅在可信设备使用。</p>
          {warn && !conflict && <p className="warning" role="status">
            {active === 'offline' ? '网络连接恢复后自动重试。' : active === 'conflict'
              ? '请关闭此窗口并处理工作区的版本冲突。' : '尚未完成同步。请检查网络、记录大小和服务状态。'}
          </p>}
          {conflict && <div className="extra-conflict">
            <strong>{conflict.kind === 'profile' ? '推荐偏好' : 'Pi 对话 · ' + conflict.key}存在不同版本</strong>
            <pre>本机 {JSON.stringify(conflict.value, ['skills', 'turns', 'q', 'answer'])}</pre>
            <pre>云端 {JSON.stringify(conflict.conflict?.value)}</pre>
            <button className="btn" onClick={() => data.resolve(true)}>使用本机版本</button>
            <button className="btn" onClick={() => data.resolve(false)}>使用云端版本</button>
          </div>}
          {error && <p role="alert" className="warning">{error}</p>}
        </div>
        <footer>
          <button className="text-btn" disabled={busy} onClick={signOut}><LogOut/>退出登录</button>
          <button className="btn primary" disabled={busy} onClick={async () => {
            setBusy(true)
            try { await syncNow() } finally { setBusy(false) }
          }}><RefreshCw/>立即同步</button>
        </footer>
      </Dialog>}
    </>
  )
}
