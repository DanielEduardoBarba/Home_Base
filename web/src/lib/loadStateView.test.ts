import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { LoadState } from '../components/LoadState'

const empty = createElement('p', null, 'No bots yet')
const list = createElement('ul', null, createElement('li', null, 'Ada'))

function render(props: Partial<Parameters<typeof LoadState>[0]>) {
  return renderToStaticMarkup(
    createElement(LoadState, { loaded: false, isEmpty: true, empty, label: 'Loading your bots…', ...props }),
  )
}

describe('LoadState', () => {
  test('loading is a polite live region and never shows the empty screen', () => {
    const html = render({})
    expect(html).toContain('role="status"')
    expect(html).toContain('aria-live="polite"')
    expect(html).not.toContain('No bots yet')
  })

  test('first-load error is an alert with Retry', () => {
    const html = render({ error: 'offline', onRetry: () => undefined, errorTitle: 'Couldn’t load your bots.' })
    expect(html).toContain('role="alert"')
    expect(html).toContain('Couldn’t load your bots.')
    expect(html).toContain('offline')
    expect(html).toContain('Retry')
    expect(html).not.toContain('No bots yet')
  })

  test('empty screen only after a successful empty load', () => {
    expect(render({ loaded: true })).toContain('No bots yet')
  })

  test('failed refresh keeps the last list with a small retry notice', () => {
    const html = render({ loaded: true, isEmpty: false, error: 'offline', onRetry: () => undefined, children: list })
    expect(html).toContain('Ada')
    expect(html).toContain('Couldn’t refresh: offline')
    expect(html).toContain('Retry')
    expect(html).not.toContain('No bots yet')
  })
})
