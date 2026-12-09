/** Shared layout contract for the Cloud Agents scene (phone stack, desktop split). */

export const CLOUD_AGENTS_SPLIT_PX = 1280
export const CLOUD_AGENTS_LIST_PX = 380

export function cloudAgentsLayout(width: number): 'stack' | 'split' {
  return width >= CLOUD_AGENTS_SPLIT_PX ? 'split' : 'stack'
}

export function cloudAgentStatusLabel(status: string): string {
  const s = String(status || '').toUpperCase()
  if (s === 'ARCHIVED') return 'Archived'
  if (s === 'ACTIVE') return 'Active'
  if (s === 'IDLE') return 'Idle'
  return status || 'Unknown'
}

export const CLOUD_AGENTS_CSS = `
.hb-ca{display:flex;flex-direction:column;min-height:100%;height:100%;position:relative;padding-bottom:env(safe-area-inset-bottom)}
.hb-ca-list{display:flex;flex-direction:column;min-height:0;overflow:auto}
.hb-ca-detail{display:none;flex-direction:column;min-height:0;overflow:auto}
.hb-ca[data-pane="detail"] .hb-ca-list{display:none}
.hb-ca[data-pane="detail"] .hb-ca-detail{display:flex;flex:1}
.hb-ca-log{display:block;white-space:pre-wrap}
.hb-ca-arch{display:inline-block;margin-left:.4rem;padding:0 .35rem;border-radius:999px;font-size:.7rem;letter-spacing:.02em}
.hb-ca-launch{position:fixed;right:max(16px, env(safe-area-inset-right));bottom:calc(16px + env(safe-area-inset-bottom));z-index:5}
@media (min-width: ${CLOUD_AGENTS_SPLIT_PX}px){
  .hb-ca{flex-direction:row}
  .hb-ca-list,.hb-ca[data-pane="detail"] .hb-ca-list{display:flex !important;width:${CLOUD_AGENTS_LIST_PX}px;flex:none}
  .hb-ca-detail,.hb-ca[data-pane="detail"] .hb-ca-detail{display:flex !important;flex:1;min-width:0}
  .hb-ca-back{display:none}
}
`

export type CloudAgentFixture = {
  id: string
  name: string
  status: string
  repoUrl: string
  startingRef: string
  branch: string
  model: string
  prompt: string
  result: string
  runtime: string
  prUrl: string
  createdAt: string
  homebase: boolean
}

export const CLOUD_AGENTS_FIXTURE: CloudAgentFixture[] = [
  {
    id: 'ag_local',
    name: 'Docs pass',
    status: 'ACTIVE',
    repoUrl: 'https://github.com/example/repo',
    startingRef: 'development',
    branch: 'cursor/docs-pass',
    model: 'default',
    prompt: 'Update the docs.',
    result: 'Opened a branch.',
    runtime: '2m',
    prUrl: 'https://github.com/example/repo/pull/1',
    createdAt: '2026-12-07T12:00:00Z',
    homebase: true,
  },
  {
    id: 'ag_archived',
    name: 'Old run',
    status: 'ARCHIVED',
    repoUrl: 'https://github.com/example/repo',
    startingRef: 'main',
    branch: 'cursor/old-run',
    model: 'default',
    prompt: '',
    result: '',
    runtime: '40s',
    prUrl: '',
    createdAt: '2026-12-01T12:00:00Z',
    homebase: false,
  },
]

/** Static document that uses the same CSS as CloudAgentsTab. Playwright measures it. */
export function cloudAgentsFixtureHtml(agents: CloudAgentFixture[] = CLOUD_AGENTS_FIXTURE): string {
  const rows = agents
    .map((a) => {
      const label = cloudAgentStatusLabel(a.status)
      const arch = a.status.toUpperCase() === 'ARCHIVED' ? `<span class="hb-ca-arch" data-testid="ca-archived">${label}</span>` : ''
      return `<button type="button" class="hb-ca-row" data-ca-open data-id="${a.id}" data-testid="ca-row-${a.id}">
        <strong>${a.name}</strong>
        <span data-testid="ca-status-${a.id}">${label}</span>${arch}
        <span>${a.repoUrl}</span>
        <span>${a.runtime}</span>
      </button>`
    })
    .join('')
  const first = agents[0]
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;height:100%}
    ${CLOUD_AGENTS_CSS}
  </style></head><body>
  <div class="hb-ca" data-pane="list" data-testid="cloud-agents">
    <div class="hb-ca-list" data-testid="ca-list">${rows}</div>
    <section class="hb-ca-detail" data-testid="ca-detail">
      <button type="button" class="hb-ca-back" data-testid="ca-back">Back</button>
      <p data-testid="ca-repo">${first?.repoUrl || ''}</p>
      <p data-testid="ca-start">${first?.startingRef || ''}</p>
      <p data-testid="ca-branch">${first?.branch || ''}</p>
      <p data-testid="ca-model">${first?.model || ''}</p>
      <p data-testid="ca-runtime">${first?.runtime || ''}</p>
      <a data-testid="ca-pr" href="${first?.prUrl || '#'}">${first?.prUrl || ''}</a>
      <p data-testid="ca-prompt">${first?.prompt || ''}</p>
      <pre class="hb-ca-log" data-testid="ca-log">${first?.result || ''}</pre>
    </section>
    <button type="button" class="hb-ca-launch" data-testid="ca-launch" aria-label="Launch">+</button>
  </div>
  <script>
    var root = document.querySelector('.hb-ca')
    document.querySelectorAll('[data-ca-open]').forEach(function (el) {
      el.addEventListener('click', function () { root.dataset.pane = 'detail' })
    })
    document.querySelector('[data-testid="ca-back"]').addEventListener('click', function () {
      root.dataset.pane = 'list'
    })
  </script>
  </body></html>`
}
