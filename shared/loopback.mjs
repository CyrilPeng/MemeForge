const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]'])

export function sameServiceOrigin(left, right) {
  const first = URL.parse(left)
  return Boolean(first && first.origin === URL.parse(right)?.origin)
}

export function isLoopbackUrl(value) {
  try {
    const { protocol, hostname } = new URL(value)
    return (protocol === 'http:' || protocol === 'https:') && loopbackHosts.has(hostname)
  } catch {
    return false
  }
}
