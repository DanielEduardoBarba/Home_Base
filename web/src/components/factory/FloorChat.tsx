'use client'

import { useEffect, useRef, useState, type ComponentType } from 'react'
import { api } from '../../lib/api'
import type { FactoryTeamBot, FactoryWork } from '../../lib/factoryApi'
import {
  FLOOR_JOB_TAB,
  floorJobChat,
  floorJobEmptyText,
  floorJobLookup,
  floorJobMarkedRunning,
  floorJobQuietNotice,
  floorJobQuietText,
  lastChatActivityAt,
} from '../../lib/factoryChat'
import { stagePlain } from '../../lib/factorySimple'
import type { Project } from '../../lib/types'

type ChatPanelProps = {
  projects: Project[]
  selectedId: string
  onSelect: (id: string) => void
  variant?: 'page' | 'dock' | 'agent'
  agentChatId?: string
  onAgentBack?: () => void
}

export function FloorChat({
  floorId,
  team,
  paused,
  work,
  workspaceProjectId,
  stage,
  onOpenBots,
}: {
  floorId: string
  team: FactoryTeamBot[]
  paused: boolean
  work?: FactoryWork
  workspaceProjectId?: string
  stage: string
  onOpenBots?: () => void
}) {
  const [tab] = useState(FLOOR_JOB_TAB)
  const hadJob = useRef(Boolean(String(work?.jobId || '').trim()))
  const [jobChatId, setJobChatId] = useState(work?.chatId || '')
  const [jobStatus, setJobStatus] = useState('')
  const [jobError, setJobError] = useState('')
  const [lastActivityAt, setLastActivityAt] = useState<number | null>(null)
  const [activityLoaded, setActivityLoaded] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const [projects, setProjects] = useState<Project[]>([])
  const [ChatPanel, setChatPanel] = useState<ComponentType<ChatPanelProps> | null>(null)

  const lookup = floorJobLookup(work, workspaceProjectId)
  const named = floorJobChat(
    work && jobChatId ? { ...work, chatId: jobChatId } : work,
    workspaceProjectId,
  )

  useEffect(() => {
    hadJob.current = Boolean(String(work?.jobId || '').trim())
  }, [work])

  useEffect(() => {
    setJobChatId(work?.chatId || '')
  }, [work?.chatId, work?.jobId])

  useEffect(() => {
    if (!lookup) {
      setJobStatus('')
      setJobError('')
      setLastActivityAt(null)
      setActivityLoaded(false)
      return
    }
    let cancelled = false
    const loadActivity = async (chatId: string) => {
      try {
        const ws = await api.cursorWorkspace(lookup.projectId)
        if (cancelled) return
        const tab = (ws.workspace.tabs || []).find((t) => t.id === chatId)
        setLastActivityAt(tab ? lastChatActivityAt(tab.messages, tab.updatedAt) : null)
      } catch {
        if (cancelled) return
        setLastActivityAt(null)
      }
      if (cancelled) return
      setActivityLoaded(true)
      setNow(Date.now())
    }
    const pull = () => {
      if (document.visibilityState === 'hidden') return
      void api
        .cursorJob(lookup.projectId, lookup.jobId)
        .then(async (res) => {
          if (cancelled) return
          const status = res.job.status || ''
          const chatId = res.job.chatId || work?.chatId || ''
          setJobChatId(res.job.chatId || '')
          setJobStatus(status)
          setJobError(res.job.error || '')
          if (!floorJobMarkedRunning(status, work?.state) || !chatId) {
            setLastActivityAt(null)
            setActivityLoaded(false)
            setNow(Date.now())
            return
          }
          await loadActivity(chatId)
        })
        .catch(async (err: unknown) => {
          if (cancelled) return
          setJobError(err instanceof Error ? err.message : 'Could not load the step job')
          const chatId = work?.chatId || jobChatId
          if (!floorJobMarkedRunning('', work?.state) || !chatId) return
          await loadActivity(chatId)
        })
    }
    pull()
    const ms = work?.state === 'running' ? 4000 : 12000
    const t = window.setInterval(pull, ms)
    return () => {
      cancelled = true
      window.clearInterval(t)
    }
  }, [lookup?.jobId, lookup?.projectId, work?.state, work?.chatId, jobChatId])

  useEffect(() => {
    if (tab !== FLOOR_JOB_TAB || !named) return
    let cancelled = false
    void api
      .projects()
      .then((res) => {
        if (!cancelled) setProjects(res.projects || [])
      })
      .catch(() => {
        if (!cancelled) setProjects([])
      })
    return () => {
      cancelled = true
    }
  }, [tab, named?.projectId])


  useEffect(() => {
    const needJob = Boolean(named?.chatId)
    if (!needJob) return
    let cancelled = false
    if (!ChatPanel) {
      void import('../ChatPanel').then((m) => {
        if (!cancelled) setChatPanel(() => m.ChatPanel as ComponentType<ChatPanelProps>)
      })
    }
    return () => {
      cancelled = true
    }
  }, [named?.chatId, ChatPanel])

  const project = named ? projects.find((p) => p.id === named.projectId) : undefined
  const quiet = floorJobQuietNotice({
    running: floorJobMarkedRunning(jobStatus, work?.state),
    activityLoaded,
    lastActivityAt,
    now,
  })

  return (
    <section
      className="hb-floor-chat hb-surface"
      id="floor-chat"
      tabIndex={-1}
      data-testid="floor-chat"
      data-floor={floorId}
      aria-label="Chat and activity"
    >
      <h2 className="hb-label">Chat &amp; activity</h2>
      <p className="text-sm text-mute">
        The current step&apos;s Cursor job. Chat with this Floor&apos;s bots in the Floor bots view.
      </p>
      <div className="flex flex-wrap gap-2 mb-2">
        <button
          type="button"
          className="hb-btn hb-btn-sm"
          data-testid="floor-chat-open-bots"
          onClick={() => onOpenBots?.()}
        >
          Open Floor bots{team.length ? ` (${team.length})` : ''}
        </button>
      </div>
      <div className="hb-floor-chat-tabs" role="tablist" aria-label="Floor chat">
        <button
          type="button"
          role="tab"
          aria-selected={true}
          className="hb-floor-chat-tab"
          data-testid="floor-chat-job"
          onClick={() => undefined}
        >
          <span className="min-w-0">
            <strong className="block truncate">Current step</strong>
            <span className="block text-xs text-mute">{stagePlain(stage)}</span>
          </span>
        </button>
      </div>
      {paused && (
        <p className="text-sm text-mute" data-testid="floor-chat-paused">
          This Floor is paused. You can still read the chat. Messages to Floor bots wait until you
          resume.
        </p>
      )}
      {(
        <div data-testid="floor-chat-job-panel">
          {lookup && (
            <p className="text-xs text-mute hb-floor-chat-job-meta" data-testid="floor-chat-job-status">
              Job {lookup.jobId}
              {jobStatus ? ` · ${jobStatus}` : work?.state ? ` · ${work.state}` : ''}
              {jobError ? ` · ${jobError}` : ''}
            </p>
          )}
          {quiet && (
            <p className="hb-floor-warning" role="status" data-testid="floor-chat-job-quiet">
              {floorJobQuietText(quiet, now)}
            </p>
          )}
          {!named ? (
            <p className="text-sm text-mute" data-testid="floor-chat-job-empty">
              {lookup ? 'Opening the step chat…' : floorJobEmptyText(work)}
            </p>
          ) : !ChatPanel ? (
            <p className="text-sm text-mute">Opening chat…</p>
          ) : !project ? (
            <p className="text-sm text-mute" data-testid="floor-chat-job-missing">
              {projects.length
                ? "The Floor's project is not registered."
                : 'Opening the step chat…'}
            </p>
          ) : (
            <div className="hb-floor-chat-panel hb-floor-chat-job" data-testid="floor-chat-job-live">
              <ChatPanel
                key={`${named.projectId}:${named.chatId}`}
                projects={[project]}
                selectedId={named.projectId}
                onSelect={() => undefined}
                variant="agent"
                agentChatId={named.chatId}
                onAgentBack={() => undefined}
              />
            </div>
          )}
        </div>
      )}
    </section>
  )
}
