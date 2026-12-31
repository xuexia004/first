import type { SVGProps } from 'react'

// The open issue ring shares its top-right arc with the assistant spark.
export function IssueAI({ size = 22, ...props }: SVGProps<SVGSVGElement> & { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 28 28" fill="none" aria-hidden="true" {...props}>
      <path d="M13.5 4.4A10.4 10.4 0 1 0 23.6 15" stroke="currentColor" strokeWidth="2.35" strokeLinecap="round" />
      <circle cx="13.2" cy="14.8" r="3.3" fill="currentColor" />
      <path d="M20.7.9c1.05 4.35 1.9 5.2 6.2 6.25-4.3 1.05-5.15 1.9-6.2 6.25-1.05-4.35-1.9-5.2-6.2-6.25C18.8 6.1 19.65 5.25 20.7.9Z"
        fill="currentColor" stroke="currentColor" strokeWidth=".85" strokeLinejoin="round" />
    </svg>
  )
}
