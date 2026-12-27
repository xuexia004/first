import Markdown from 'react-markdown'
import gfm from 'remark-gfm'

// Keep remote media out of the page. A user can choose to view it on GitHub.
export default function MarkdownBody({ text, base }: { text: string; base: string }) {
  return (
    <div className="issue-markdown">
      <Markdown
        remarkPlugins={[gfm]}
        skipHtml
        urlTransform={(value) => {
          try {
            const url = new URL(value, base || 'https://github.com/')
            if (url.protocol === 'https:' || url.protocol === 'http:') return url.href
          } catch {
            /* Invalid links render as text. */
          }
          return ''
        }}
        components={{
          a: ({ href, children }) =>
            href ? (
              <a target="_blank" rel="noreferrer" href={href}>
                {children}
              </a>
            ) : (
              <>{children}</>
            ),
          img: ({ src, alt }) => (
            <a href={(typeof src === 'string' && src) || undefined} target="_blank" rel="noreferrer">
              {alt || '查看图片'} ↗
            </a>
          ),
          input: ({ checked }) => (
            <span aria-label={checked ? '已完成' : '未完成'}>{checked ? '☑' : '☐'} </span>
          ),
          h1: ({ children }) => <h3>{children}</h3>,
          h2: ({ children }) => <h3>{children}</h3>,
        }}
      >
        {text || '原文未填写说明。'}
      </Markdown>
    </div>
  )
}
