'use client'

import { memo } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import { safeMarkdownUrl } from '../../lib/specMarkdown'

const components: Components = {
  a({ href, children }) {
    const safe = safeMarkdownUrl(String(href || ''))
    if (!safe) return <span>{children}</span>
    return (
      <a href={safe} rel="noreferrer noopener" target="_blank">
        {children}
      </a>
    )
  },
}

/** Spec review markdown: no raw HTML, no javascript: links. */
export const SpecMarkdown = memo(function SpecMarkdown({ text }: { text: string }) {
  return (
    <div className="markdown-body" data-testid="spec-review-markdown">
      <ReactMarkdown urlTransform={safeMarkdownUrl} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  )
})
