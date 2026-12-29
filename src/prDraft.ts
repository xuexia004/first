import type { Issue } from './types'
import type { Work } from './workflow'

const results = { pass: 'Passed', fail: 'Failed', skip: 'Skipped' }

export type DraftBasis = {
  summary: string
  verification: string
  run?: number
}

// Explicit allowlist for public PRs. Commands, output, and private notes are
// never copied, even when an imported result is subsequently marked manual.
export function generatePR(issue: Issue, work: Work) {
  const { check, path, ref, outcome } = work
  const summary = [
    issue.demo && '**Local simulation only.**',
    '## Summary',
    work.summary?.trim(),
    check?.paths?.length
      ? (check.paths.length > 1 ? 'Files: ' : 'File: ') + check.paths.join(', ')
      : path && 'File: ' + path,
    check && `Patch: +${check.added} / -${check.removed} lines`,
    ref && 'Base commit: ' + ref,
    `Related to #${issue.number}`,
  ].filter(Boolean).join('\n\n')

  const exits = work.origin === 'docker' && work.exits
  const evidence = [
    check?.checks.length &&
      `Patch checks: ${check.checks.filter((c) => c.passed).length}/${check.checks.length} passed`,
    outcome && 'Reported result: ' + results[outcome],
    exits && Number.isSafeInteger(exits.before) && 'Before: Exit ' + exits.before,
    exits && Number.isSafeInteger(exits.after) && 'After: Exit ' + exits.after,
  ].filter(Boolean)
  const verification = '## Verification\n\n' + (evidence.join('\n\n') || 'No verification recorded yet.')
  return {
    title: issue.title.replace(/\s+/g, ' ').trim(),
    body: summary + '\n\n' + verification,
    basis: { summary, verification, run: work.runVersion },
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
  const status = work.outcome && results[work.outcome].toLowerCase()
  const inconsistent = [...body.matchAll(/Reported result:[ \t]*(Passed|Failed|Skipped)\b/gi)].some(
    (match) => match[1].toLowerCase() !== status,
  )
  return { body, refreshed, conflict, inconsistent }
}
