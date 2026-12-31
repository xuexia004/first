import { BookMarked, CircleDot, GitBranch, GitFork, Scale, Star } from 'lucide-react'
import { dateText, useRepository } from './discovery'
import { repoName } from './model'
import type { Issue } from './types'

export function Repository({ issue, full = false }: { issue: Issue; full?: boolean }) {
  const { meta, failed, retry } = useRepository(issue)
  const url = !issue.demo ? 'https://github.com/' + issue.repo : undefined
  const format = (n: number) => Number.isFinite(n) ? n.toLocaleString('en-US') : '未知'
  return (
    <section className={'repository ' + (full ? 'card repo-full' : 'repo-preview')}>
      <div className="repo-heading">
        <BookMarked size={16} />
        <a href={url} data-tip={issue.repo} target="_blank" rel="noreferrer">
          {issue.demo ? repoName(issue) : issue.repo}
          {url && ' ↗'}
        </a>
        {(meta?.language || issue.language) && <span>{meta?.language || issue.language}</span>}
      </div>
      {issue.demo ? (
        full && (
          <p>
            演示用例 · {issue.repo} · #{issue.number}
          </p>
        )
      ) : meta ? (
        <>
          {full && meta.description && <p>{meta.description}</p>}
          <div className="repo-metrics">
            <span data-tip="Star" aria-label={'Star ' + format(meta.stars)} className={full ? undefined : 'preview-stars'}>
              <Star size={14} />
              {format(meta.stars)}
            </span>
            <span data-tip="Fork" aria-label={'Fork ' + format(meta.forks)}>
              <GitFork size={14} />
              {format(meta.forks)}
            </span>
            <span data-tip="开放的 Issue 和 PR" aria-label={'开放的 Issue 和 PR ' + format(meta.openIssues)}>
              <CircleDot size={14} />
              {format(meta.openIssues)} 开放项
            </span>
            {meta.license && (
              <span>
                <Scale size={14} />
                {meta.license}
              </span>
            )}
          </div>
          {full && (
            <>
              <div className="repo-metrics">
                <span>
                  <GitBranch size={14} />
                  {meta.defaultBranch}
                </span>
                <span>仓库更新于 {dateText(meta.updatedAt)}</span>
                {meta.archived && <b>已归档</b>}
              </div>
              {!!meta.topics.length && (
                <div className="repo-topics">
                  {meta.topics.slice(0, 6).map((topic) => (
                    <a
                      key={topic}
                      href={'https://github.com/topics/' + encodeURIComponent(topic)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {topic}
                    </a>
                  ))}
                </div>
              )}
              <div className="repo-shortcuts">
                <a href={url + '#readme'} target="_blank" rel="noreferrer">
                  README ↗
                </a>
                <a href={url + '/issues'} target="_blank" rel="noreferrer">
                  Issues ↗
                </a>
                <a href={url + '/pulls'} target="_blank" rel="noreferrer">
                  Pull requests ↗
                </a>
              </div>
            </>
          )}
        </>
      ) : failed ? (
        <button className="text-btn" onClick={retry}>
          重试读取仓库信息
        </button>
      ) : (
        <div className="repo-metrics">
          <span>正在读取仓库信息…</span>
        </div>
      )}
    </section>
  )
}
