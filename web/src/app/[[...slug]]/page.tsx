import HomePage from '../HomePage'
import { WORK_ITEMS } from '../../lib/uiPrefs'

const KNOWN_SLUGS: string[][] = [
  [],
  ['home'],
  ['access'],
  ['agent'],
  ['bots'],
  ['factory'],
  ['vision'],
  ['usage'],
  ['contingency'],
  ['cloud-agents'],
  ['settings'],
  ['view'],
  ['logs'],
  ['work'],
  ...WORK_ITEMS.map((item) => ['work', item]),
  ['work', 'cursor'],
  ['homework'],
  ...WORK_ITEMS.map((item) => ['homework', item]),
  ['homework', 'view'],
  ['homework', 'logs'],
]

/**
 * Optional catch-all so the static export keeps deep links like /work/files.
 * Each known path is pre-rendered so the Next client router does not send
 * it back to /. The Bun server still SPA-fallbacks unknown paths.
 */
export function generateStaticParams() {
  return KNOWN_SLUGS.map((slug) => ({ slug }))
}

export default function Page() {
  return <HomePage />
}
