'use client'

import { HomeIconButton } from './HomeGlyph'
import { UsageBillingPanel } from './UsageBillingPanel'

/** Cursor Spending follows the account signed in on this laptop. */
export function HomeUsageTab({ onHome }: { onHome: () => void }) {
  return (
    <div className="h-full overflow-y-auto">
      <div className="hb-console-page hb-usage-page hb-enter">
        <header className="hb-area-head">
          <HomeIconButton onClick={onHome} />
          <div>
            <h1>Usage</h1>
            <p className="text-mute text-sm mt-1">Cursor Spending for the account signed in on this laptop.</p>
          </div>
        </header>
        <UsageBillingPanel />
      </div>
    </div>
  )
}
