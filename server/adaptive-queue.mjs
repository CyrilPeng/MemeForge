import { setTimeout as delay } from 'node:timers/promises'

const permanentFailures = new Set([
  'insufficient_quota',
  'billing_hard_limit_reached',
  'invalid_api_key',
  'invalid_request_error',
  'authentication_error',
  'permission_error',
])

function temporaryFailure(error) {
  const status = error.providerStatus
  if (permanentFailures.has(error.providerCode) || permanentFailures.has(error.providerType)) return
  if (status === 429) return '接口限流 429'
  if (status === 408 || (status >= 500 && status < 600)) return `接口返回 ${status}`
  // Only retry the generation request itself. A failed signed image download, for
  // example, must not replay a generation that the provider already completed.
  if (status === undefined || status >= 400) return
  const cause = error.cause
  const code = cause?.cause?.code || cause?.code
  if (cause?.name === 'TimeoutError' || /TIMEOUT|ETIMEDOUT/.test(code)) return '模型响应超时'
  if (['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET', 'EAI_AGAIN'].includes(code)) return '连接中断'
}

function canRedraw(error) {
  return (
    error.providerStatus === undefined &&
    !error.status &&
    /裁断|高度重复|画面是空白|宫格图片过小|背景未清理干净|背景未能分离|大面积白底/.test(
      error.message,
    )
  )
}

// One window per model role in the suite. Retries and new items use the same slots.
export class AdaptiveQueue {
  constructor({ signal, touch, parallel = 1, retries = 0, now = Date.now, wait = delay }) {
    this.signal = signal
    this.touch = touch
    this.maximum = parallel
    this.limit = parallel
    this.retries = retries
    this.retried = new Set()
    this.compositionFixes = new Set()
    this.active = 0
    this.failures = 0
    this.successes = 0
    this.generation = 0
    this.resumeAt = 0
    this.now = now
    this.wait = wait
  }

  detail(items, message) {
    for (const item of items) item.detail = message
    this.touch()
  }

  async enter(items, retry) {
    // Only the first waiter owns the cooldown timer. Arrivals at the deadline
    // must queue behind it even if the timer callback has not run yet.
    const previous = this.tail
    const turn = Promise.withResolvers()
    this.tail = turn
    let waited = Boolean(previous)
    try {
      if (previous) {
        this.detail(items, `等待绘制 · 当前并发 ${this.limit}`)
        await previous.promise
      }
      while (true) {
        this.signal.throwIfAborted()
        const remaining = this.resumeAt - this.now()
        if (remaining <= 0 && this.active < this.limit) break
        await this.waitForSlot(items, remaining)
        waited = true
      }
      if (waited || retry || this.limit < this.maximum) {
        const action = retry ? '正在重试' : '继续处理'
        const target = items.length > 1 ? '宫格' : items[0].label
        this.detail(items, `${action}${target} · 并发 ${this.limit}`)
      }
      this.active++
      return this.generation
    } finally {
      if (this.tail === turn) this.tail = undefined
      turn.resolve()
    }
  }

  waitForSlot(items, remaining) {
    if (remaining > 0) {
      this.detail(
        items,
        `${this.reason}，等待 ${Math.ceil(remaining / 1000)} 秒 · 并发 ${this.limit}`,
      )
      return this.wait(Math.min(remaining, 2_147_483_647), undefined, { signal: this.signal })
    }
    this.detail(items, `等待绘制 · 当前并发 ${this.limit}`)
    this.available = Promise.withResolvers()
    this.signal.addEventListener('abort', this.available.resolve, { once: true })
    return this.available.promise
  }

  async attempt(items, operation, retry = false) {
    const generation = await this.enter(items, retry)
    try {
      this.signal.throwIfAborted()
      const result = await operation()
      // Do not let late successes from the throttled wave reopen the window.
      if (generation === this.generation) this.successes++
      if (this.successes >= 2) {
        this.successes = 0
        this.failures = 0
        this.limit = Math.min(this.maximum, this.limit + 1)
      }
      return result
    } catch (error) {
      this.signal.throwIfAborted()
      const reason = temporaryFailure(error)
      this.successes = 0
      if (reason) {
        if (generation === this.generation) {
          this.generation++
          this.failures++
        }
        this.limit = 1
        const backoff = Math.min(30_000, 1000 * 2 ** (this.failures - 1))
        const resumeAt = this.now() + Math.max(backoff, error.retryAfterMs || 0)
        if (resumeAt >= this.resumeAt) {
          this.reason = reason
          this.resumeAt = resumeAt
        }
      }
      throw error
    } finally {
      this.active--
      if (this.available) {
        this.signal.removeEventListener('abort', this.available.resolve)
        this.available.resolve()
        this.available = undefined
      }
    }
  }

  async retry(items, error, operation) {
    this.signal.throwIfAborted()
    if (
      !this.retries ||
      items.some((item) => this.retried.has(item)) ||
      !(temporaryFailure(error) || canRedraw(error))
    )
      throw error
    this.retries--
    for (const item of items) {
      this.retried.add(item)
      if (
        item.phase === 'gif' &&
        error.providerStatus === undefined &&
        error.message.includes('裁断')
      )
        this.compositionFixes.add(item.id)
    }
    return this.attempt(items, operation, true)
  }

  async run(items, operation) {
    try {
      return await this.attempt(items, operation)
    } catch (error) {
      return this.retry(items, error, operation)
    }
  }
}
