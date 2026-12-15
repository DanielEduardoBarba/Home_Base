import { css } from '@codemirror/lang-css'
import { html } from '@codemirror/lang-html'
import { javascript } from '@codemirror/lang-javascript'
import { json } from '@codemirror/lang-json'
import { markdown } from '@codemirror/lang-markdown'
import { python } from '@codemirror/lang-python'
import {
  getChunks,
  goToNextChunk,
  goToPreviousChunk,
  unifiedMergeView,
} from '@codemirror/merge'
import { EditorView } from '@codemirror/view'
import { oneDark } from '@codemirror/theme-one-dark'
import CodeMirror from '@uiw/react-codemirror'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../lib/api'
import { useSceneRefresh } from '../lib/sceneRefresh'
import type { FsEntry, Project } from '../lib/types'
import { readWorkPlace, writeWorkPlace } from '../lib/uiPrefs'
import { registerLeaveBlocker } from '../lib/navGuard'
import { formatFsAccessError } from '../lib/fsAccessError'
import { AccessibleDialog } from './AccessibleDialog'
import { ConsoleIcon } from './ConsoleIcon'

function FolderGlyph() {
  return (
    <svg viewBox="0 0 24 24" className="hb-glyph" aria-hidden>
      <path d="M3.5 7.5h5l2 2h10v8.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 2.5 18V9a1.5 1.5 0 0 1 1-1.5z" />
    </svg>
  )
}

function langExt(language: string) {
  switch (language) {
    case 'python':
      return [python()]
    case 'javascript':
      return [javascript({ jsx: true })]
    case 'jsx':
      return [javascript({ jsx: true })]
    case 'typescript':
      return [javascript({ typescript: true })]
    case 'tsx':
      return [javascript({ jsx: true, typescript: true })]
    case 'json':
      return [json()]
    case 'markdown':
      return [markdown()]
    case 'html':
      return [html()]
    case 'css':
      return [css()]
    default:
      return []
  }
}

function guessLanguageFromPath(path: string): string {
  const name = (path || '').split('/').pop()?.toLowerCase() || ''
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')) : ''
  const map: Record<string, string> = {
    '.py': 'python',
    '.js': 'javascript',
    '.jsx': 'jsx',
    '.mjs': 'javascript',
    '.cjs': 'javascript',
    '.ts': 'typescript',
    '.tsx': 'tsx',
    '.json': 'json',
    '.md': 'markdown',
    '.markdown': 'markdown',
    '.html': 'html',
    '.htm': 'html',
    '.css': 'css',
    '.scss': 'css',
    '.less': 'css',
  }
  return map[ext] || 'plaintext'
}

/** True when `path` is `root` or a descendant. */
function underRoot(path: string, root: string): boolean {
  const p = toAbs(path)
  const r = toAbs(root)
  if (r === '/') return p.startsWith('/')
  return p === r || p.startsWith(`${r}/`)
}

/** Normalize to a host-absolute POSIX path (`/` …). */
function toAbs(path: string): string {
  const raw = (path || '').trim()
  if (!raw || raw === '.' || raw === '/') return '/'
  const parts = raw.split('/').filter(Boolean)
  return '/' + parts.join('/')
}

/** Parent directory; `/` is its own parent. */
function parentDir(path: string): string {
  const abs = toAbs(path)
  if (abs === '/') return '/'
  const parts = abs.split('/').filter(Boolean)
  parts.pop()
  return parts.length ? '/' + parts.join('/') : '/'
}

/** Leaf name for a path (`/` → `/`). */
function leafName(path: string): string {
  const abs = toAbs(path)
  if (abs === '/') return '/'
  return abs.split('/').filter(Boolean).pop() || abs
}

/** Full explorer trail from Linux `/` through folders (and optional file leaf). */
function explorerTrail(
  dirPath: string,
  filePath: string | null,
): { label: string; path: string; kind: 'root' | 'dir' | 'file' }[] {
  const folderPath = toAbs(filePath ? parentDir(filePath) : dirPath)
  const parts = folderPath === '/' ? [] : folderPath.split('/').filter(Boolean)
  const out: { label: string; path: string; kind: 'root' | 'dir' | 'file' }[] = [
    { label: '/', path: '/', kind: 'root' },
  ]
  let acc = ''
  for (const p of parts) {
    acc += '/' + p
    out.push({ label: p, path: acc, kind: 'dir' })
  }
  if (filePath) {
    const absFile = toAbs(filePath)
    const name = absFile.split('/').filter(Boolean).pop() || absFile
    out.push({ label: name, path: absFile, kind: 'file' })
  }
  return out
}

function filterEntries(entries: FsEntry[], q: string): FsEntry[] {
  if (!q) return entries
  const needle = q.toLowerCase()
  return entries.filter((e) => e.name.toLowerCase().includes(needle))
}

type ConfirmKind =
  | { type: 'save' }
  | { type: 'revert' }
  | { type: 'navigate'; path: string }
  | { type: 'leave' }
  | null

export function FilesTab({
  projects,
  selectedId,
  onSelect,
  embedded = false,
  focusPath = null,
  onFocusPathConsumed,
  minimal = false,
  diffBefore = null,
  diffAfter = null,
  diffAction = null,
}: {
  projects: Project[]
  selectedId: string
  onSelect: (id: string) => void
  /** When true (Work tab), hide mobile project picker. */
  embedded?: boolean
  /** Open this path (file or folder) once, then call onFocusPathConsumed. */
  focusPath?: string | null
  onFocusPathConsumed?: () => void
  /** Home Agent present: editor only (no browser chrome). */
  minimal?: boolean
  /** Pre/post AI edit snapshots for +/- view. */
  diffBefore?: string | null
  diffAfter?: string | null
  diffAction?: string | null
}) {
  const project = projects.find((p) => p.id === selectedId) || projects[0]
  const projectRoot = project ? toAbs(project.path) : '/'
  const [dir, setDir] = useState('/')
  const [entries, setEntries] = useState<FsEntry[]>([])
  const [filePath, setFilePath] = useState<string | null>(null)
  const [content, setContent] = useState('')
  const [savedContent, setSavedContent] = useState('')
  /** Last programmatically loaded buffer — Save/Revert stay hidden until the user changes this. */
  const baselineRef = useRef('')
  const [language, setLanguage] = useState('plaintext')
  const [dirty, setDirty] = useState(false)
  const dirtyRef = useRef(false)
  dirtyRef.current = dirty
  const leaveResolvers = useRef<Array<(ok: boolean) => void>>([])

  /** True only after the user edits the editor (not when AI diffs are presented). */
  const [userEdited, setUserEdited] = useState(false)
  const [status, setStatus] = useState('')

  function adoptBuffer(next: string, disk: string) {
    baselineRef.current = next
    setContent(next)
    setSavedContent(disk)
    setDirty(next !== disk)
    setUserEdited(false)
  }

  function clearBuffer() {
    baselineRef.current = ''
    setContent('')
    setSavedContent('')
    setDirty(false)
    setUserEdited(false)
  }
  const [navOpen, setNavOpen] = useState(!minimal)
  const [error, setError] = useState('')
  const [filter, setFilter] = useState('')
  const [showAll, setShowAll] = useState(false)
  const [confirm, setConfirm] = useState<ConfirmKind>(null)
  const [busy, setBusy] = useState(false)
  const hasDiff = diffBefore != null || diffAfter != null
  const [viewMode, setViewMode] = useState<'diff' | 'file'>(hasDiff ? 'diff' : 'file')
  const diffViewRef = useRef<EditorView | null>(null)
  const [chunkNav, setChunkNav] = useState({ cur: 0, total: 0 })
  const syncChunkNavRef = useRef<(view: EditorView) => void>(() => {})

  useEffect(() => {
    setViewMode(hasDiff ? 'diff' : 'file')
  }, [hasDiff, focusPath, diffBefore, diffAfter])

  const syncChunkNav = useCallback((view: EditorView) => {
    const info = getChunks(view.state)
    const chunks = info?.chunks ?? []
    if (!chunks.length) {
      setChunkNav({ cur: 0, total: 0 })
      return
    }
    const head = view.state.selection.main.head
    let cur = 0
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i]!
      const to = Math.max(c.toB, c.fromB)
      if (head >= c.fromB && head <= to) {
        cur = i
        break
      }
      if (c.fromB > head) {
        cur = Math.max(0, i - 1)
        break
      }
      cur = i
    }
    setChunkNav({ cur: cur + 1, total: chunks.length })
  }, [])

  syncChunkNavRef.current = syncChunkNav

  const editorLanguage = useMemo(() => {
    if (language && language !== 'plaintext') return language
    return guessLanguageFromPath(filePath || focusPath || '')
  }, [language, filePath, focusPath])

  const mergeExtensions = useMemo(() => {
    if (!hasDiff) return []
    return [
      ...langExt(editorLanguage),
      EditorView.lineWrapping,
      unifiedMergeView({
        original: diffBefore ?? '',
        mergeControls: false,
        gutter: true,
        // Line highlight only — no green/red character underlines
        highlightChanges: false,
        syntaxHighlightDeletions: true,
        collapseUnchanged: { margin: 3, minSize: 6 },
      }),
      EditorView.updateListener.of((u) => {
        if (u.docChanged || u.selectionSet || u.viewportChanged) {
          syncChunkNavRef.current(u.view)
        }
      }),
    ]
  }, [hasDiff, editorLanguage, diffBefore])

  const jumpChunk = useCallback(
    (dir: -1 | 1) => {
      const view = diffViewRef.current
      if (!view) return
      if (dir < 0) goToPreviousChunk(view)
      else goToNextChunk(view)
      syncChunkNav(view)
    },
    [syncChunkNav],
  )

  const chunkNavControls =
    viewMode === 'diff' && chunkNav.total > 0 ? (
      <div className="hb-diff-nav" role="navigation" aria-label="Change hunks">
        <button
          type="button"
          className="hb-diff-nav-btn"
          onClick={() => jumpChunk(-1)}
          aria-label="Previous change"
          title="Previous change"
        >
          ↑
        </button>
        <span className="hb-diff-nav-count" aria-live="polite">
          {chunkNav.cur} / {chunkNav.total}
        </span>
        <button
          type="button"
          className="hb-diff-nav-btn"
          onClick={() => jumpChunk(1)}
          aria-label="Next change"
          title="Next change"
        >
          ↓
        </button>
      </div>
    ) : null

  const loadDir = useCallback(
    async (path: string, opts?: { keepFile?: boolean }) => {
      if (!project) return
      const abs = toAbs(path)
      try {
        const data = await api.fsList(project.id, abs, { all: showAll })
        setError('')
        setDir(abs)
        setEntries(data.entries)
        setFilter('')
        if (!opts?.keepFile) {
          setFilePath(null)
          clearBuffer()
          setStatus(abs)
        }
        setNavOpen(true)
      } catch (e) {
        setError(formatFsAccessError(e, abs))
      }
    },
    [project?.id, showAll],
  )

  const refreshScene = useCallback(async () => {
    if (!project) return
    await loadDir(dir || projectRoot, { keepFile: true })
    if (filePath && !dirty && !userEdited) {
      try {
        const data = await api.fsRead(project.id, filePath)
        adoptBuffer(data.content, data.content)
      } catch {
        /* keep editor buffer if read fails */
      }
    }
  }, [project, dir, filePath, dirty, userEdited, loadDir, projectRoot])

  useSceneRefresh(refreshScene)

  const placeReady = useRef<string | null>(null)

  useEffect(() => {
    if (!project) return
    // Chat asked us to open a specific path — don't overwrite it with the saved place.
    if (focusPath) {
      placeReady.current = project.id
      return
    }
    const root = projectRoot
    const place = minimal ? null : readWorkPlace(project.id)
    const savedDir = place?.dir && underRoot(place.dir, root) ? toAbs(place.dir) : root
    const savedFile = place?.file && underRoot(place.file, root) ? toAbs(place.file) : null
    setFilePath(null)
    clearBuffer()
    setDir(savedDir)
    setEntries([])
    setNavOpen(!minimal)
    setConfirm(null)
    setStatus(savedDir)
    placeReady.current = project.id
    if (savedFile && !minimal) {
      void (async () => {
        try {
          const data = await api.fsRead(project.id, savedFile)
          const opened = toAbs(data.path)
          setFilePath(opened)
          adoptBuffer(data.content, data.content)
          setLanguage(data.language)
          setStatus(`${opened} · ${data.size}b`)
          const parent = parentDir(opened)
          setDir(parent)
          const listed = await api.fsList(project.id, parent, { all: showAll })
          setEntries(listed.entries)
          if (window.innerWidth < 768) setNavOpen(false)
        } catch {
          void loadDir(savedDir)
        }
      })()
    } else {
      void loadDir(savedDir)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project?.id, showAll])

  useEffect(() => {
    if (minimal || !project?.id || !dir) return
    if (placeReady.current !== project.id) return
    // Initial state is `/` before the saved folder is applied — don't clobber it.
    if (toAbs(dir) === '/' && toAbs(projectRoot) !== '/') return
    if (focusPath && !filePath) return
    writeWorkPlace(project.id, { dir: toAbs(dir), file: filePath ? toAbs(filePath) : '' })
  }, [dir, filePath, project?.id, projectRoot, minimal, focusPath])

  // Chat / Work can ask us to open a path
  useEffect(() => {
    if (!focusPath || !project) return
    const raw = focusPath.trim()
    const abs = raw.startsWith('/') ? toAbs(raw) : toAbs(`${project.path}/${raw}`)
    let cancelled = false
    ;(async () => {
      try {
        // Prefer file open; if that fails, open as directory
        const data = await api.fsRead(project.id, abs)
        if (cancelled) return
        const opened = toAbs(data.path)
        setFilePath(opened)
        // Prefer post-edit snapshot when presenting an AI change.
        const body = diffAfter != null ? diffAfter : data.content
        adoptBuffer(body, data.content)
        setLanguage(data.language)
        setStatus(
          hasDiff
            ? `${opened} · AI ${diffAction || 'edit'}`
            : `${opened} · ${data.size}b`,
        )
        const parent = parentDir(opened)
        setDir(parent)
        if (!minimal) {
          const listed = await api.fsList(project.id, parent, { all: showAll })
          if (!cancelled) setEntries(listed.entries)
        }
        setNavOpen(minimal ? false : window.innerWidth >= 768)
      } catch {
        if (cancelled) return
        // Still show diff even if live read fails (deleted / path moved).
        if (hasDiff) {
          setFilePath(abs)
          const body = diffAfter ?? diffBefore ?? ''
          adoptBuffer(body, diffBefore ?? '')
          setLanguage(guessLanguageFromPath(abs))
          setStatus(`${abs} · AI ${diffAction || 'edit'}`)
          setNavOpen(false)
        } else if (!minimal) {
          try {
            await loadDir(abs)
          } catch {
            /* ignore */
          }
        }
      } finally {
        if (!cancelled) onFocusPathConsumed?.()
      }
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusPath, project?.id, diffBefore, diffAfter, minimal])

  async function openFile(path: string) {
    if (!project) return
    const abs = toAbs(path)
    setError('')
    try {
      const data = await api.fsRead(project.id, abs)
      const opened = toAbs(data.path)
      setFilePath(opened)
      adoptBuffer(data.content, data.content)
      setLanguage(data.language)
      setStatus(`${opened} · ${data.size}b`)
      const parent = parentDir(opened)
      setDir(parent)
      // Keep listing the folder that contains this file (path-bar perspective)
      if (toAbs(dir) !== parent) {
        const listed = await api.fsList(project.id, parent, { all: showAll })
        setEntries(listed.entries)
      }
      if (window.innerWidth < 768) setNavOpen(false)
    } catch (e) {
      setError(formatFsAccessError(e))
    }
  }

  async function doSave() {
    if (!project || !filePath) return
    setBusy(true)
    setStatus('saving…')
    try {
      await api.fsWrite(project.id, filePath, content)
      adoptBuffer(content, content)
      setStatus(`saved ${filePath}`)
      setConfirm(null)
    } catch (e) {
      setError(formatFsAccessError(e))
      setStatus('save failed')
    } finally {
      setBusy(false)
    }
  }

  function doRevert() {
    adoptBuffer(savedContent, savedContent)
    setStatus(`reverted ${filePath}`)
    setConfirm(null)
  }

  function goToFolder(path: string) {
    const abs = toAbs(path)
    if (!filePath && toAbs(dir) === abs) return
    if (dirty) {
      setConfirm({ type: 'navigate', path: abs })
      return
    }
    void loadDir(abs)
  }

  function jumpToProject(p: Project) {
    onSelect(p.id)
  }

  const trail = useMemo(() => explorerTrail(dir, filePath), [dir, filePath])
  const folderEntries = useMemo(() => filterEntries(entries, filter), [entries, filter])
  const showEditActions = !!filePath && userEdited && dirty
  const hereLabel = leafName(dir)
  const pathNav = useRef<HTMLElement>(null)

  // Keep the current leaf in view without scrolling the editor or stealing focus.
  useEffect(() => {
    const path = pathNav.current
    if (path) path.scrollLeft = path.scrollWidth
  }, [trail, showEditActions])

  const onEditorChange = useCallback(
    (v: string) => {
      setContent(v)
      setDirty(v !== savedContent)
      setUserEdited(v !== baselineRef.current)
    },
    [savedContent],
  )

  const settleLeave = (ok: boolean) => {
    const resolvers = leaveResolvers.current
    leaveResolvers.current = []
    for (const resolve of resolvers) resolve(ok)
  }

  useEffect(() => {
    const unregister = registerLeaveBlocker(() => {
      if (!dirtyRef.current) return true
      return new Promise<boolean>((resolve) => {
        leaveResolvers.current.push(resolve)
        setConfirm({ type: 'leave' })
      })
    })
    return unregister
  }, [])

  useEffect(() => {
    if (!dirty) return
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [dirty])

  if (!project) {
    return <p className="hb-empty h-full">Add a workspace to browse files.</p>
  }

  const shortcuts = (
    <div className="hb-files-shortcuts hb-kb-hide">
      <button
        type="button"
        onClick={() => goToFolder('/')}
        aria-current={toAbs(dir) === '/' && !filePath ? 'location' : undefined}
        className="hb-back-link"
        title="Filesystem root (/)"
      >
        Filesystem root (/)
      </button>
      <label className="hb-section-jump" title={project.path}>
        Shortcuts
        <ConsoleIcon name="down" />
        <select
          aria-label="Project shortcut"
          value={project.id}
          onChange={(e) => {
            const next = projects.find((p) => p.id === e.target.value)
            if (next) jumpToProject(next)
          }}
        >
          {projects.map((p) => (
            <option key={p.id} value={p.id} title={p.path}>{p.name}</option>
          ))}
        </select>
      </label>
    </div>
  )

  const explorerBar = (
    <div className="hb-files-explorer">
      {(filePath || !navOpen) && (
        <button
          type="button"
          className="hb-btn hb-btn-ghost hb-work-compact hb-files-mode"
          onClick={() => setNavOpen((v) => !v)}
        >
          {navOpen ? 'Open editor' : '← Files'}
        </button>
      )}

      <nav ref={pathNav} className="hb-files-path-nav" aria-label="Path">
        <span className="text-sky shrink-0 px-1" title="Filesystem" aria-hidden>
          <FolderGlyph />
        </span>

        {trail.map((c, i) => {
          const isLast = i === trail.length - 1
          const isFile = c.kind === 'file'
          const isProjectRoot = c.kind === 'dir' && toAbs(c.path) === projectRoot
          return (
            <span key={`${c.kind}:${c.path}`} className="hb-files-segment">
              {i > 0 && <ConsoleIcon name="next" />}
              {isFile ? (
                <span
                  className={`rounded-md px-2 py-1.5 font-semibold truncate max-w-[10rem] sm:max-w-[16rem] ${
                    dirty ? 'text-amber' : 'text-text'
                  }`}
                  aria-current="location"
                  title={c.path}
                >
                  {c.label}
                  {dirty ? ' •' : ''}
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => goToFolder(c.path)}
                  title={c.path}
                  aria-current={isLast && !filePath ? 'location' : undefined}
                  className={`rounded-md px-2 py-1.5 ${isProjectRoot ? 'text-accent' : 'text-mute'}`}
                >
                  {c.kind === 'root' ? (
                    <span className="font-semibold text-sky">/</span>
                  ) : isProjectRoot ? (
                    <span title={c.path}>
                      {c.label}
                      <span className="ml-1 hidden lg:inline text-[11px] text-mute">
                        ({project.name})
                      </span>
                    </span>
                  ) : (
                    c.label
                  )}
                </button>
              )}
            </span>
          )
        })}
      </nav>

      {showEditActions && (
        <div className="hb-files-edit-actions">
          <button
            type="button"
            disabled={busy}
            onClick={() => setConfirm({ type: 'revert' })}
            className="hb-btn hb-btn-ghost hb-work-compact"
            title="Revert unsaved changes"
          >
            Revert
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => setConfirm({ type: 'save' })}
            className="hb-btn hb-btn-primary hb-work-compact"
            title="Save file"
          >
            Save
          </button>
        </div>
      )}
    </div>
  )

  const folderList = (
    <ul className="hb-files-list flex-1 overflow-y-auto min-h-0">
      {folderEntries.length === 0 && (
        <li className="hb-empty">{filter && entries.length ? 'No matching files' : 'Empty folder'}</li>
      )}
      {folderEntries.map((e) => (
        <li key={e.path}>
          <button
            type="button"
            data-kind={e.type}
            aria-current={filePath === e.path ? 'true' : undefined}
            onClick={() => (e.type === 'dir' ? goToFolder(e.path) : void openFile(e.path))}
            title={e.path}
          >
            {e.type === 'dir' ? <FolderGlyph /> : <ConsoleIcon name="spec" />}
            <span className={`truncate font-medium ${e.ignored ? 'text-mute italic' : ''}`}>
              {e.name}
            </span>
            {e.type === 'dir' && <ConsoleIcon name="next" />}
          </button>
        </li>
      ))}
    </ul>
  )

  const confirmDialog = confirm ? (
    <AccessibleDialog
      open
      onClose={() => {
        if (confirm.type === 'leave') settleLeave(false)
        setConfirm(null)
      }}
      confirm
      focusKey={confirm.type}
      title={
        confirm.type === 'save'
          ? 'Are you sure?'
          : confirm.type === 'revert'
            ? 'Revert changes?'
            : confirm.type === 'leave'
              ? 'Leave without saving?'
              : 'Discard unsaved changes?'
      }
      panelClassName="w-full max-w-sm hb-surface p-4 sm:p-5 space-y-4 hb-enter"
    >
        <p className="text-xs text-mute leading-relaxed">
          {confirm.type === 'save'
            ? `This will write your edits to disk${filePath ? `:\n${filePath}` : '.'}`
            : confirm.type === 'revert'
              ? 'Unsaved edits will be lost.'
              : confirm.type === 'leave'
                ? 'You have unsaved edits. Leave without saving?'
                : 'You have unsaved edits. Continue without saving?'}
        </p>
        <div className="flex gap-2 justify-end">
          <button
            type="button"
            className="hb-btn hb-btn-ghost text-sm"
            data-dialog-cancel
            onClick={() => {
              if (confirm.type === 'leave') settleLeave(false)
              setConfirm(null)
            }}
          >
            Cancel
          </button>
          {confirm.type === 'save' ? (
            <button
              type="button"
              className="hb-btn hb-btn-primary text-sm"
              disabled={busy}
              onClick={() => void doSave()}
            >
              Save
            </button>
          ) : confirm.type === 'revert' ? (
            <button type="button" className="hb-btn hb-btn-danger text-sm" onClick={doRevert}>
              Revert
            </button>
          ) : (
            <button
              type="button"
              className="hb-btn hb-btn-danger text-sm"
              onClick={() => {
                if (confirm.type === 'leave') {
                  setConfirm(null)
                  setDirty(false)
                  settleLeave(true)
                  return
                }
                const path = confirm.path
                setConfirm(null)
                setDirty(false)
                void loadDir(path)
              }}
            >
              Discard
            </button>
          )}
        </div>
    </AccessibleDialog>
  ) : null

  const editorPane =
    viewMode === 'diff' && hasDiff ? (
      <div className="hb-diff hb-diff--cm flex-1 min-h-0 overflow-hidden">
        <CodeMirror
          key={`diff:${filePath || focusPath || 'file'}:${(diffBefore || '').length}`}
          value={content}
          height="100%"
          theme={oneDark}
          extensions={mergeExtensions}
          onChange={onEditorChange}
          onCreateEditor={(view) => {
            diffViewRef.current = view
            syncChunkNav(view)
          }}
          basicSetup={{
            lineNumbers: true,
            foldGutter: false,
            highlightActiveLine: true,
            highlightSelectionMatches: false,
            bracketMatching: true,
          }}
          className="h-full min-h-0 text-[13px] overflow-hidden [&_.cm-editor]:h-full [&_.cm-scroller]:h-full [&_.cm-scroller]:overscroll-contain"
        />
      </div>
    ) : filePath ? (
      <CodeMirror
        value={content}
        height="100%"
        theme={oneDark}
        extensions={[...langExt(editorLanguage), EditorView.lineWrapping]}
        onChange={onEditorChange}
        basicSetup={{
          lineNumbers: true,
          foldGutter: true,
          highlightActiveLine: true,
        }}
        className="flex-1 min-h-0 text-[13px] overflow-hidden [&_.cm-editor]:h-full [&_.cm-scroller]:h-full [&_.cm-scroller]:overscroll-contain"
      />
    ) : (
      <div className="flex-1 hb-empty hb-files-empty">
        {!minimal && <span className="hb-work-symbol"><ConsoleIcon name="spec" /></span>}
        <div>
          <p className="hb-empty-title mb-1">Select a file</p>
          <p className="text-xs max-w-xs mx-auto leading-relaxed">
            Choose a file from the current folder, or use the path bar to change folders.
          </p>
        </div>
      </div>
    )

  if (minimal) {
    return (
      <div className="h-full flex flex-col min-h-0 hb-files-minimal">
        <div className="hb-files-minimal-bar shrink-0">
          <span
            className={`truncate font-mono text-[11px] min-w-0 flex-1 ${
              dirty ? 'text-amber' : 'text-mute'
            }`}
          >
            {filePath || focusPath || 'file'}
            {diffAction ? ` · ${diffAction}` : ''}
            {dirty ? ' · edited' : ''}
          </span>
          {hasDiff && (
            <div className="hb-seg shrink-0">
              <button
                type="button"
                className="hb-seg-btn !py-1 !px-2.5 text-[11px]"
                data-active={viewMode === 'diff'}
                onClick={() => setViewMode('diff')}
              >
                Changes
              </button>
              <button
                type="button"
                className="hb-seg-btn !py-1 !px-2.5 text-[11px]"
                data-active={viewMode === 'file'}
                onClick={() => setViewMode('file')}
              >
                File
              </button>
            </div>
          )}
          {chunkNavControls}
          {dirty && (
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirm({ type: 'revert' })}
                className="hb-btn hb-btn-ghost !min-h-8 !px-2 text-[11px] disabled:opacity-35"
              >
                Revert
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirm({ type: 'save' })}
                className="hb-btn hb-btn-primary !min-h-8 !px-2 text-[11px] disabled:opacity-35"
              >
                Save
              </button>
            </div>
          )}
          {error && (
            <p className="text-danger text-[11px] leading-relaxed break-words min-w-0 basis-full" role="alert">
              {error}
            </p>
          )}
        </div>
        {editorPane}
        {confirmDialog}
      </div>
    )
  }

  return (
    <div className={`hb-work-files h-full flex flex-col min-h-0 ${embedded ? '' : 'hb-with-nav'}`}>
      <div className="hb-chrome hb-chrome--kb-keep shrink-0">
        <div className="hb-files-toolbar">
          {!embedded && (
            <select
              value={project.id}
              onChange={(e) => onSelect(e.target.value)}
              className="hb-select hb-files-picker"
              aria-label="Project shortcut"
            >
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          )}

          {explorerBar}

          <div className="min-w-0 w-full space-y-1">
            <p className="hb-kb-hide hb-work-telemetry">
              <span className="text-sky">Home Base files</span>
              {' · '}{status || project.name}
              <span className="hidden md:inline"> — not Cursor’s open editor</span>
            </p>
            {error && (
              <p className="hb-state-error" role="alert">
                {error}
              </p>
            )}
          </div>
        </div>
      </div>

      <div className="flex-1 min-h-0 flex">
        <aside
          className={`hb-files-tree ${
            navOpen ? 'flex' : 'hidden'
          } md:flex w-full md:w-72 lg:w-[19rem] xl:w-80 shrink-0 flex-col min-h-0`}
        >
          {shortcuts}

          <div className="hb-files-filter">
            <button
              type="button"
              className="hb-icon-btn hb-icon-btn-ghost"
              onClick={() => goToFolder(parentDir(dir))}
              disabled={toAbs(dir) === '/'}
              title="Back one folder"
              aria-label="Back one folder"
            >
              <ConsoleIcon name="previous" />
            </button>
            <div className="truncate font-mono text-xs text-sky font-medium" title={dir}>
              {hereLabel}
            </div>
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter…"
              aria-label="Filter files"
              className="hb-input"
            />
            <label
              className="hb-work-check"
              title="Include node_modules, .git, dist, etc."
            >
              <input
                type="checkbox"
                checked={showAll}
                onChange={(e) => setShowAll(e.target.checked)}
              />
              all
            </label>
          </div>

          {folderList}
        </aside>

        <div
          className={`${navOpen ? 'hidden' : 'flex'} md:flex flex-1 min-w-0 flex-col min-h-0`}
        >
          {hasDiff && (
            <div className="hb-files-diff-tools">
              <div className="hb-seg" role="group" aria-label="File view">
                <button
                  type="button"
                  className="hb-seg-btn"
                  data-active={viewMode === 'diff'}
                  aria-pressed={viewMode === 'diff'}
                  onClick={() => setViewMode('diff')}
                >
                  Changes
                </button>
                <button
                  type="button"
                  className="hb-seg-btn"
                  data-active={viewMode === 'file'}
                  aria-pressed={viewMode === 'file'}
                  onClick={() => setViewMode('file')}
                >
                  File
                </button>
              </div>
              <div className="ml-auto">{chunkNavControls}</div>
            </div>
          )}
          {editorPane}
        </div>
      </div>

      {confirmDialog}
    </div>
  )
}
