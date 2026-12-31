import { useState } from 'react'
import {
  ArrowLeft,
  ArrowUpRight,
  Bookmark,
  Check,
  ChevronRight,
  Cloud,
  CloudAlert,
  FilePenLine,
  Github,
  GitPullRequest,
  HardDrive,
  LockKeyhole,
  LogOut,
  RefreshCw,
  SlidersHorizontal,
  UserRound,
} from 'lucide-react'
import { SkillPicker } from './Controls'
import { defaultSkills } from './model'
import type { Notes } from './notes'
import { logout, startGitHubSetup, type Identity } from './session'
import { readProfile, type AccountData, type Profile, type Turn } from './accountData'
import type { CloudStatus } from './cloudSync'

const labels: Record<CloudStatus, string> = {
  synced: '已同步',
  syncing: '同步中',
  idle: '正在连接',
  pending: '待同步',
  conflict: '版本冲突',
  offline: '离线',
  error: '同步异常',
}
const levels = { any: '不限', beginner: '首次贡献', intermediate: '有一定经验', advanced: '经验丰富' }
const budgets = { any: '不限', short: '2 小时内', medium: '半天', long: '一天以上' }
const tabs = [
  ['profile', '个人资料', UserRound],
  ['preferences', '推荐偏好', SlidersHorizontal],
  ['account', '账户与同步', LockKeyhole],
] as const
export type PersonalSection = (typeof tabs)[number][0]
type Props = {
  identity: Identity
  data: AccountData
  status: CloudStatus
  syncNow: () => Promise<void>
  notes: Notes
  toast: (message: string) => void
  back: () => void
  section: PersonalSection
  setTab: (tab: PersonalSection) => void
}

function syncStatus(data: AccountData, status: CloudStatus) {
  if (data.conflict) return 'conflict'
  return data.status === 'idle' || ['offline', 'conflict', 'error'].includes(status) ? status : data.status
}

export function syncLabel(data: AccountData, status: CloudStatus) {
  return labels[syncStatus(data, status)]
}

const warning = (status: CloudStatus) => ['offline', 'error', 'conflict'].includes(status)
const showcase = import.meta.env.MODE === 'showcase'

function GuestSignIn({ identity, showAccount }: { identity: Identity; showAccount: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (showcase) return <p>独立演示 · 仅本机保存</p>
  if (identity.unavailable) {
    return (
      <div className="space-signin">
        <p role="status">{identity.accessExpired ? '站点访问已过期' : '暂时无法连接登录服务'}</p>
        <button className="btn" onClick={() => location.reload()}>
          <RefreshCw /> 重新连接
        </button>
      </div>
    )
  }
  async function setup() {
    setBusy(true)
    try {
      await startGitHubSetup()
    } catch (err) {
      setError(err instanceof Error ? err.message : '暂时无法连接 GitHub，请稍后重试。')
    } finally {
      setBusy(false)
    }
  }
  const create = !identity.configured && identity.setup
  return (
    <div className="space-signin">
      {create && <p>在 GitHub 确认创建应用，再授权登录。仅读取公开身份，无需仓库权限。</p>}
      {identity.local && (
        <button className="btn primary" onClick={showAccount}>
          <UserRound /> 登录 / 注册
        </button>
      )}
      {(!identity.local || identity.configured) && <button
        className="btn"
        disabled={busy}
        onClick={
          identity.configured ? () => location.assign('/api/auth/github') : create ? setup : showAccount
        }
      >
        <Github />
        {busy ? '正在连接 GitHub…' : create ? '创建 GitHub App' : identity.configured ? 'GitHub 登录' : '查看存储设置'}
        <ArrowUpRight size={15} />
      </button>}
      {error && (
        <p className="space-warning" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}

function LocalLogin() {
  const [register, change] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return (
    <form className="local-login" onSubmit={async (e) => {
      e.preventDefault()
      if (busy) return
      const inputs = new FormData(e.currentTarget)
      if (register && inputs.get('password') !== inputs.get('confirm')) {
        setError('两次输入的密码不一致。')
        return
      }
      setBusy(true)
      setError('')
      try {
        const response = await fetch('/api/auth/local/' + (register ? 'register' : 'login'), {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(18000),
          body: JSON.stringify({ username: inputs.get('username'), password: inputs.get('password') }),
        })
        if (!response.ok) throw Error((await response.json()).error || '登录未完成。')
        history.replaceState(null, '', '/#space/profile')
        location.reload()
      } catch (err) {
        setError(err instanceof Error ? err.message : '请检查本机服务。')
        setBusy(false)
      }
    }}>
      <div className="local-tabs">
        <h3>本地账号</h3>
        {['登录', '注册'].map((label, i) => (
          <button type="button" key={label} disabled={busy} aria-pressed={register === !!i}
            onClick={() => { change(!!i); setError('') }}>{label}</button>
        ))}
      </div>
      <label className="space-field">
        用户名
        <span className="input"><input name="username" autoComplete="username" aria-label="用户名"
          minLength={2} maxLength={32} required placeholder="中文、字母、数字、下划线或短横线" /></span>
      </label>
      <label className="space-field">
        密码
        <span className="input"><input name="password" type="password" aria-label="密码" minLength={10}
          maxLength={128} autoComplete={(register ? 'new' : 'current') + '-password'} required placeholder="至少 10 个字符" /></span>
      </label>
      {register && <label className="space-field">
        确认密码
        <span className="input"><input name="confirm" type="password" aria-label="确认密码" required autoComplete="new-password" /></span>
      </label>}
      {error && <p className="space-warning" role="alert">{error}</p>}
      <button type="submit" className="btn primary" disabled={busy}>
        {busy ? '正在验证…' : register ? '注册并登录' : '登录本地账号'}
      </button>
    </form>
  )
}

function LocalSettings({ identity }: Pick<Props, 'identity'>) {
  return (
    <>
      <h2>账户与同步</h2>
      {identity.local && <LocalLogin />}
      <div className="space-info">
        <HardDrive size={21} />
        <div>
          <h3>游客模式</h3>
          <p>资料、偏好和贡献记录仅保存在当前浏览器，登录后不会自动上传。</p>
        </div>
      </div>
      {!showcase &&
        (identity.unavailable ? (
          <div className="space-info">
            <CloudAlert size={21} />
            <div>
              <h3>{identity.accessExpired ? '需要重新登录站点' : '暂时无法确认登录状态'}</h3>
              <p>
                {identity.accessExpired ? '请在站点入口重新登录，再点击「重新连接」。' : '网络恢复后会自动重试。'}
                当前修改保存在游客空间，不会上传到你的账号。
              </p>
            </div>
          </div>
        ) : identity.configured || identity.setup ? (
          <div className="space-info">
            <Github size={21} />
            <div>
              <h3>使用 GitHub 账号</h3>
              <p>登录后，可在其他设备继续编辑草稿、核对进度和跟进 PR。源码、补丁与运行日志保留在本机。</p>
            </div>
          </div>
        ) : !['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname) ? (
          <div className="space-setup">
            <h3>此站点尚未启用 GitHub 登录</h3>
            <p>可以直接搜索和调查公开 Issue。换设备、清除浏览器数据或更换站点前，请先在工作区导出记录。</p>
          </div>
        ) : (
          <details className="space-setup">
            <summary>配置 GitHub 登录</summary>
            <p>本机登录无需公网域名。在 GitHub 创建 OAuth App，将以下地址填入 Authorization callback URL。</p>
            <code>{location.origin}/api/auth/github/callback</code>
            <p>在后端配置 {identity.local ? '' : 'PostgreSQL、APP_ORIGIN、'}GITHUB_CLIENT_ID 和 GITHUB_CLIENT_SECRET 后重启服务。</p>
            <a href="https://github.com/settings/applications/new" target="_blank" rel="noreferrer">
              在 GitHub 创建 OAuth App <ArrowUpRight size={15} />
            </a>
          </details>
        ))}
    </>
  )
}

function versionSummary(kind: string, value: object | null) {
  if (!value) return '已删除'
  if (kind === 'profile') {
    const p = readProfile(value)
    return [
      p.displayName || '未设置名称',
      p.bio || '未填写简介',
      p.skills.join(' · ') || '未选择标签',
      '经验 · ' + levels[p.experience],
      '时间 · ' + budgets[p.timeBudget],
    ].join('\n')
  }
  return (value as { turns: Turn[] }).turns.map((t) => t.q + '\n' + t.answer).join('\n\n')
}

function SyncSettings({
  data,
  identity,
  status,
  syncNow,
  toast,
}: Pick<Props, 'data' | 'identity' | 'status' | 'syncNow' | 'toast'>) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { session } = identity
  if (!session) return <LocalSettings identity={identity} />
  const { login } = session.user
  const active = syncStatus(data, status)
  const conflict = data.conflict
  async function signOut() {
    setBusy(true)
    try {
      // Keep the local outbox if the server takes too long to acknowledge the final edit.
      if (navigator.onLine && !warning(active)) {
        await Promise.race([syncNow(), new Promise((resolve) => window.setTimeout(resolve, 3000))])
      }
      await logout(session!)
    } catch {
      setError('退出失败，当前设备仍可能处于登录状态。请连接网络后重试。')
      setBusy(false)
    }
  }
  async function refresh() {
    setBusy(true)
    setError('')
    try {
      await syncNow()
      if (navigator.onLine) toast('已检查同步状态')
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <h2>账户与同步</h2>
      <div className="space-info">
        {session.user.id.startsWith('local-') ? <HardDrive size={21} /> : <Github size={21} />}
        <div>
          {session.user.id.startsWith('local-') ? <strong>本地账号 · {login}</strong> : <a href={'https://github.com/' + login} target="_blank" rel="noreferrer">
            @{login} <ArrowUpRight size={15} />
          </a>}
          <p>退出后返回游客空间。此设备仍保留分账户缓存。</p>
        </div>
        <button className="text-btn" disabled={busy} onClick={signOut}>
          <LogOut />
          退出登录
        </button>
      </div>
      <div className="space-info">
        {warning(active) ? <CloudAlert size={21} /> : <Cloud size={21} />}
        <div>
          <h3>{identity.local ? '本机数据库' : '跨设备同步'} · {labels[active]}</h3>
          <p>
            资料、偏好、收藏、核对进度、草稿和 PR 跟进记录随账号同步。切换设备后需重新载入源码并运行验证。
          </p>
          {warning(active) && !conflict && (
            <p className="space-warning" role="status">
              {active === 'offline'
                ? '网络恢复后自动重试。'
                : active === 'conflict'
                  ? '请处理工作区的版本冲突。'
                  : '请检查网络、记录大小和服务状态。'}
            </p>
          )}
        </div>
        <button className="btn" disabled={busy} onClick={refresh}>
          <RefreshCw />
          立即同步
        </button>
      </div>
      {conflict && (
        <div className="space-conflict">
          <strong>
            {conflict.kind === 'profile' ? '个人资料与偏好' : 'Pi 对话 · ' + conflict.key}存在不同版本
          </strong>
          <div>
            <section>
              <pre>{versionSummary(conflict.kind, conflict.value)}</pre>
              <button className="btn" onClick={() => data.resolve(true)}>
                {conflict.otherTab ? '使用本次保存版本' : '使用本机版本'}
              </button>
            </section>
            <section>
              <pre>{versionSummary(conflict.kind, conflict.otherTab ?? conflict.conflict?.value ?? null)}</pre>
              <button className="btn" onClick={() => data.resolve(false)}>
                {conflict.otherTab ? '使用另一标签页版本' : '使用云端版本'}
              </button>
            </section>
          </div>
        </div>
      )}
      <label className="space-info space-opt">
        <LockKeyhole size={21} />
        <span>
          <strong>在此设备同步 Pi 对话</strong>
          <span>
            每条 Issue 可建立多条会话，问答会分段保存。本机旧聊天不会上传，关闭同步后账号记录仍保留。
          </span>
        </span>
        <input
          type="checkbox"
          aria-label="在此设备同步 Pi 对话"
          checked={data.sharing}
          onChange={(e) => data.consentToChats(e.target.checked)}
        />
      </label>
      {error && (
        <p role="alert" className="space-warning">
          {error}
        </p>
      )}
    </>
  )
}

function choices<K extends string>(
  title: string,
  options: Record<K, string>,
  value: K,
  change: (v: K) => void,
) {
  return (
    <div className="space-choice" role="group" aria-label={title}>
      <h3>{title}</h3>
      <div className="chips skills">
        {(Object.keys(options) as K[]).map((k) => (
          <button key={k} aria-pressed={value === k} onClick={() => change(k)}>
            {options[k]}
          </button>
        ))}
      </div>
    </div>
  )
}

type PersonalFields = Pick<Profile, 'displayName' | 'bio'>
type Preferences = Pick<Profile, 'skills' | 'experience' | 'timeBudget'>

// An incoming sync must not silently reset or overwrite an editor with unsaved changes.
function useEdit<T extends object>(current: T) {
  const [edit, set] = useState<{ base: T; value: T }>()
  const value = edit?.value ?? current
  const stale = edit && JSON.stringify(edit.base) !== JSON.stringify(current)
  const clear = () => set(undefined)
  function change(patch: Partial<T>) {
    set({ base: edit?.base ?? current, value: { ...value, ...patch } })
  }
  const notice = stale && (
    <div className="space-warning" role="alert">
      本页设置已有更新。保存时会检查冲突。
      <button className="text-btn" onClick={clear}>
        载入最新版本
      </button>
    </div>
  )
  return { value, base: edit?.base ?? current, clear, change, notice }
}

export function PersonalSpace({
  identity,
  data,
  status,
  syncNow,
  notes,
  toast,
  back,
  section: tab,
  setTab,
}: Props) {
  const profile = useEdit<PersonalFields>({ displayName: data.displayName, bio: data.bio })
  const prefs = useEdit<Preferences>({
    skills: data.skills,
    experience: data.experience,
    timeBudget: data.timeBudget,
  })
  const login = identity.session?.user.login
  const display = data.displayName || (login ? '@' + login : '游客模式')
  const initial = data.displayName || login
  const active = syncStatus(data, status)
  const summary = Object.values(notes)
  const counts = [
    [Bookmark, '已收藏', summary.filter((item) => item.saved).length],
    [FilePenLine, '草稿', summary.filter((item) => item.draft !== undefined).length],
    [GitPullRequest, '跟进的 PR', summary.filter((item) => item.work?.pr?.tracked).length],
  ] as const
  async function save(personal: boolean) {
    const editor = personal ? profile : prefs
    const value = personal ? { displayName: profile.value.displayName.trim(), bio: profile.value.bio.trim() }
      : prefs.value
    const result = await data.saveProfile(value, editor.base)
    if (result === 'failed') return toast('保存失败，请检查本机存储和登录状态。')
    if (result !== 'blocked') editor.clear()
    if (result === 'conflict' || result === 'blocked') {
      setTab('account')
      return toast(result === 'blocked' ? '请先处理已有的版本冲突。' : '两个标签页修改了同一字段，请选择要保留的版本。')
    }
    toast(personal ? '个人资料已保存' : '推荐偏好已更新')
  }
  return (
    <main className="wrap personal">
      <div className="space-top">
        <button className="back" onClick={back}>
          <ArrowLeft />
          返回
        </button>
        <h1>个人空间</h1>
        <span className={warning(active) ? 'space-warning' : ''}>
          {login ? <Cloud size={16} /> : <HardDrive size={16} />}
          {login ? labels[active] : '仅本机保存'}
        </span>
      </div>
      <div className="space-grid">
        <aside className="card space-side">
          <div className="space-who">
            <b aria-hidden="true">
              {initial ? Array.from(initial)[0].toUpperCase() : <UserRound size={24} />}
            </b>
            <div>
              <strong data-tip={display}>{display}</strong>
              {data.displayName && <span>{login ? '@' + login : '游客模式'}</span>}
            </div>
          </div>
          <div className="space-nav">
            {tabs.map(([key, label, Icon]) => (
              <button
                key={key}
                aria-label={label}
                aria-current={tab === key ? 'page' : undefined}
                onClick={() => setTab(key)}
              >
                <Icon />
                {label}
                {key === 'account' && data.conflict && <small>版本冲突</small>}
                <ChevronRight size={16} />
              </button>
            ))}
          </div>
          {!login && (tab !== 'account' || !identity.local || identity.configured) && <GuestSignIn identity={identity} showAccount={() => setTab('account')} />}
        </aside>
        <div className="space-body">
          {tab === 'profile' && (
            <>
              <div className="space-counts">
                {counts.map(([Icon, label, count]) => (
                  <div key={label} className="card">
                    <Icon size={20} />
                    <span>{label}</span>
                    <strong>{count}</strong>
                  </div>
                ))}
              </div>
              <section className="card space-panel">
                <h2>个人资料</h2>
                <label className="space-field">
                  <span>显示名称</span>
                  <span className="input">
                    <input
                      aria-label="显示名称"
                      maxLength={40}
                      value={profile.value.displayName}
                      placeholder={login || '填写昵称'}
                      onChange={(e) => profile.change({ displayName: e.target.value })}
                    />
                  </span>
                </label>
                <label className="space-field">
                  <span>个人简介</span>
                  <textarea
                    aria-label="个人简介"
                    rows={3}
                    maxLength={180}
                    value={profile.value.bio}
                    placeholder="关注的开源方向、熟悉的项目或贡献目标"
                    onChange={(e) => profile.change({ bio: e.target.value })}
                  />
                  <small>{profile.value.bio.length} / 180</small>
                </label>
                {profile.notice}
                <footer>
                  {login && (
                    <span>
                      <LockKeyhole size={14} />
                      不会修改 GitHub 资料
                    </span>
                  )}
                  <button className="btn primary" onClick={() => save(true)}>
                    <Check />
                    保存资料
                  </button>
                </footer>
              </section>
            </>
          )}
          {tab === 'preferences' && (
            <section className="card space-panel">
              <h2>推荐偏好</h2>
              <SkillPicker chosen={prefs.value.skills} set={(skills) => prefs.change({ skills })} />
              <div className="space-options">
                {choices('参与经验', levels, prefs.value.experience, (experience) =>
                  prefs.change({ experience }),
                )}
                {choices('可投入时间', budgets, prefs.value.timeBudget, (timeBudget) =>
                  prefs.change({ timeBudget }),
                )}
              </div>
              {prefs.notice}
              <footer>
                <button
                  className="text-btn"
                  onClick={() =>
                    prefs.change({ skills: defaultSkills, experience: 'any', timeBudget: 'any' })
                  }
                >
                  恢复默认
                </button>
                <button className="btn primary" onClick={() => save(false)}>
                  <Check />
                  保存偏好
                </button>
              </footer>
            </section>
          )}
          {tab === 'account' && (
            <section className="card space-panel">
              <SyncSettings {...{ identity, data, status, syncNow, toast }} />
            </section>
          )}
        </div>
      </div>
    </main>
  )
}
