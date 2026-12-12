import { describe, expect, test } from 'bun:test'
import { wireguardQrPayload } from './wireguardQr'

describe('wireguard QR payload', () => {
  test('the QR payload is the client config', () => {
    const config = '[Peer]\nEndpoint = 203.0.113.10:51820\n'
    expect(wireguardQrPayload(config)).toBe(config)
    expect(wireguardQrPayload(config)).not.toContain('192.0.2.')
  })
})