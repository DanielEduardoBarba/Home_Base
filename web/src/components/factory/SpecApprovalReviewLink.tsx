'use client'

export function specReviewHref(floorId: string, requestId: string): string {
  return `/factory/${encodeURIComponent(floorId)}/review/${encodeURIComponent(requestId)}`
}

export function specFloorHref(floorId: string): string {
  return `/factory/${encodeURIComponent(floorId)}`
}

export function specFloorsHref(): string {
  return '/factory'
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
  if (!floor || !request) {
    const href = floor ? specFloorHref(floor) : specFloorsHref()
    return (
      <a
        href={href}
        className="hb-btn hb-btn-sm"
        data-testid="spec-approval-review-missing"
      >
        Open from Floor view
      </a>
    )
  }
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
