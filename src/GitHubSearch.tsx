import { useEffect, useRef, useState } from 'react'
import { CircleAlert, LoaderCircle, Search, Sparkles } from 'lucide-react'
import { Dialog, Select } from './Controls'
import {
  directions,
  joinQuery,
  languages,
  personalQuery,
  searchIssues,
  splitQuery,
  type SearchResult,
} from './search'
import './search.css'

type SearchProps = {
  skills: string[]
  initial: string
  close: () => void
  onResult: (result: SearchResult) => void
}

export function GitHubSearch({ skills, initial, close, onResult }: SearchProps) {
  const [form, setForm] = useState(() => splitQuery(initial))
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const request = useRef<AbortController | null>(null)
  const query = joinQuery(form)
  const typedLanguage = /(?:^|\s)language:/i.test(form.text)
  useEffect(() => () => request.current?.abort(), [])

  function update(change: Partial<typeof form>) {
    setForm((prev) => ({ ...prev, ...change }))
    setError('')
  }

  function cancel() {
    request.current?.abort()
    request.current = null
    setBusy(false)
  }

  async function submit() {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setError('')
    try {
      const result = await searchIssues(query, controller.signal)
      if (!controller.signal.aborted) onResult(result)
    } catch (err) {
      if (!controller.signal.aborted)
        setError(err instanceof Error ? err.message : '搜索失败，请稍后重试。')
    } finally {
      if (request.current === controller) {
        request.current = null
        setBusy(false)
      }
    }
  }

  return (
    <Dialog
      title="搜索 GitHub Issue"
      close={() => {
        cancel()
        close()
      }}
    >
      <p>跨公开仓库查找开放的 Issue，结果按你的技术栈和贡献偏好评分。</p>
      <form
        className="github-search"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <fieldset disabled={busy}>
          <div className="field">
            <div className="query-heading">
              <label htmlFor="github-query">关键词或 GitHub 搜索语法</label>
              <button
                type="button"
                className="text-btn"
                onClick={() => update(splitQuery(personalQuery(skills)))}
              >
                <Sparkles size={15} />
                套用我的偏好
              </button>
            </div>
            <div className="input">
              <Search />
              <input
                id="github-query"
                aria-invalid={!!error}
                aria-describedby={error ? 'search-error' : undefined}
                autoFocus
                autoComplete="off"
                spellCheck={false}
                maxLength={256}
                value={form.text}
                onChange={(e) => update({ text: e.target.value })}
                placeholder="例如 MCP、timeout 或 repo:owner/name"
              />
            </div>
          </div>
          <div className="query-grid">
            <label className="field">
              项目语言
              <Select
                variant="field"
                label="项目语言"
                value={typedLanguage ? '' : form.lang}
                disabled={typedLanguage}
                onChange={lang => update({ lang })}
                options={[
                  ['', typedLanguage ? '按输入的语法筛选' : '不限语言'],
                  ...languages.map((lang): [string, string] => [lang, lang]),
                ]}
              />
            </label>
            <label className="field">
              贡献方向
              <Select
                variant="field"
                label="贡献方向"
                value={form.task}
                onChange={task => update({ task })}
                options={[
                  ['', '不限方向'],
                  ...directions.map(([name, tag]): [string, string] => [tag, name + ' · ' + tag]),
                ]}
              />
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={form.easy}
                onChange={(e) => update({ easy: e.target.checked })}
              />
              适合新手
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={form.free}
                onChange={(e) => update({ free: e.target.checked })}
              />
              尚未指派
            </label>
          </div>
        </fieldset>
        <div className="query-preview">
          <span>查询预览</span>
          {query ? <code>{query}</code> : <span>输入关键词或选择筛选条件</span>}
        </div>
        {error && (
          <p id="search-error" role="alert" className="error">
            <CircleAlert size={17} />
            {error}
          </p>
        )}
        {busy && <p role="status">正在读取 GitHub 的公开记录…</p>}
        <footer>
          {busy ? (
            <button type="button" className="text-btn" onClick={cancel}>
              取消搜索
            </button>
          ) : (
            <button type="button" className="text-btn" onClick={() => update(splitQuery(''))}>
              重置
            </button>
          )}
          <button type="submit" className="btn primary" disabled={busy || !query}>
            {busy ? <LoaderCircle className="query-spinner" /> : <Search />}
            {busy ? '搜索中' : '搜索 Issue'}
          </button>
        </footer>
      </form>
    </Dialog>
  )
}
