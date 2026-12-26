import { useEffect, useState } from 'react'
import { api, ApiError } from './api'
import type { Estimate, Project } from './types'

export function estimateRequest(
  route: string,
  revision: number,
  body?: string,
  signal?: AbortSignal,
) {
  return api<Estimate>(route + '/estimate', {
    method: 'POST',
    headers: { 'If-Match': '"' + revision + '"' },
    body,
    signal,
  })
}

export function changedProject(error: unknown) {
  if (error instanceof ApiError && error.status === 409 && error.data.code === 'project_changed')
    return error.data.project as Project | undefined
}

export function useJobEstimate(
  project: Project,
  onChange: (latest: Project) => void,
  route: string,
  buildInput?: (estimate?: Estimate) => string,
  paused = false,
) {
  const { revision } = project
  const [quote, setQuote] = useState<{ revision: number; input?: string; estimate?: Estimate }>()
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [quoteError, setQuoteError] = useState('')
  const input = buildInput?.(quote?.estimate)
  const estimating = quote?.revision !== revision || quote.input !== input
  useEffect(() => {
    // Saving a storyboard re-quotes immediately with the saved revision. Wait
    // for that response instead of issuing a competing debounced estimate.
    if (!estimating || paused) return
    const controller = new AbortController()
    const timer = window.setTimeout(
      async () => {
        try {
          const estimate = await estimateRequest(route, revision, input, controller.signal)
          if (controller.signal.aborted) return
          setQuote({ revision, input, estimate })
          setQuoteError('')
        } catch (failure) {
          if (controller.signal.aborted) return
          const latest = changedProject(failure)
          if (latest && latest.revision > revision) {
            setNotice('已刷新作品，请核对最新素材和估算后再确认。')
            onChange(latest)
          } else {
            setQuote({ revision, input })
            setQuoteError((failure as Error).message)
          }
        }
      },
      input ? 120 : 0,
    )
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [route, revision, input, estimating, onChange, paused])
  return {
    estimate: quote?.estimate,
    estimating,
    notice,
    setNotice,
    error: quoteError || error,
    setError,
    acceptQuote: (estimate: Estimate, current: Project) =>
      setQuote({ revision: current.revision, input, estimate }),
  }
}
