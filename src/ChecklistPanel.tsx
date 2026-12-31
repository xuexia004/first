import { useEffect, useMemo, useState } from 'react'
import { ArrowUpRight, Sparkles } from 'lucide-react'
import { checkedList, type Checklist, type Guidelines } from './contributionRules'
import { localKey } from './model'
import { useModelProviders } from './modelProviders'
import { api } from './workflow'

export type Analysis = { list?: Checklist; running: boolean; count: number }
type Progress = { list?: Checklist; done?: number[] }

export function checklistPrefix(repo: string, number: number) {
  return localKey('checklist:' + repo.toLowerCase() + '#' + number + '@')
}

export function readProgress(key: string): Progress {
  try { return JSON.parse(localStorage.getItem(key) || '{}') ?? {} }
  catch { return {} }
}

export function ChecklistPanel({ data, number, active, packed, onChange }: {
  data: Guidelines; number: number; active: boolean; packed?: boolean
  onChange: (value: Analysis | undefined) => void
}) {
  const { options, loading, error } = useModelProviders(active)
  const key = checklistPrefix(data.repo, number) + data.ref
  const [saved, update] = useState(() => readProgress(key))
  const list = useMemo(() => checkedList(data, saved?.list), [data, saved])
  const [selected, select] = useState(() => {
    if (list) return list.provider
    try { return JSON.parse(localStorage.getItem(localKey('pi-provider')) || '""') as string }
    catch { return '' }
  })
  const provider = options.find(([id]) => id === selected)?.[0] ?? options[0]?.[0]
  const [failed, setFailed] = useState(false)
  function save(progress: Progress) {
    update(progress)
    try {
      localStorage.setItem(key, JSON.stringify(progress))
      setFailed(false)
    } catch { setFailed(true) }
  }
  const marked = Array.isArray(saved?.done) ? saved.done : []
  const done = list?.items.flatMap((_, n) => marked.includes(n) ? [n] : []) ?? []
  const [running, wait] = useState(false)
  const [warning, warn] = useState('')
  useEffect(() => {
    onChange({ list, running, count: done.length })
    return () => onChange(undefined)
  }, [onChange, list, running, done.length])
  async function analyze() {
    if (!provider || running) return
    wait(true)
    warn('')
    try {
      const result = checkedList(data, await api<Checklist>('contribution-checklist',
        { repo: data.repo, ref: data.ref, provider }, AbortSignal.timeout(110000)))
      if (!result || result.provider !== provider) throw Error('清单与本次请求的模型、仓库或版本不符。')
      save({ list: result, done: [] })
    } catch (e) {
      warn(e instanceof Error && e.name !== 'TimeoutError' ? e.message : '分析超时，请稍后重试。')
    } finally { wait(false) }
  }
  return <div className="policy-ai">
    <div className="policy-tools">
      <strong><Sparkles size={16} />中文检查清单</strong>
      {list && <span>{done.length} / {list.items.length} 已核对 · {list.model}</span>}
      {provider && <>
        <select aria-label="贡献分析模型" disabled={running} value={provider} onChange={e => select(e.target.value)}>
          {options.map(([id, name]) => <option value={id} key={id}>{name}</option>)}
        </select>
        <button className="btn" disabled={running} onClick={analyze}>
          {running ? '正在分析贡献要求…' : list ? '重新分析' : 'AI 提炼清单'}
        </button>
      </>}
    </div>
    <p>{provider ? '仅发送此提交的公开指南和 PR 模板。' +
      (list ? '重新分析成功后将重置本地勾选。' : packed ? '' : '生成后会随同版本的 Codex 任务包导出。')
      : loading ? '正在读取可用模型…' : error || '尚未配置模型，可按下方原文核对。'}</p>
    {packed && <p>已有任务包，当前操作不会修改已导出的内容。</p>}
    {warning && <p role="alert">{warning}</p>}
    {failed && <p role="alert">无法保存到浏览器，重载后清单可能丢失。</p>}
    {list && <>
      <p>{list.partial && '清单可能不完整。'}请核对适用条件与原文，勾选只在本机保存。</p>
      {data.files.filter(f => !list.items.some(item => item.path === f.path)).map(file =>
        <p key={file.path} className="policy-uncited">清单未引用{file.kind === 'template' ? ' PR 模板' : '贡献指南'}，请单独核对{' '}
          <a href={file.url} target="_blank" rel="noreferrer">{file.path} <ArrowUpRight size={12} /></a>
        </p>)}
      {list.items.map((item, index) => {
        const file = data.files.find(f => f.path === item.path)!
        const checked = done.includes(index)
        return <div className="policy-check" key={index}>
          <label>
            <input type="checkbox" checked={checked} disabled={running}
              onChange={() => save({ list, done: checked ? done.filter(n => n !== index) : [...done, index] })} />
            <b>{item.stage}</b><span>{item.text}</span>
          </label>
          <a target="_blank" rel="noreferrer" title={item.path + ' · 第 ' + item.line + ' 行'}
            href={file.url + '#L' + item.line}>{file.kind === 'guide' ? '指南' : '模板'} L{item.line}<ArrowUpRight size={12} /></a>
        </div>
      })}
    </>}
  </div>
}
