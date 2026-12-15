import type { Metadata, Viewport } from 'next'
// Ship both OFL families with the static export. No network font fetch during builds.
import '@fontsource-variable/syne'
import '@fontsource/ibm-plex-mono/400.css'
import '@fontsource/ibm-plex-mono/500.css'
import './globals.css'
import './gates.css'
import './factory.css'
import './work.css'
import './bots.css'
import './operations.css'

export const metadata: Metadata = {
  title: 'Home Base',
  description: 'Home Base control plane — VPN remote workspace for your laptop',
  appleWebApp: {
    capable: true,
    statusBarStyle: 'black-translucent',
    title: 'Home Base',
  },
  icons: {
    icon: [{ url: '/icon.svg', type: 'image/svg+xml' }],
    apple: [{ url: '/icon.svg' }],
  },
  manifest: '/manifest.webmanifest',
}

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
  viewportFit: 'cover',
  themeColor: '#080f17',
  interactiveWidget: 'resizes-content',
}

const themeBoot = `
try {
  window.__HB_PATH = location.pathname
  var t = localStorage.getItem('hb-theme')
  if (t !== 'day' && t !== 'night') t = 'night'
  document.documentElement.dataset.theme = t
  document.documentElement.style.colorScheme = t === 'day' ? 'light' : 'dark'
  document.documentElement.dataset.safeTop =
    localStorage.getItem('hb-safe-top') === '1' ? '1' : '0'
} catch (e) {}
`

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeBoot }} />
      </head>
      <body className="min-h-dvh antialiased">{children}</body>
    </html>
  )
}
