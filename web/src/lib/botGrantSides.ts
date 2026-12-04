/** 1.26 — cross-side (DevCon1 ↔ personal) transcript grants need an explicit confirm. */
export type Side = 'devcon1' | 'personal' | 'unassigned' | undefined

export function isCrossSide(reader: Side, target: Side): boolean {
  const known = (s: Side) => s === 'devcon1' || s === 'personal'
  return known(reader) && known(target) && reader !== target
}

const label = (s: Side) => (s === 'devcon1' ? 'DevCon1' : 'personal')

export function crossSideWarning(readerName: string, reader: Side, targetName: string, target: Side): string {
  return (
    `${readerName} is a ${label(reader)} bot and ${targetName} is a ${label(target)} bot. ` +
    `Letting ${readerName} read ${targetName}'s chat mixes DevCon1 and personal information. Allow it anyway?`
  )
}
