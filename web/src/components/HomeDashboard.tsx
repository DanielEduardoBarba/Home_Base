'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { BrandTitle } from './BrandTitle'
import { ConsoleIcon, ConsoleMark, type ConsoleIconName } from './ConsoleIcon'
import { WorkspaceDrawing } from './WorkspaceDrawing'
import { useServerIdentity } from '../lib/serverIdentity'
import { readHomeLayout, readShowAccess, writeHomeLayout } from '../lib/uiPrefs'
import type { AppArea } from '../lib/types'
import { api } from '../lib/api'

type Destination = Exclude<AppArea, 'home'>
type Props = {
  version?: string
  statusTools: ReactNode
  onOpen: (area: Destination) => void
}

type Card = {
  tone: ConsoleIconName
  label: string
  desc: string
  badge?: string
}

const CARDS: Record<Destination, Card> = {
  factory: {
    tone: 'factory',
    label: 'Factory',
    desc: 'Manage product floors, teams and verified progress.',
  },
  homework: { tone: 'work', label: 'Work', desc: 'Open apps, shell, files, Git and project chat.' },
  agent: { tone: 'agent', label: 'Agents', desc: 'Talk or type in a project folder.' },
  bots: { tone: 'bots', label: 'Bots', desc: 'Chat with bots and teams.' },
  vision: { tone: 'vision', label: 'Vision', desc: 'View the desktop. Arm to control.' },
  'cloud-agents': { tone: 'cloud', label: 'Cloud Agents', desc: 'Run agents on approved repos.' },
  access: {
    tone: 'access',
    label: 'Access',
    desc: 'Controls, sensors and scripts.',
    badge: 'Advanced',
  },
  usage: { tone: 'usage', label: 'Usage', desc: 'Plans, limits and spending' },
  settings: { tone: 'settings', label: 'Settings', desc: 'Device, network and security' },
  contingency: {
    tone: 'contingency',
    label: 'Contingency',
    desc: 'Host script and reboot · humans only',
    badge: 'Hazard',
  },
}

export function HomeDashboard({ version, statusTools, onOpen }: Props) {
  const { displayName } = useServerIdentity()
  const [layout, setLayout] = useState(readHomeLayout)
  const [showAccess] = useState(readShowAccess)
  const [showCloudAgents, setShowCloudAgents] = useState(false)
  useEffect(() => {
    let cancel = false
    api
      .cloudAgentSettings()
      .then((s) => {
        if (!cancel) setShowCloudAgents((s.aiProvider || 'cursor') === 'cursor')
      })
      .catch(() => {
        if (!cancel) setShowCloudAgents(false)
      })
    return () => {
      cancel = true
    }
  }, [])
  const tools: Destination[] = ['bots', 'agent', 'vision']
  if (showCloudAgents) tools.push('cloud-agents')
  if (showAccess) tools.push('access')

  function card(area: Destination) {
    const { tone, label, desc, badge } = CARDS[area]
    const featured = tone === 'factory' || tone === 'work'
    return (
      <button
        key={area}
        type="button"
        data-testid={area === 'factory' ? 'factory-nav' : undefined}
        className={`hb-home-card hb-home-card--${tone}${badge ? ' hb-home-card--advanced' : ''}`}
        onClick={() => onOpen(area)}
        aria-labelledby={`hb-area-${area}`}
        aria-describedby={`hb-area-${area}-description`}
      >
        {layout === 'tiles' && featured && <WorkspaceDrawing kind={tone} />}
        <span className="hb-home-card-icon">
          <ConsoleIcon name={tone} />
        </span>
        <span className="hb-home-card-text">
          <span className="hb-home-card-label" id={`hb-area-${area}`}>
            {label}
            {badge && <span className="hb-home-card-badge">{badge}</span>}
          </span>
          <span className="hb-home-card-desc" id={`hb-area-${area}-description`}>
            {desc}
          </span>
        </span>
        <span className="hb-home-card-chev">
          <ConsoleIcon name={layout === 'list' ? 'next' : 'open'} />
        </span>
      </button>
    )
  }

  return (
    <div className="hb-home h-full overflow-y-auto" data-layout={layout}>
      <header className="hb-topbar hb-home-bar">
        <div className="hb-home-brand">
          <ConsoleMark />
          <span className="hb-home-kicker">Control plane</span>
          {version && <span className="hb-home-version">v{version}</span>}
        </div>
        {statusTools}
      </header>
      <div className="hb-home-inner hb-enter">
        <div className="hb-home-intro">
          <h1 className="hb-home-title">
            <BrandTitle name={displayName} />
          </h1>
          <div className="hb-seg hb-home-switch" role="group" aria-label="Dashboard layout">
            {(['tiles', 'list'] as const).map((view) => (
              <button
                type="button"
                key={view}
                className="hb-seg-btn"
                title={view === 'tiles' ? 'Tile view' : 'Compact list'}
                aria-label={view === 'tiles' ? 'Tile view' : 'Compact list'}
                aria-pressed={layout === view}
                data-active={layout === view}
                onClick={() => {
                  setLayout(view)
                  writeHomeLayout(view)
                }}
              >
                <ConsoleIcon name={view} />
              </button>
            ))}
          </div>
        </div>
        <nav className="hb-home-actions" aria-label="Areas">
          <div className="hb-home-group hb-home-featured">
            {card('homework')}
            {card('factory')}
          </div>
          <h2 className="hb-label hb-section-label">Agents &amp; tools</h2>
          <div className="hb-home-group hb-home-tools">{tools.map(card)}</div>
          <h2 className="hb-label hb-section-label">System</h2>
          <div className="hb-home-group hb-home-system">
            {card('usage')}
            {card('settings')}
            {card('contingency')}
          </div>
        </nav>
      </div>
    </div>
  )
}
