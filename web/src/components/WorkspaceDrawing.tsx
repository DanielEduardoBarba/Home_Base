import { useId } from 'react'

/** Exploded floor assembly / stacked terminals. All ink follows the card's theme. */
export function WorkspaceDrawing({ kind }: { kind: 'factory' | 'work' }) {
  const id = useId()
  const face = `url(#${id}-face)`
  const edge = `url(#${id}-edge)`
  return (
    <svg className="hb-drawing" viewBox="0 0 280 190" fill="none" stroke="currentColor" strokeLinejoin="round" aria-hidden>
      <defs>
        <linearGradient id={`${id}-face`} x1="0" y1="0" x2=".75" y2="1">
          <stop stopColor="currentColor" stopOpacity=".6" />
          <stop offset="1" stopColor="currentColor" stopOpacity=".06" />
        </linearGradient>
        <linearGradient id={`${id}-edge`}>
          <stop stopColor="currentColor" stopOpacity=".08" />
          <stop offset=".5" stopColor="currentColor" stopOpacity=".4" />
          <stop offset=".51" stopColor="currentColor" stopOpacity=".06" />
          <stop offset="1" stopColor="currentColor" stopOpacity=".24" />
        </linearGradient>
        <pattern id={`${id}-grid`} width="56" height="28" patternUnits="userSpaceOnUse">
          <path d="M0 0 56 28M0 28 56 0" strokeWidth=".65" opacity=".25" />
          <circle cx="28" cy="14" r="1" stroke="none" fill="currentColor" opacity=".5" />
        </pattern>
        <path id={`${id}-base`} d="m-78 0 78-39L78 0 0 39z" />
        <g id={`${id}-block`}>
          <path fill="var(--hb-panel)" d="m0 0 34 17v24L0 58l-34-17V17z" />
          <path fill={edge} d="m-34 17 34 17 34-17v24L0 58l-34-17z" />
          <path fill={face} d="m0 0 34 17L0 34l-34-17z" />
          <path d="M0 34v24M-27 31l8 4m-8 1 8 4" />
          <path d="m-33 17 33 16.5L33 17" stroke="var(--hb-text)" strokeOpacity=".58" />
        </g>
      </defs>
      <rect width="280" height="190" fill={`url(#${id}-grid)`} stroke="none" />
      <g strokeWidth=".8" opacity=".65">
        <path d="M32 65h23l72 36m69 18 45-22h48M2 165h47l55-28m63 7 55 27h42M158 50l47-24h64" />
        <path d="M40 184h27l33-16m98-125 20-10h37M71 64 47 52H28" strokeDasharray="3 4" />
        <circle cx="29" cy="65" r="2.5" /><circle cx="267" cy="171" r="2.5" />
        <path d="M51 31h8m-4-4v8m186 101h8m-4-4v8M78 161h6m-3-3v6" />
      </g>
      {kind === 'factory' ? (
        <g transform="translate(142 0)">
          <use href={`#${id}-base`} y="132" fill={edge} opacity=".45" strokeDasharray="3 3" />
          <path d="M-78 119v7l78 39 78-39v-7" fill={edge} />
          <use href={`#${id}-base`} y="119" fill="var(--hb-panel)" />
          <use href={`#${id}-base`} y="119" fill={face} />
          <path d="M0 158v7M-66 116l66 33 66-33" opacity=".6" />
          <path d="M-74 101v18M0 134v20m74-53v18M-34 48v26M34 48v26M0 59v31" strokeDasharray="3 4" />
          <use href={`#${id}-block`} x="-38" y="55" />
          <use href={`#${id}-block`} x="38" y="55" />
          <use href={`#${id}-block`} y="74" />
          <use href={`#${id}-block`} y="10" />
          <path d="m-19 27 19-9.5L19 27 0 36.5z" fill="currentColor" fillOpacity=".5" />
          <path d="m-10 27 10-5 10 5-10 5z" fill="var(--hb-text)" stroke="none" />
          <path d="m48 94 12-6m-50-31 12-6m-12 70 12-6" strokeWidth="2" />
        </g>
      ) : (
        <g>
          <path d="m53 137 121-58 69 34-121 58z" fill={edge} opacity=".45" strokeDasharray="3 3" />
          {[0, 1, 2].map((i) => (
            <g key={i} transform={`translate(${51 + i * 25} ${67 + i * 13}) skewY(-25)`} opacity={0.4 + i * 0.3}>
              <rect width="125" height="82" rx="6" fill="var(--hb-panel)" />
              <rect width="125" height="82" rx="6" fill={face} fillOpacity=".52" />
              <path d="M0 16h125" />
              <path d="M10 8h1m6 0h1m6 0h1" strokeWidth="3.5" strokeLinecap="round" />
              <path d="M95 8h20" opacity=".6" />
              {i === 2 && (
                <>
                  <path d="m17 32 14 11-14 11m19 0h16" strokeWidth="3.5" strokeLinecap="round" />
                  <path d="M17 68h39m6 0h13M69 34h35M69 43h18m4 0h17M69 52h29" opacity=".65" strokeWidth="2" />
                  <path d="M82 68h8" stroke="var(--hb-amber)" strokeWidth="3" />
                </>
              )}
            </g>
          ))}
        </g>
      )}
    </svg>
  )
}
