import { useEffect, useRef, useState } from 'react'
import { ArrowRight, CheckCircle2, LoaderCircle, Play, Square } from 'lucide-react'
import type { CodexResult } from './codexResult'
import { Select } from './SelectMenu'

const phases: Record<string, string> = {
  environment: '检查隔离环境', checkout: '检出指定提交', applying: '应用网页改动',
  codex: 'Codex 正在处理', collect: '检查并收回差异',
  baseline: '运行原版测试', regression: '应用补丁并复测',
}
type Job = {
  id: string
  state: 'running' | 'cancelled' | 'failed' | 'interrupted' | 'done'
  phase?: string
  started: number
  commands?: number
  edits?: number
  error?: string
}

class Rejected extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function request(token: string, action: string, id: string, spec?: object) {
  const response = await fetch('/api/local-jobs', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
    body: JSON.stringify({ action, id, spec }), signal: AbortSignal.timeout(20000),
  })
  const data = await response.json()
  if (!response.ok) throw new Rejected(response.status, data.error || '请刷新并检查登录状态。')
  return data
}

type Props = {
  token: string
  id?: string
  spec: { kind: 'codex' | 'verify' } & Record<string, unknown>
  disabled?: boolean
  saveId: (id: string | undefined) => void
  receive: (text: string) => Promise<void>
}

const message = (e: unknown) => e instanceof Error ? e.message : '无法连接本机服务，请重新检查。'

export function LocalJob({ token, id, spec, disabled, saveId, receive }: Props) {
  const [status, setStatus] = useState<Job>()
  const [error, setError] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [profile, setProfile] = useState('unittest')
  const [refresh, setRefresh] = useState(0)
  const [missing, setMissing] = useState(false)
  const [starting, setStarting] = useState(false)
  const handler = useRef(receive)
  handler.current = receive
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])
  const agent = spec.kind === 'codex'
  const state = status?.id === id ? status : undefined
  const running = !!id && (!state || state.state === 'running')

  useEffect(() => {
    if (!id || starting) return
    let live = true
    let timer: number | undefined
    async function poll(key: string) {
      try {
        const next: Job = await request(token, 'status', key)
        if (!live) return
        setStatus(next)
        setMissing(false)
        setError('')
        if (next.state === 'running') timer = window.setTimeout(() => poll(key), 2000)
        else if (next.state === 'done') {
          const result = await request(token, 'result', key)
          if (live) await handler.current(JSON.stringify(result))
        }
      } catch (e) {
        if (live) {
          setMissing(e instanceof Rejected && e.status === 404)
          setError(message(e))
          if (!(e instanceof Rejected) || e.status === 429 || e.status >= 500)
            timer = window.setTimeout(() => poll(key), 10000)
        }
      }
    }
    void poll(id)
    return () => { live = false; window.clearTimeout(timer) }
  }, [token, id, refresh, starting])

  async function start() {
    if (starting || running || disabled) return
    setStarting(true)
    setMissing(false)
    setError('')
    const key = crypto.randomUUID().replaceAll('-', '')
    // Record the key before sending. A navigation while the POST is in flight
    // must not orphan a launched process or attach its result to another issue.
    saveId(key)
    try {
      const job = await request(token, 'start', key, agent ? spec : { ...spec, profile })
      setStatus(job)
      setConfirm(false)
    } catch (e) {
      if (e instanceof Rejected && active.current) saveId(undefined)
      setError(message(e))
    } finally { setStarting(false) }
  }
  async function stop() {
    if (!id) return
    try {
      await request(token, 'cancel', id)
      setRefresh(n => n + 1)
    } catch (e) { setError(message(e)) }
  }

  return <section className="local-job" aria-label={agent ? '本机 Codex' : '独立复测'}>
    <div className="codex-actions">
      {running ? <LoaderCircle className="spin" /> : state?.state === 'done' && <CheckCircle2 />}
      <strong role="status">{running ? phases[state?.phase ?? ''] || '准备本机任务' :
        state?.state === 'cancelled' ? '任务已停止' : state?.state === 'done' ? '执行结束' :
        state?.error ? '执行未完成' : agent ? '本机 Codex' : '独立复测'}</strong>
      {running && <button className="btn" disabled={starting} onClick={stop}><Square />停止任务</button>}
    </div>
    {running && <p className="ref">{state && '已运行 ' + Math.max(0, Math.floor(Date.now() / 1000 - state.started)) + ' 秒'}
      {agent && state?.phase === 'codex' && ' · 完成 ' + (state.commands ?? 0) + ' 条命令 · ' + (state.edits ?? 0) + ' 次编辑'}
      {' · 可离开页面，返回后自动读取结果'}</p>}
    {(error || state?.error) && <p className="error" role="alert">{error || state?.error}</p>}
    {id && (error || state && ['cancelled', 'failed', 'interrupted'].includes(state.state)) && <div className="codex-actions">
      {error && <button className="text-btn" onClick={() => setRefresh(n => n + 1)}>重新读取</button>}
      {(!running || missing) && <button className="text-btn" onClick={() => { saveId(undefined); setError(''); setConfirm(false) }}>
        {error ? '解除本页关联' : '返回手动流程'}</button>}
    </div>}
    {!running && state?.state !== 'done' && <>
      {!agent && <Select label="测试方案" variant="field" value={profile} onChange={setProfile}
        options={[[ 'unittest', 'Python · unittest discover -s tests' ], [ 'node', 'Node.js · node --test' ]]} />}
      <p className="ref">{agent ? '用已登录的 Codex CLI 处理独立检出。任务和所选改动会发给模型，可能产生费用。不会自动发布。'
        : '在无网络的 Docker 容器内分别测试基线和补丁。需已有 ' +
          (profile === 'node' ? 'node:22-slim' : 'python:3.13-slim') + ' 镜像，或在下方导入复测记录。'}</p>
      {!confirm ? <button className="btn primary" disabled={disabled} onClick={() => setConfirm(true)}>
        <Play />{agent ? '交给本机 Codex' : '运行独立复测'}</button> :
        <div className="codex-actions">
          <button className="btn primary" disabled={starting || disabled} onClick={start}>
            {agent ? '确认启动 Codex' : '确认运行测试'}<ArrowRight /></button>
          <button className="btn" disabled={starting} onClick={() => setConfirm(false)}>取消</button>
        </div>}
    </>}
  </section>
}

const stages = { baseline: '原版复现', regression: '修改后复测', other: '其他检查' }
const labels = { passed: '通过', failed: '失败', skipped: '未运行' }
export function ExternalTests({ tests }: Pick<CodexResult, 'tests'>) {
  return <div className="external-tests">{tests.map((test, index) => <details key={index}>
    <summary>{test.stage ? stages[test.stage] : '未标注阶段'} · {labels[test.status]} · {test.command}</summary>
    <p className="explain">{test.detail}</p>
  </details>)}</div>
}
