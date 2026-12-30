import type { Issue } from './types'
import type { Work } from './workflow'
import { importedTestGap } from './verification.ts'

const results = { pass: 'Passed', fail: 'Failed', skip: 'Skipped' }
const zhResults = { pass: '通过', fail: '未通过', skip: '已跳过' }
const han = /\p{Script=Han}/u

export function evidenceWarning(text = '') {
  if (/\p{Script=Han}/u.test(text)) return '请用英文填写公开摘要，中文说明可保留在本地验证记录。'
  if (/(?:\b[A-Z]:[\\/]|\/(?:home|Users)\/|https?:\/\/[^/\s?#]+@|gh[pousr]_|github_pat_|sk-[a-z0-9]{12}|bearer\s+\S+|BEGIN [A-Z ]*PRIVATE KEY)/i.test(text))
    return '摘要可能包含本地路径或凭据，请移除后再公开。'
  return ''
}

export type ChineseReview = { sourceTitle: string; sourceBody: string; titleZh: string; bodyZh: string }
export type BilingualCopy = { title: string; summary: string; titleZh: string; summaryZh: string; verificationZh?: string }

export function currentReview(review: ChineseReview | undefined, title: string, body: string) {
  return review?.sourceTitle === title && review.sourceBody === body ? review : undefined
}

export type DraftBasis = {
  summary: string
  verification: string
  run?: number
}

// Explicit allowlist for public PRs. Commands, output, and private notes are
// never copied, even when an imported result is subsequently marked manual.
function sections(issue: Issue, work: Work, description: string, zh = false, verificationZh?: string) {
  const { check, path, ref, outcome } = work
  const summary = [
    issue.demo && (zh ? '**仅供本地演练。**' : '**Local simulation only.**'),
    zh ? '## 修改摘要' : '## Summary',
    description,
    check?.paths?.length
      ? (zh ? '文件 ' : check.paths.length > 1 ? 'Files: ' : 'File: ') + check.paths.join(zh ? '、' : ', ')
      : path && (zh ? '文件 ' : 'File: ') + path,
    check && (zh ? `改动 +${check.added} / -${check.removed} 行` : `Patch: +${check.added} / -${check.removed} lines`),
    ref && (zh ? '基线提交 ' : 'Base commit: ') + ref,
    (work.fixesIssue ? (zh ? '修复 #' : 'Fixes #') : (zh ? '关联 Issue #' : 'Related to #')) + issue.number,
  ].filter(Boolean).join('\n\n')

  const exits = (work.origin === 'docker' || work.origin === 'local') && work.exits
  const gap = importedTestGap(work)
  const checks = check && `${check.checks.filter(c => c.passed).length}/${check.checks.length}`
  const evidence = [
    !gap && !evidenceWarning(work.publicVerification) && work.publicVerification?.trim() && (zh ? verificationZh || work.publicVerification.trim() : work.publicVerification.trim()),
    check?.checks.length && (zh ? `补丁检查通过 ${checks} 项` : `Patch checks: ${checks} passed`),
    gap ? (zh ? '未验证（未发现测试或用例全部跳过）' : 'Reported result: Not verified (' +
      (gap === 'skipped' ? 'all tests skipped' : 'no tests found') + ')')
      : outcome && (zh ? '记录的结果为' + zhResults[outcome] : 'Reported result: ' + results[outcome]),
    exits && Number.isSafeInteger(exits.before) && (zh ? '修改前退出码 ' : 'Before: Exit ') + exits.before,
    exits && Number.isSafeInteger(exits.after) && (zh ? '修改后退出码 ' : 'After: Exit ') + exits.after,
  ].filter(Boolean)
  const verification = (zh ? '## 验证记录\n\n' : '## Verification\n\n') +
    (evidence.join('\n\n') || (zh ? '尚无验证记录。' : 'No verification recorded yet.'))
  return { summary, verification, body: summary + '\n\n' + verification }
}

export function generatePR(issue: Issue, work: Work) {
  const title = issue.title.replace(/\s+/g, ' ').trim()
  const description = work.summary?.trim() ?? ''
  const { summary, verification, body } = sections(issue, work, description)
  // Preserve the source basis for change detection when the public template omits Chinese prose.
  return {
    title: han.test(title) ? 'Update ' + (work.path || 'project') + ' for #' + issue.number : title,
    body: han.test(description) ? sections(issue, work, '').body : body,
    needsEnglish: han.test(description),
    basis: { summary, verification, run: work.runVersion },
  }
}

export function bilingualDraft(issue: Issue, work: Work, copy: BilingualCopy) {
  const title = copy.title
  const body = sections(issue, work, copy.summary).body
  const bodyZh = sections(issue, work, copy.summaryZh, true, copy.verificationZh).body
  return {
    title, body, bodyBasis: generatePR(issue, work).basis,
    localReview: { sourceTitle: title, sourceBody: body, titleZh: copy.titleZh, bodyZh },
  }
}

// Rebase only intact sections, exactly once. If the user rewrote a section
// or an older app stored a body without provenance, keep it for private
// recovery and require review before copying or opening the new version.
export function reviewDraft(work: Work, generated: ReturnType<typeof generatePR>) {
  const prior = work.pr?.bodyBasis
  const current = generated.basis
  let body = work.pr?.body ?? generated.body
  let refreshed = false
  let conflict = false
  if (work.pr?.body !== undefined) {
    if (!prior) {
      conflict = true
    } else {
      for (const key of ['summary', 'verification'] as const) {
        const old = prior[key]
        // Chinese source notes are a change detector only. Never rebase them into public text.
        if (key === 'summary' && generated.needsEnglish && (old !== current.summary || body.includes(old))) {
          conflict = true
          break
        }
        if (old === current[key] && (key !== 'verification' || prior.run === current.run)) continue
        if (!old || !body.includes(old) || body.indexOf(old) !== body.lastIndexOf(old)) {
          conflict = true
          break
        }
        body = body.replace(old, () => current[key])
        refreshed = true
      }
    }
  }
  if (conflict) body = generated.body
  // Reject contradictory generated status lines, including duplicates.
  const status = !importedTestGap(work) && work.outcome && results[work.outcome].toLowerCase()
  const inconsistent = [...body.matchAll(/Reported result:[ \t]*(Passed|Failed|Skipped)\b/gi)].some(
    (match) => match[1].toLowerCase() !== status,
  )
  return { body, refreshed, conflict, inconsistent }
}
