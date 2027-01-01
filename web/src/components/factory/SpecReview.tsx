'use client'

import { useEffect, useRef, useState } from 'react'
import {
  decideOwnerApproval,
  fetchOwnerApprovalDetail,
  type FactoryOwnerApprovalDetail,
} from '../../lib/factoryApi'
import { ConsoleIcon } from '../ConsoleIcon'
import { HomeIconButton } from '../HomeGlyph'
import { SpecMarkdown } from './SpecMarkdown'

export function SpecReview({
  approvalId,
  onHome,
  onBack,
  onDecided,
}: {
  approvalId: string
  onHome?: () => void
  onBack: () => void
  onDecided?: () => void
}) {
  const [detail, setDetail] = useState<FactoryOwnerApprovalDetail | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const noteRef = useRef<HTMLTextAreaElement | null>(null)
  const [busy, setBusy] = useState(false)
  const specReady = Boolean(detail?.spec) && !error && !loading

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    setDetail(null)
    void fetchOwnerApprovalDetail(approvalId)
      .then((res) => {
        if (cancelled) return
        if (!res.spec) {
          setError('The spec could not be loaded.')
          setDetail(null)
          setLoading(false)
          return
        }
        setDetail(res)
        setLoading(false)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setDetail(null)
        setError(err instanceof Error ? err.message : 'The spec could not be loaded.')
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [approvalId])

  async function decide(decision: 'approve' | 'reject') {
    if (!specReady) return
    setBusy(true)
    setError('')
    try {
      await decideOwnerApproval(
        approvalId,
        decision,
        noteRef.current?.value.trim() || undefined,
        detail?.sha,
      )
      onDecided?.()
      onBack()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the decision')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="hb-spec-review" data-testid="spec-review">
      <header className="hb-area-head">
        {onHome && <HomeIconButton onClick={onHome} />}
        <button type="button" className="hb-back-link mr-auto" onClick={onBack}>
          <ConsoleIcon name="previous" /> Back
        </button>
        <h1>Review spec</h1>
      </header>
      {loading && (
        <p className="hb-empty" role="status" data-testid="spec-review-loading">
          Loading the spec…
        </p>
      )}
      {error && (
        <p className="hb-state-error" role="alert" data-testid="spec-review-error">
          {error}
        </p>
      )}
      {detail && specReady && (
        <>
          <section className="hb-surface hb-spec-review-meta" aria-label="Approval details">
            <p>
              <span className="hb-label">Stage</span> {detail.stage}
            </p>
            <p>
              <span className="hb-label">Floor</span> {detail.floorId}
            </p>
            <p>
              <span className="hb-label">Requester</span> {detail.requester}
            </p>
            <p className="break-all">
              <span className="hb-label">Commit</span> <code>{detail.sha}</code>
            </p>
            {detail.shaSource === 'workspace_head' && (
              <p className="hb-floor-warning" role="status" data-testid="spec-review-unpinned">
                This is the current workspace spec, not a pinned spec-gate commit. The Floor did not
                record which commit the spec gate is approving.
              </p>
            )}
            <p className="text-sm" data-testid="spec-review-effect">
              Approving records your spec sign-off for this Floor and lets work continue past the
              spec stage. Rejecting keeps the Floor on the spec stage.
            </p>
          </section>
          <section className="hb-surface hb-spec-review-body" aria-label="Spec sheet">
            <h2 className="hb-label">Spec at this commit</h2>
            <SpecMarkdown text={detail.spec} />
          </section>
          <section className="hb-surface hb-spec-review-actions" data-testid="spec-review-actions">
            <label className="block text-xs text-mute">
              Note (optional)
              <textarea
                ref={noteRef}
                className="hb-input mt-1 w-full"
                data-testid="floor-owner-approval-note"
                rows={2}
                defaultValue=""
              />
            </label>
            <div className="flex flex-wrap gap-2 mt-2">
              <button
                type="button"
                className="hb-btn hb-btn-primary"
                data-testid="floor-owner-approval-approve"
                disabled={busy}
                onClick={() => void decide('approve')}
              >
                Approve
              </button>
              <button
                type="button"
                className="hb-btn"
                data-testid="floor-owner-approval-reject"
                disabled={busy || detail.request.status === 'rejected'}
                onClick={() => void decide('reject')}
              >
                Reject
              </button>
            </div>
          </section>
        </>
      )}
    </div>
  )
}
