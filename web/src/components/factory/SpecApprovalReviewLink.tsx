'use client'

export function specReviewHref(floorId: string, requestId: string): string {
  return `/factory/${encodeURIComponent(floorId)}/review/${encodeURIComponent(requestId)}`
}

export function SpecApprovalReviewLink({
  floorId,
  requestId,
}: {
  floorId?: string
  requestId?: string
}) {
  const floor = String(floorId || '').trim()
  const request = String(requestId || '').trim()
  if (!floor || !request) return null
  return (
    <a
      href={specReviewHref(floor, request)}
      className="hb-btn hb-btn-sm"
      data-testid="spec-approval-review"
    >
      Review spec
    </a>
  )
}
