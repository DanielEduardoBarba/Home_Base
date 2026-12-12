/** The tunnel QR encodes the client config text and nothing else. */
export function wireguardQrPayload(config: string): string {
  return config
}
