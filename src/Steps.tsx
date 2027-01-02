import { useEffect, useRef, useState, type ReactNode } from 'react'
import { evidenceWarning } from './prDraft'
import { editorText, restoreLineEndings } from './editorText'
import { downloadName, importedTestGap, parseRun, patchHash, verificationSummary } from './verification'
import { ExternalTests, LocalJob } from './LocalJob'
import { Select } from './SelectMenu'
import { useModelProviders } from './modelProviders'
import {
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  Braces,
  Check,
  CircleCheck,
  CircleX,
  Code2,
  Download,
  FileCode2,
  FileSearch,
  FlaskConical,
  FolderTree,
  GitBranch,
  GitCompare,
  LoaderCircle,
  Play,
  Search,
  Sparkles,
  Terminal,
  Upload,
} from 'lucide-react'
import {
  api,
  checkFile,
  modifiedFiles,
  workFiles,
  switchFile,
  editRun,
  resetRun,
  saveFile,
  type Context,
  type Example,
  type Source,
  type StepProps,
  type Work,
} from './workflow'
import { issueId } from './model'
import GraphInvestigation from './GraphInvestigation'
import { CodeLines, DirectoryList, type Directory, type Revision } from './SourceBrowser'
import { relatedSource } from './sourceLookup'

export function useJob() {
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  async function run<T>(name: string, request: () => Promise<T>, accept: (data: T) => void) {
    if (busy) return
    setBusy(name)
    setError('')
    try {
      const data = await request()
      if (active.current) accept(data)
    } catch (e) {
      if (active.current) setError(e instanceof Error ? e.message : '未能完成请求，请重试。')
    } finally {
      if (active.current) setBusy('')
    }
  }
  const status = busy ? (
    <p className="job">
      <LoaderCircle size={16} />
      {busy}…
    </p>
  ) : error ? (
    <p className="error" role="alert">
      <CircleX />
      {error}
    </p>
  ) : null
  return { run, busy: !!busy, status }
}

export function Panel({
  icon,
  title,
  tools,
  children,
}: {
  icon: ReactNode
  title: string
  tools?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="card stage-panel">
      <header>
        {icon}
        <h2>{title}</h2>
        {tools}
      </header>
      <div className="panel-inner">{children}</div>
    </section>
  )
}

function Missing({ text, action, onClick }: { text: string; action: string; onClick: () => void }) {
  return (
    <section className="card empty">
      <FileSearch size={32} />
      <h2>{text}</h2>
      <button className="btn" onClick={onClick}>
        {action}
        <ArrowRight />
      </button>
    </section>
  )
}

const exampleGuide =
  '演示仓库的贡献约定\n\n请将本次修改限制在一份文档中，写清预期行为与可照做的示例。\n提交前运行内置文档检查，核实结果并检查 diff。\n\n仅适用于本地演练，不代表上游项目的贡献规范。'
export function Investigation({ issue, work: w, update, toast, stale }: StepProps) {
  const { busy, run, status } = useJob()
  const [tree, setTree] = useState<Context>()
  const [directory, setDirectory] = useState<Directory>()
  const [fallback, setFallback] = useState(false)
  const past = useRef(new Map<string, Directory>())
  const [preview, setPreview] = useState<Source & Partial<Revision>>()
  const [query, setQuery] = useState('')
  const [range, setRange] = useState<number | undefined>(w.sourceLine)
  const caption = useRef<HTMLDivElement>(null)
  const [confirm, setConfirm] = useState(false)
  useEffect(() => {
    setRange(w.sourceLine)
    setPreview(undefined)
    setConfirm(false)
    setDirectory((dir) => w.ref && dir?.ref !== w.ref ? undefined : dir)
  }, [w.path, w.ref, w.sourceLine])
  useEffect(() => {
    if (preview && window.matchMedia('(max-width: 859px)').matches)
      caption.current?.scrollIntoView({ block: 'center' })
  }, [preview])
  const [limit, setLimit] = useState(35)
  const file: Source | undefined =
    preview ?? (w.path ? { path: w.path, content: w.original ?? '', url: w.url ?? '' } : undefined)
  const paths = tree?.paths.filter((p) => p.toLowerCase().includes(query.trim().toLowerCase())) ?? []
  const target = preview && (preview.path !== w.path || preview.ref !== w.ref)
  const guide = issue.demo ? 'CONTRIBUTING.md' : tree?.guide
  const returnToResults = !!(tree && directory)
  function load() {
    if (issue.demo) {
      run(
        '载入演练',
        () => api<Example>('lab', { action: 'example', number: issue.number, title: issue.title }),
        (d) => {
          update({
            path: d.path,
            original: d.original,
            suggested: d.suggested,
            command: d.command,
            summary:
              w.summary ??
              (issue.number === 218
                ? 'Explain the 30-second session read timeout, distinguish it from the HTTP connection timeout and show a 60-second override.'
                : 'Add reproduction steps and the expected result to the example documentation.'),
          })
        },
      )
    } else {
      run(
        '按 Issue 关键词查找文件',
        () => relatedSource(issue.repo, issue.number, w.ref || directory?.ref || tree?.ref || '', api),
        (t) => {
          if ('entries' in t) {
            setDirectory(t)
            setFallback(true)
            return
          }
          setFallback(false)
          setTree(t)
          setDirectory(undefined)
          setPreview(undefined)
          setQuery('')
          setLimit(35)
          setRange(undefined)
          setConfirm(false)
        },
      )
    }
  }
  function browse(path: string) {
    // A chosen file owns its baseline, even after a new related-file search.
    const ref = w.ref || directory?.ref || tree?.ref || ''
    setConfirm(false)
    run(
      '读取目录',
      async () => {
        const cached = past.current.get(ref + ':' + path)
        if (cached) return cached
        const dir = await api<Directory>('tree?' + new URLSearchParams({ repo: issue.repo, ref, path }))
        if (dir.path !== path || (ref && dir.ref !== ref) || !/^[a-f0-9]{40}$/i.test(dir.ref))
          throw Error('目录版本不匹配，请重试。')
        return dir
      },
      (dir) => {
        // Small per-workspace cache for going back up the tree. Never persist repository data.
        const key = dir.ref + ':' + dir.path
        past.current.delete(key)
        past.current.set(key, dir)
        if (past.current.size > 8) past.current.delete(past.current.keys().next().value!)
        setDirectory(dir)
        setFallback(false)
      },
    )
  }
  function read(path: string, revision: Revision | undefined = tree, line?: number) {
    setConfirm(false)
    if (issue.demo) {
      setRange(undefined)
      setPreview(path === guide ? { path, content: exampleGuide, url: '' } : undefined)
    } else if (revision) {
      const { ref, branch } = revision
      run(
        '读取文件',
        () => api<Source>('file?' + new URLSearchParams({ repo: issue.repo, path, ref })),
        (source) => {
          setRange(line)
          if (line) requestAnimationFrame(() => caption.current?.scrollIntoView({ block: 'center' }))
          setPreview({ ...source, ref, branch: w.ref === ref && w.branch ? w.branch : branch })
        },
      )
    }
  }
  const selectedFiles = workFiles(w)
  const savedFile = selectedFiles.find((f) => f.path === preview?.path)
  function keepAndSwitch() {
    if (!preview || !w.ref || preview.ref !== w.ref || stale) return
    if (!savedFile && selectedFiles.length >= 8) return
    update(switchFile(w, savedFile ?? {
      path: preview.path, original: preview.content, url: preview.url, sourceLine: range,
    }))
    setConfirm(false)
    setPreview(undefined)
    toast(savedFile ? '已切换编辑文件' : '已加入修改列表，原改动已保留')
  }
  function useFile() {
    if (!preview?.ref || !preview.branch || stale) return
    if (w.path && !confirm) {
      setConfirm(true)
      return
    }
    update({
      ...resetRun,
      otherFiles: undefined,
      branch: preview.branch,
      ref: preview.ref,
      path: preview.path,
      fileChange: undefined,
      sourceLine: range,
      original: preview.content,
      url: preview.url,
      edited: undefined,
      suggested: undefined,
      command: undefined,
      before: undefined,
      summary: w.path ? undefined : w.summary,
    })
    setConfirm(false)
    setPreview(undefined)
    toast('已选定要修改的文件')
  }
  return (
    <>
    {!issue.demo && <GraphInvestigation issue={issue} work={w} context={tree} disabled={!!busy}
      stale={stale} save={(graph) => update({ graph })}
      view={(node, report) => read(node.path, { branch: report.branch, ref: report.index.ref }, node.line)}
    />}
    <div className="work-grid investigate-work">
      <Panel icon={<FileSearch />} title={issue.demo ? '演练仓库' : '仓库文件'}>
        <p className="explain">
          {issue.demo
            ? '这里使用独立的文档练习，示例代码和规则均为虚构。'
            : '按 Issue 查找相关文件，或逐层浏览目录。预览不会修改当前工作文件。'}
        </p>
        <div className="horizontal">
          {(!issue.demo || !w.path) && (
            <button
              className="btn primary"
              disabled={busy}
              onClick={() => returnToResults ? setDirectory(undefined) : load()}
            >
              <Search />
              {issue.demo ? '载入演示文件' : returnToResults ? '相关文件' : tree ? '重新调查' : '查找相关源码'}
            </button>
          )}
          {!issue.demo && !directory && (
            <button className="btn" disabled={busy} onClick={() => browse('')}>
              <FolderTree />浏览目录
            </button>
          )}
          {guide && (tree || w.path) && (!directory || directory.ref === tree?.ref) && (
            <button className="btn" disabled={busy} onClick={() => read(guide)}>
              <BookOpen />
              贡献指南
            </button>
          )}
          {tree && !guide && !directory && <small>候选中未找到贡献指南</small>}
        </div>
        {status}
        {directory && fallback && <p role="status" className="explain">
          暂时无法检索相关文件，已打开提交 {directory.ref.slice(0, 12)} 的根目录。可直接选文件或重试检索。
        </p>}
        {directory ? (
          <DirectoryList
            key={directory.ref + ':' + directory.path}
            directory={directory}
            repo={issue.repo}
            busy={busy}
            selected={(preview?.ref ?? w.ref) === directory.ref ? file?.path : undefined}
            visit={browse}
            read={(path) => read(path, directory)}
          />
        ) : tree && (
          <>
            <p className="ref">
              <GitBranch size={15} />
              {tree.branch} · {tree.ref.slice(0, 9)} · {tree.paths.length} 个文件
              {tree.truncated ? '（部分）' : ''}
            </p>
            <div className="input">
              <Search />
              <input
                aria-label="搜索文件路径"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value)
                  setLimit(35)
                }}
                placeholder="搜索文件路径"
              />
            </div>
            <div className="paths">
              {paths.slice(0, limit).map((p) => (
                <button
                  key={p}
                  disabled={busy}
                  className={file?.path === p ? 'chosen-file' : ''}
                  onClick={() => read(p)}
                >
                  <FileCode2 size={16} />
                  {p}
                </button>
              ))}
              {paths.length > limit && (
                <button className="text-btn" onClick={() => setLimit(limit + 50)}>
                  继续加载
                </button>
              )}
              {!paths.length && <p>未找到匹配的路径。</p>}
            </div>
          </>
        )}
        {w.path && (
          <div className="chosen-summary">
            <button
              className="text-btn"
              disabled={busy}
              onClick={() => {
                setPreview(undefined)
                setConfirm(false)
                setRange(undefined)
              }}
            >
              <CircleCheck />
              {w.path}
            </button>
            {w.ref && <p className="ref">已选基线 · {w.ref.slice(0, 12)}</p>}
          </div>
        )}
        <label className="work-field">
          调查结论与修改计划
          <textarea
            value={w.summary ?? ''}
            disabled={busy}
            onChange={(e) => {
              setConfirm(false)
              update({ summary: e.target.value })
            }}
            placeholder="说明根因、影响范围和修改计划。可用中文填写，启用模型后可生成英文 PR 草稿。"
          />
        </label>
      </Panel>
      <Panel
        icon={<Code2 />}
        title="源码预览"
        tools={
          file?.url && (
            <a href={file.url + (range ? '#L' + range : '')} target="_blank" rel="noreferrer">
              GitHub {range ? 'L' + range : ''} <ArrowUpRight size={16} />
            </a>
          )
        }
      >
        {file ? (
          <>
            <div className="code-caption" ref={caption}>
              <bdi>{file.path}</bdi>
              {preview?.ref && ' · ' + preview.ref.slice(0, 9)}
            </div>
            <CodeLines key={file.url || file.path} content={file.content} range={range} select={setRange} />
            {target && !issue.demo && (
              <div className="horizontal">
                {w.path && !confirm && w.ref === preview.ref && (
                  savedFile || selectedFiles.length < 8 ?
                  <button className="btn" onClick={keepAndSwitch} disabled={busy || stale}>
                    {savedFile ? '继续编辑此文件' : '保留改动并添加文件'}
                  </button> : <p className="explain">已达 8 个文件上限。</p>
                )}
                {confirm && <p className="error">更换目标会清除所有文件的改动、调查结论与测试记录。</p>}
                <button className="btn primary" onClick={useFile} disabled={busy || stale}>
                  {confirm ? '确认更换文件' : '设为修改目标'}
                </button>
                {confirm && (
                  <button className="btn" onClick={() => setConfirm(false)}>
                    取消
                  </button>
                )}
              </div>
            )}
          </>
        ) : (
          <div className="stage-blank">
            <Braces size={31} />
            <h3>选择文件预览</h3>
            <p>
              {issue.demo
                ? '载入样例后即可查看原始文档。'
                : '可查看 100 KiB 以内的文本文件，点击行号可定位到 GitHub。'}
            </p>
          </div>
        )}
      </Panel>
    </div>
    </>
  )
}

function Baseline({ work: w, update, issue }: StepProps) {
  const { busy, run, status } = useJob()
  if (issue.demo)
    return (
      <div className="baseline">
        <p className="explain">
          {issue.number === 218
            ? '检查默认的 30 秒会话读取超时，说明它与 HTTP 连接超时的区别，并给出改为 60 秒的示例。'
            : '本练习只检查文档是否包含复现步骤和预期结果，不运行上游项目。'}
        </p>
        <button
          className="btn"
          disabled={busy}
          onClick={() =>
            run(
              '复现中',
              () => checkFile(issue, w, w.original!),
              (r) => update({ before: r.baseline?.output }),
            )
          }
        >
          <Play />
          运行原文检查
        </button>
        {status}
        {w.before && <pre className="log before">{w.before}</pre>}
      </div>
    )
  return (
    <>
      <p className="explain">
        在项目环境中复现，记录预期、实际现象和命令。也可以先制作补丁，在下一步导入容器对比结果。
      </p>
      <label className="work-field">
        复现或验证命令
        <input
          value={w.command ?? ''}
          placeholder="例如 python -m pytest tests/test_client.py"
          onChange={(e) => update(editRun(w, { command: e.target.value }))}
        />
      </label>
      <label className="work-field">
        修改前的现象
        <textarea
          value={w.before ?? ''}
          placeholder="记录失败信息、复现步骤，或文档缺口。"
          onChange={(e) => update(editRun(w, { before: e.target.value }))}
        />
      </label>
      <PreviousRun work={w} update={update} />
      <details>
        <summary>如何取得相同版本的源码</summary>
        <p className="explain">在新的目录执行，按贡献指南配置测试依赖。</p>
        <pre className="log">
          git clone https://github.com/{issue.repo}.git project{'\n'}cd project{'\n'}git switch -c
          contrib/issue-{issue.number} {w.ref}
        </pre>
      </details>
    </>
  )
}

function PreviousRun({ work, update }: Pick<StepProps, 'work' | 'update'>) {
  const record = work.previousRun
  if (!record) return null
  return (
    <details>
      <summary>上次验证记录 · 仅本机保留</summary>
      <p className="explain">恢复将替换当前命令和修改前后记录。请重新验证并选择结论。</p>
      <pre className="log">{[record.command, record.before, record.after].filter(Boolean).join('\n\n')}</pre>
      <button className="btn" onClick={() => update({
        ...editRun(work, { command: record.command, before: record.before, after: record.after }),
        previousRun: { command: work.command, before: work.before, after: work.after },
      })}>
        恢复上次记录
      </button>
    </details>
  )
}

type CommitCheck = (id: string) => Promise<boolean>

function LocalSave({ work, id, committed, stale }: {
  work: Work; id: string; committed: CommitCheck; stale?: boolean
}) {
  const [last, setLast] = useState<{ work: Work; ok: boolean }>()
  useEffect(() => {
    let live = true
    void committed(id).then((ok) => {
      if (live) setLast({ work, ok })
    })
    return () => { live = false }
  }, [id, work, committed, stale])
  // Only acknowledge this exact edit after all queued IndexedDB writes finish.
  const state = stale ? 'conflict' : last?.work !== work ? 'pending' : last.ok ? 'saved' : 'failed'
  return <small className="local-save" data-state={state}>
    {state === 'saved' ? '已保存到本机' : state === 'pending' ? '保存中，请勿刷新' :
      state === 'conflict' ? '有其他版本，请核对' : '未保存，请备份改动'}
  </small>
}

export function Changes(props: StepProps & { committed: CommitCheck }) {
  const { issue, work: w, update, go, toast, stale } = props
  const { busy, run, status } = useJob()
  const [removePath, setRemovePath] = useState('')
  const [mode, setMode] = useState<'edit' | 'original' | 'diff'>('edit')
  const { options, error: modelError } = useModelProviders(!issue.demo)
  const [selected, setSelected] = useState('')
  const [provider, model] = options.find(([id]) => id === selected) ?? options[0] ?? []
  const [proposal, setProposal] = useState<{ edited: string; summary: string }>()
  const [confirm, setConfirm] = useState(false)
  if (w.original === undefined || !w.path)
    return <Missing text="先锁定要修改的文件" action="源码调查" onClick={() => go(1)} />
  const original = w.original
  const edited = w.edited ?? original
  const files = workFiles(w)
  const changes = modifiedFiles(w).length
  function edit(text: string, summary = w.summary) {
    setRemovePath('')
    update({ ...resetRun, edited: text, summary })
    setConfirm(false)
    setMode('edit')
    setProposal(undefined)
  }
  function test() {
    run(
      '生成并检查补丁',
      () => checkFile(issue, w, edited),
      (check) => {
        const result: Partial<Work> = { check }
        if (check.result) {
          result.before = check.baseline?.output
          result.after = check.result.output
          result.origin = 'example'
          result.runVersion = (w.runVersion ?? 0) + 1
          result.outcome = check.result.passed ? 'pass' : 'fail'
        }
        update(result)
        setMode('diff')
        toast(
          check.checks.every((c) => c.passed) && (check.result?.passed ?? true)
            ? '检查完成，请审阅差异'
            : '有未通过的检查，请查看验证结果',
        )
      },
    )
  }
  return (
    <div className="work-grid change-grid">
      <Panel icon={<Terminal />} title="复现问题">
        <Baseline {...props} />
        <h3 className="subheading">修改计划</h3>
        <p className="explain">{w.summary || '尚未记录调查结论。'}</p>
        {issue.demo ? (
          <button
            disabled={busy || edited === w.suggested}
            className="btn"
            onClick={() => {
              if (edited !== w.original && !confirm) {
                setConfirm(true)
                return
              }
              edit(w.suggested!)
            }}
          >
            <Sparkles />
            {confirm ? '确认覆盖当前修改' : '采用示例修改'}
          </button>
        ) : model ? (
          <>
            {options.length > 1 && (
              <Select
                label="代码建议模型"
                value={provider}
                disabled={busy}
                options={options}
                onChange={(id) => {
                  setSelected(id)
                  setProposal(undefined)
                }}
              />
            )}
            <button
              disabled={busy}
              className="btn"
              onClick={() =>
                run(
                  '等待模型 API 响应',
                  () =>
                    api<{ edited: string; summary: string }>('assistant', {
                      provider,
                      title: issue.title,
                      description: issue.body,
                      path: w.path,
                      original: w.original,
                    }),
                  setProposal,
                )
              }
            >
              <Sparkles />
              生成修改建议
            </button>
            <p className="explain">点击后会将公开 Issue 和当前文件的原文发给 {model}。</p>
            {proposal && (
              <div>
                <p>{proposal.summary}</p>
                <button className="btn" onClick={() => edit(proposal.edited, w.summary?.trim() ? w.summary : proposal.summary)}>
                  替换编辑区内容
                </button>
              </div>
            )}
          </>
        ) : (
          <p className="explain">
            {modelError || '可直接编辑文件。'}
          </p>
        )}
      </Panel>
      <Panel
        icon={<FileCode2 />}
        title="修改文件"
        tools={
          <span className="file-chip" data-tip={w.path}>
            {w.path}
          </span>
        }
      >
        {!issue.demo && (
          <div className="patch-files">
            <div className="horizontal">
              <strong>{changes} / {files.length} 个文件有改动</strong>
              <LocalSave id={issueId(issue)} work={w} committed={props.committed} stale={stale} />
              <button className="text-btn" disabled={busy} onClick={() => go(1)}>添加或查看文件</button>
            </div>
            {files.length > 1 && <div className="patch-paths">
              {files.map((file) => <button key={file.path} disabled={busy || stale}
                aria-pressed={file.path === w.path} onClick={() => {
                  setProposal(undefined)
                  setConfirm(false)
                  setMode('edit')
                  setRemovePath('')
                  if (file.path !== w.path) update(switchFile(w, file))
                }}>
                  {file.edited !== undefined && file.edited !== file.original ? '● ' : ''}{file.path}
                </button>)}
            </div>}
          </div>
        )}
        {files.length > 1 && (
          <div className="horizontal">
            {removePath === w.path ? (
              <>
                <span className="error">移出后会清除该文件的改动和本轮检查结果。</span>
                <button className="text-btn" disabled={busy || stale} onClick={() => {
                  update({ ...resetRun, ...switchFile(w, files[1]), otherFiles: files.slice(2) })
                  setMode('edit')
                  setRemovePath('')
                  setProposal(undefined)
                }}>确认移出</button>
                <button className="text-btn" onClick={() => setRemovePath('')}>取消</button>
              </>
            ) : (
              <button className="text-btn" disabled={busy || stale} onClick={() => setRemovePath(w.path!)}>
                移出当前文件
              </button>
            )}
          </div>
        )}
        {w.fileChange && <p className="ref">{w.fileChange.startsWith('add') ? '新增文件' :
          edited ? '已恢复文件，将保留当前编辑' : '删除文件 · 输入内容可恢复'}</p>}
        <div className="subtabs">
          <button aria-pressed={mode === 'original'} onClick={() => setMode('original')}>
            原文
          </button>
          <button aria-pressed={mode === 'edit'} onClick={() => setMode('edit')}>
            编辑
          </button>
          {w.check && (
            <button aria-pressed={mode === 'diff'} onClick={() => setMode('diff')}>
              差异 +{w.check.added} −{w.check.removed}
            </button>
          )}
        </div>
        {mode === 'diff' && w.check ? (
          <Diff text={w.check.patch} />
        ) : (
          <textarea
            className="code-editor"
            aria-label="文件内容"
            spellCheck={false}
            readOnly={mode === 'original' || busy}
            value={editorText(mode === 'original' ? original : edited)}
            onChange={(e) => edit(restoreLineEndings(original, edited, e.target.value, e.target.selectionStart))}
          />
        )}
        {status}
        {w.check && (
          <p className="explain">
            {w.check.checks.filter((c) => c.passed).length} / {w.check.checks.length} 项静态检查通过
            {w.check.result && (w.check.result.passed ? ' · 演练检查通过' : ' · 演练检查未通过')}
          </p>
        )}
        {!issue.demo && (
          <p className="explain">检查会把所有已改文件的原文和修改稿发往当前服务。请先移除密钥及私人数据。</p>
        )}
        <div className="horizontal">
          {w.check?.patch && (
            <button className="text-btn" onClick={() => saveFile(downloadName(issue, w.ref, 'patch', w.check?.digest), w.check!.patch)}>
              <Download />
              下载补丁
            </button>
          )}
          <button className="btn primary" disabled={busy || !changes} onClick={test}>
            <GitCompare />
            生成补丁并检查
          </button>
        </div>
      </Panel>
    </div>
  )
}

export function Diff({ text, paths }: { text: string; paths?: string[] }) {
  const [file, setFile] = useState('')
  const selected = paths?.indexOf(file) ?? -1
  const partial = selected >= 0 ? text.split(/(?=^diff --git )/m)[selected] : undefined
  return <>
    {paths && paths.length > 1 && <div className="work-field">
      按文件审阅
      <Select label="按文件审阅" variant="field" value={file} onChange={setFile}
        options={[['', `全部 ${paths.length} 个文件`], ...paths.map((p): [string, string] => [p, p])]} />
    </div>}
    <DiffLines key={file} text={partial ?? text} />
  </>
}

function DiffLines({ text }: { text: string }) {
  const [page, setPage] = useState(0)
  const lines = text.split('\n')
  const count = 800
  const start = Math.min(page, Math.floor((lines.length - 1) / count)) * count
  return (
    <>
    {lines.length > count && <div className="codex-actions">
      <button className="btn" disabled={!start} onClick={() => setPage(start / count - 1)}>上一段</button>
      <span>{start + 1}–{Math.min(lines.length, start + count)} / {lines.length} 行</span>
      <button className="btn" disabled={start + count >= lines.length} onClick={() => setPage(start / count + 1)}>下一段</button>
    </div>}
    <pre className="diff" key={start}>
      {lines.slice(start, start + count).map((line, i) => (
        <span
          key={i}
          className={
            /^(?:diff --git |index |@@|--- |\+\+\+ )/.test(line)
              ? 'hunk'
              : line.startsWith('+')
                ? 'add'
                : line.startsWith('-')
                  ? 'del'
                  : ''
          }
        >
          {line || ' '}
        </span>
      ))}
    </pre>
    </>
  )
}

export function Verification({ issue, work: w, update, go, jobToken, stale, localCodex }: StepProps & { localCodex?: boolean }) {
  const { busy, run, status } = useJob()
  const file = useRef<HTMLInputElement>(null)
  const [record, setRecord] = useState('')
  const [code, setCode] = useState('')
  const local = localCodex && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)
  if (!w.check?.patch)
    return <Missing text="先完成修改并生成补丁" action="复现与修改" onClick={() => go(2)} />
  const check = w.check
  const gap = importedTestGap(w)
  const outcome = gap ? undefined : w.outcome
  const summary = !w.publicVerification?.trim() && verificationSummary(w)
  function acceptRun(data: Partial<Work>) {
    update({ ...data, check: { ...check, jobId: undefined },
      ...((w.before || w.after) && { previousRun: { before: w.before, after: w.after, command: w.command } }) })
    setRecord('')
    setCode('')
  }
  function receive() {
    run('读取本机回归记录', async () => {
      const data = await api('verification/result', {
        id: code.trim(), commit: w.ref, patchSha256: await patchHash(check.patch),
      })
      return parseRun(JSON.stringify(data), w)
    }, acceptRun)
  }
  function importRun(input: Blob) {
    run(
      '核对回归记录',
      async () => {
        if (input.size > 256000) throw Error('记录过大，请导入 CLI 生成的 JSON 文件。')
        return parseRun(await input.text(), w)
      },
      acceptRun,
    )
  }
  return (
    <div className="work-grid verify-grid">
      <Panel
        icon={<GitCompare />}
        title="补丁审查"
        tools={
          <button className="text-btn" onClick={() => saveFile(downloadName(issue, w.ref, 'patch', w.check?.digest), check.patch)}>
            <Download />
            下载补丁
          </button>
        }
      >
        <Diff text={check.patch} paths={w.codex?.report?.paths} />
        <div className="check-results">
          {check.checks.map((c) => (
            <div key={c.name}>
              {c.passed ? <CircleCheck /> : <CircleX className="error" />}
              <b>{c.name}</b>
              <span>{c.detail}</span>
            </div>
          ))}
        </div>
      </Panel>
      <Panel
        icon={<FlaskConical />}
        title="回归验证"
        tools={
          <span className={'result ' + outcome}>
            {check.jobId ? '查看本机复测' : gap ? '未验证' : outcome === 'pass'
              ? '已通过'
              : outcome === 'fail'
                ? '未通过'
                : outcome === 'skip'
                  ? '已跳过'
                  : '待验证'}
          </span>
        }
      >
        {issue.demo ? (
          <>
            <p className="explain">{w.command}</p>
            <h3>修改前</h3>
            <pre className="log before">{w.before}</pre>
            <h3>修改后</h3>
            <pre className={'log ' + w.outcome}>{w.after}</pre>
            <p className="explain">此处只验证演示文档，真实项目需运行其自身的测试。</p>
          </>
        ) : (
          <>
            {w.codex?.report ? <>
            <p className="explain">已核对任务与补丁。请在相同基线上独立复测。外部报告不会自动标记通过。</p>
            <button className="text-btn" onClick={() => go(2)}>查看任务包与继续编辑</button>
            <details>
              <summary>查看外部测试和风险 · {w.codex.report.tests.length} 条测试记录</summary>
              <ExternalTests tests={w.codex.report.tests} />
              {w.codex.report.risks.map((r, k) => <p className="pr-alert" key={k}>{r}</p>)}
            </details>
            <label className="work-field">修改摘要
              <textarea maxLength={2000} value={w.summary ?? ''} onChange={e => update({ summary: e.target.value })} />
            </label>
            </> : null}
            {jobToken && w.ref && check.digest && <LocalJob token={jobToken} id={check.jobId}
              disabled={busy || stale || !!w.pr?.tracked || check.checks.some(c => !c.passed)}
              spec={{ kind: 'verify', repo: issue.repo, issue: issue.number, baseSha: w.ref,
                patch: check.patch, patchSha256: check.digest }}
              saveId={jobId => update({ check: { ...check, jobId } })}
              receive={async raw => acceptRun(await parseRun(raw, w))} />}
            <fieldset className="run-inputs" disabled={!!jobToken && !!check.jobId}>
            <p className="explain">
              请导入容器或本机验证记录，也可以手动填写。
              只把下方的公开摘要写入 PR 草稿。
            </p>
            {local && w.ref && <>
              <div className="verification-transfer">
                <input aria-label="本机回传码" autoComplete="off" spellCheck={false} maxLength={64}
                  placeholder="粘贴 CLI 回传码" value={code} disabled={busy || stale}
                  onChange={e => setCode(e.target.value.trim())} />
                <button className="btn" disabled={busy || stale || !/^[a-f0-9]{32}$/.test(code)}
                  onClick={receive}>读取本机记录</button>
              </div>
              <small>运行 CLI 时加 <code>--handoff</code> 生成一次性回传码，1 小时内有效。请勿分享。</small>
            </>}
            <div className="codex-actions">
              <button className="btn" disabled={busy || stale} onClick={() => file.current?.click()}
                onDragOver={e => e.preventDefault()}
                onDrop={e => {
                  e.preventDefault()
                  const files = e.dataTransfer.files
                  if (files.length === 1 && !busy && !stale && !e.currentTarget.matches(':disabled')) importRun(files[0])
                }}>
                <Upload />
                导入回归记录
              </button>
              <span>或将 JSON 文件拖到按钮上</span>
            </div>
            <input
              type="file"
              aria-label="回归记录文件"
              hidden
              ref={file}
              accept=".json"
              onChange={(e) => {
                const f = e.target.files?.[0]
                if (f) importRun(f)
                e.target.value = ''
              }}
            />
            <details>
              <summary>粘贴回归记录 JSON</summary>
              <label className="work-field">
                回归记录 JSON
                <textarea maxLength={256000} value={record} disabled={busy} spellCheck={false}
                  onChange={e => setRecord(e.target.value)} />
              </label>
              <button className="btn" disabled={busy || stale || !record.trim()}
                onClick={() => importRun(new Blob([record]))}>校验并导入</button>
            </details>
            {status}
            <details>
              <summary>如何在本机验证可信代码</summary>
              <p className="explain">在 ContribLens 目录运行，替换项目路径和测试命令。本机模式直接运行代码，不提供沙箱。仅对已审查的项目使用。</p>
              <pre className="log">{`python contriblens_cli.py --local --repo ./project --patch "${downloadName(issue, w.ref, 'patch', w.check?.digest)}" --expect-output "OK" ${local ? '--handoff ' : ''}--output result.json -- python -m unittest discover -s tests`}</pre>
              <p className="explain">--expect-output 检查输出末尾 8 KiB。也可用 --expect-file 要求生成非空文件。两次运行使用独立目录，断言失败时即使退出码为 0 也判失败。</p>
            </details>
            <details>
              <summary>如何使用隔离容器测试</summary>
              <p className="explain">
                将项目检出到提交 {w.ref?.slice(0, 12)}。在 ContribLens
                目录运行下方示例，按项目替换仓库路径、镜像和命令。镜像需预装测试依赖。
              </p>
              <pre className="log">
                python3 contriblens_cli.py --repo ./project --image python:3.12-alpine --patch{' '}
                {downloadName(issue, w.ref, 'patch', w.check?.digest)} {local && '--handoff '}--output result.json -- python -m unittest discover
              </pre>
              <p className="explain">
                测试完成后导入 result.json。准备 PR 前，在自己的分支执行 git apply --check{' '}
                {downloadName(issue, w.ref, 'patch', w.check?.digest)}，再执行 git apply {downloadName(issue, w.ref, 'patch', w.check?.digest)}，检查、提交并推送。
              </p>
            </details>
            <p className="run-origin">
              {w.origin === 'docker' ? '容器记录 · 提交及补丁匹配' : w.origin === 'local' ? '本机记录 · 提交、补丁与断言匹配' : '手动记录'}
            </p>
            <PreviousRun work={w} update={update} />
            {gap && <p role="alert" className="pr-alert">
              修改后的测试{gap === 'skipped' ? '全部跳过' : '未发现用例'}，退出码为 0 也不能确认修复。请核对环境和测试选择后重新验证。
            </p>}
            {(w.origin === 'docker' || w.origin === 'local') && (
              <p className="explain">如需更改导入结论，请先填写新的验证记录或跳过原因。</p>
            )}
            <label className="work-field">
              验证命令
              <input
                disabled={busy}
                value={w.command ?? ''}
                onChange={(e) => update(editRun(w, { command: e.target.value }))}
              />
            </label>
            <label className="work-field">
              修改前
              <textarea
                disabled={busy}
                value={w.before ?? ''}
                onChange={(e) => update(editRun(w, { before: e.target.value }))}
              />
            </label>
            <label className="work-field">
              修改后或跳过原因
              <textarea
                disabled={busy}
                value={w.after ?? ''}
                onChange={(e) => update(editRun(w, { after: e.target.value }))}
              />
            </label>
            <div className="subtabs">
              {(['pass', 'fail', 'skip'] as const).map((k, i) => (
                <button
                  key={k}
                  disabled={busy || !w.after?.trim() || ((w.origin === 'docker' || w.origin === 'local') && outcome !== k)}
                  aria-pressed={outcome === k}
                  onClick={() => {
                    if (w.outcome === k) return
                    update({ origin: 'manual', publicVerification: undefined, outcome: k, runVersion: (w.runVersion ?? 0) + 1 })
                  }}
                >
                  {k === outcome && <Check size={15} />}
                  {['通过', '失败', '说明原因后跳过'][i]}
                </button>
              ))}
            </div>
            {outcome && <>
              {summary &&
                <button className="text-btn" onClick={() => update({ publicVerification: summary })}>
                  根据复测记录填入英文摘要</button>}
              <label className="work-field">
                公开验证摘要（英文）{w.codex && <span aria-hidden="true"> *</span>}
                <textarea id="public-verification" maxLength={900} value={w.publicVerification ?? ''}
                  placeholder="Describe what failed before the change and what passed afterwards."
                  onChange={e => update({ publicVerification: e.target.value })} />
              </label>
              {w.codex && !w.publicVerification?.trim() && <p className="explain">请填写已独立核实的测试结果或未运行的原因。</p>}
              {evidenceWarning(w.publicVerification) && <p role="alert" className="error">{evidenceWarning(w.publicVerification)}</p>}
              <p className="explain">此摘要会进入 PR，并在生成双语稿时发给模型。请勿填写凭据、私人路径或原始日志。</p>
              <label className="check">
                <input type="checkbox" checked={!!w.fixesIssue}
                  onChange={e => update({ fixesIssue: e.target.checked })} />
                合并后关闭此 Issue（Fixes #{issue.number}）
              </label>
            </>}
            </fieldset>
          </>
        )}
      </Panel>
    </div>
  )
}
