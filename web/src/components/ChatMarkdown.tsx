'use client'

import { memo, useEffect, useState, type ReactNode } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import { getCachedMermaid, isMermaidLang, renderMermaid, type MermaidResult } from '../lib/mermaidSafe'

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.style.position = 'fixed'
      ta.style.left = '-9999px'
      document.body.appendChild(ta)
      ta.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(ta)
      return ok
    } catch {
      return false
    }
  }
}

function CodeBlock({ className, children }: { className?: string; children?: ReactNode }) {
  const text = String(children ?? '').replace(/\n$/, '')
  const lang = /language-([\w-]+)/.exec(className || '')?.[1] || ''
  const [copied, setCopied] = useState(false)
  return (
    <div className="hb-md-pre-wrap">
      <div className="hb-md-pre-bar">
        <span className="hb-md-pre-lang">{lang || 'code'}</span>
        <button
          type="button"
          className="hb-md-pre-copy"
          onClick={() => {
            void copyText(text).then((ok) => {
              if (!ok) return
              setCopied(true)
              window.setTimeout(() => setCopied(false), 1200)
            })
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className={className}>
        <code className={className}>{text}</code>
      </pre>
    </div>
  )
}

const MermaidBlock = memo(function MermaidBlock({ className, children }: { className?: string; children?: ReactNode }) {
  const code = String(children ?? '').replace(/\n$/, '')
  const [state, setState] = useState<{ res?: MermaidResult; failed?: boolean }>(() => {
    const res = getCachedMermaid(code)
    return res ? { res } : {}
  })
  useEffect(() => {
    let alive = true
    const cached = getCachedMermaid(code)
    if (cached) {
      setState({ res: cached })
      return
    }
    renderMermaid(code)
      .then((res) => alive && setState({ res }))
      .catch(() => alive && setState({ failed: true }))
    return () => {
      alive = false
    }
  }, [code])
  // Invalid, oversized or still-streaming diagrams show as a plain code block.
  if (state.failed) return <CodeBlock className={className}>{code}</CodeBlock>
  if (!state.res) return <div className="hb-md-mermaid hb-md-mermaid-loading">Rendering diagram…</div>
  const { uri, width, height } = state.res
  return (
    <div className="hb-md-mermaid">
      <img src={uri} alt="Mermaid diagram" width={width} height={height} style={{ maxWidth: 'none' }} />
    </div>
  )
})

const markdownComponents: Components = {
  pre({ children }) {
    return <>{children}</>
  },
  code({ className, children, ...rest }) {
    const inline = !className && !String(children).includes('\n')
    if (inline) {
      return (
        <code className={className} {...rest}>
          {children}
        </code>
      )
    }
    if (isMermaidLang(className)) return <MermaidBlock className={className}>{children}</MermaidBlock>
    return <CodeBlock className={className}>{children}</CodeBlock>
  },
}

export const ChatMarkdown = memo(function ChatMarkdown({ text }: { text: string }) {
  return (
    <div className="markdown-body">
      <ReactMarkdown components={markdownComponents}>{text}</ReactMarkdown>
    </div>
  )
})

export { copyText }
