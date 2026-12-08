import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from './api'

export function useServiceConnection() {
  const [state, setState] = useState<'checking' | 'online' | 'offline'>('checking')
  const [version, setVersion] = useState('')
  const probe = useRef<() => void>(undefined)

  useEffect(() => {
    const lifecycle = new AbortController()
    let timer: number | undefined
    let running = false
    async function check() {
      if (running) return
      running = true
      window.clearTimeout(timer)
      let online = false
      try {
        const health = await api<{ ok: boolean; version: string }>('/health', {
          cache: 'no-store',
          signal: AbortSignal.any([lifecycle.signal, AbortSignal.timeout(3000)]),
        })
        online = health.ok === true
        if (online && !lifecycle.signal.aborted) setVersion(health.version)
      } catch {
        // The development proxy can return an HTTP error while the API restarts.
      } finally {
        running = false
        if (!lifecycle.signal.aborted) {
          setState(online ? 'online' : 'offline')
          timer = window.setTimeout(check, online ? 6000 : 2000)
        }
      }
    }
    probe.current = check
    void check()
    window.addEventListener('online', check)
    window.addEventListener('focus', check)
    return () => {
      lifecycle.abort()
      window.clearTimeout(timer)
      window.removeEventListener('online', check)
      window.removeEventListener('focus', check)
      probe.current = undefined
    }
  }, [])

  return { state, version, check: useCallback(() => probe.current?.(), []) }
}
