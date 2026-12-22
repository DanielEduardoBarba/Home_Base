/** Which screen a list-style panel should show while its data is (re)loading. */
export type LoadView = 'loading' | 'error' | 'empty' | 'content'

export type LoadInput = {
  /** True once at least one load has succeeded. */
  loaded: boolean
  /** A request is in flight (a retry after an error shows Loading again). */
  loading?: boolean
  error?: string | null
  /** The last successful load returned nothing to show. */
  isEmpty: boolean
}

export function pickLoadView({ loaded, loading = false, error, isEmpty }: LoadInput): LoadView {
  if (!loaded) return error && !loading ? 'error' : 'loading'
  return isEmpty ? 'empty' : 'content'
}

/** A refresh failed after a good load: keep the last data and show a small error. */
export function hasStaleError({ loaded, loading = false, error }: LoadInput): boolean {
  return loaded && !loading && !!error
}

/** Load progress handed from the component that owns the request to the ones that render it. */
export type LoadStatus = {
  loaded: boolean
  error?: string
  onRetry?: () => void
}

/** Fast loads never flash a spinner. */
export const LOAD_SHOW_DELAY_MS = 300
/** After this long the spinner adds "Still connecting…". */
export const LOAD_SLOW_AFTER_MS = 8000

export type LoadPhase = 'hidden' | 'loading' | 'slow'

export type LoadTimers = {
  setTimeout: (fn: () => void, ms: number) => unknown
  clearTimeout: (id: unknown) => void
}

const defaultTimers: LoadTimers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id as ReturnType<typeof globalThis.setTimeout>),
}

/** Reports 'loading' after the show delay and 'slow' later. Returns a cancel function. */
export function startLoadPhases(onPhase: (phase: LoadPhase) => void, timers: LoadTimers = defaultTimers): () => void {
  const show = timers.setTimeout(() => onPhase('loading'), LOAD_SHOW_DELAY_MS)
  const slow = timers.setTimeout(() => onPhase('slow'), LOAD_SLOW_AFTER_MS)
  return () => {
    timers.clearTimeout(show)
    timers.clearTimeout(slow)
  }
}
