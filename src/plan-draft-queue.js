// The lifetime of a draft is the work, not the mounted editor.
const queues = new Map()
const conflictMessage = '草稿已在另一页面更新。请到创作清单选择要保留的版本。'
const storageKey = (id) => `meme-forge-plan-draft:${id}`

function restore(id, basedOn) {
  try {
    const stored = JSON.parse(sessionStorage.getItem(storageKey(id)) || 'null')
    if (stored?.draft?.id && Array.isArray(stored.draft.plan?.stickers)) return stored
    if (Number.isInteger(stored?.revision) && Array.isArray(stored.plan?.stickers))
      return { draft: { ...stored, id: crypto.randomUUID() }, basedOn }
  } catch {
    // Editing still works in memory when browser storage is unavailable.
  }
  return null
}

async function writeDraft(id, { draft, basedOn }) {
  let response
  try {
    response = await fetch(`/api/projects/${encodeURIComponent(id)}/plan-draft`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'If-Match': `"${basedOn ?? 'none'}"` },
      body: JSON.stringify({ draft }),
      signal: AbortSignal.timeout(10000),
    })
  } catch (failure) {
    if (globalThis.navigator?.onLine === false) throw new Error('网络已离线，请在连接恢复后重试。')
    if (failure.name === 'TimeoutError') throw new Error('等待工作台确认超时，请重试。')
    throw new Error('未收到工作台响应，请检查本地服务后重试。')
  }
  const data = await response.json().catch(() => null)
  if (response.status === 409 && data?.code === 'project_busy') return null
  if (response.status === 409 && data?.project?.id === id)
    throw Object.assign(new Error(conflictMessage), { project: data.project })
  if (!response.ok) throw new Error(data?.error || `工作台返回 HTTP ${response.status}，请重试。`)
  if (data?.id !== id || data.planDraft?.id !== draft.id)
    throw new Error('工作台未确认这份草稿，请重试。')
  return data
}

class DraftQueue {
  listeners = new Set()
  task = null
  timer = undefined

  constructor(id, basedOn) {
    this.id = id
    this.state = {
      local: restore(id, basedOn),
      activity: 'idle',
      latest: null,
      conflict: false,
      error: '',
    }
  }

  getSnapshot = () => this.state
  subscribe = (listener) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  update(patch) {
    if ('local' in patch) {
      try {
        if (patch.local) sessionStorage.setItem(storageKey(this.id), JSON.stringify(patch.local))
        else sessionStorage.removeItem(storageKey(this.id))
      } catch {
        // Do not report this memory-only edit as saved to the work.
      }
    }
    this.state = { ...this.state, ...patch }
    for (const listener of this.listeners) listener()
  }

  current(project) {
    return this.state.latest?.revision > project.revision ? this.state.latest : project
  }

  observe(project, onProject) {
    this.onProject = onProject
    const current = this.current(project)
    if (current !== project) onProject(current)
    else if (this.state.latest) this.update({ latest: null })
    const local = this.state.local
    if (!local || this.task) return
    const storedId = current.planDraft?.id ?? null
    if (local.draft.id === storedId) {
      this.cancelTimer()
      this.update({ local: null, conflict: false, error: '' })
    } else if (local.basedOn !== storedId) {
      this.cancelTimer()
      this.update({ conflict: true })
    } else if (!this.state.error && !this.state.conflict && this.timer === undefined) {
      this.schedule()
    }
  }

  edit(draft, storedId) {
    if (this.state.activity === 'finishing') return
    const basedOn = this.state.local ? this.state.local.basedOn : storedId
    this.update({ local: { draft, basedOn }, error: '' })
    this.schedule()
  }

  resolveConflict(project, keepLocal) {
    if (this.task || !this.state.local) return
    const basedOn = this.current(project).planDraft?.id ?? null
    this.update({
      local: keepLocal ? { ...this.state.local, basedOn } : null,
      conflict: false,
      error: '',
    })
    this.schedule()
  }

  cancelTimer() {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  schedule() {
    this.cancelTimer()
    if (!this.task && this.state.local && !this.state.error && !this.state.conflict)
      this.timer = setTimeout(() => void this.flush().catch(() => {}), 400)
  }

  run(activity, operation) {
    const task = Promise.resolve(this.task)
      .then(operation)
      .finally(() => {
        if (this.task === task) {
          this.task = null
          this.update({ activity: 'idle' })
        }
      })
    this.task = task
    this.update(activity === 'writing' ? { activity, error: '' } : { activity })
    return task
  }

  async send(sent) {
    let updated
    try {
      let delay = 500
      while (!(updated = await writeDraft(this.id, sent))) {
        if (this.state.activity !== 'finishing') this.update({ activity: 'waiting' })
        await new Promise((resolve) => setTimeout(resolve, delay))
        delay = Math.min(delay * 2, 5000)
        // No write was accepted. Keep the original If-Match and send the latest edit.
        sent = this.state.local
        if (this.state.activity === 'waiting') this.update({ activity: 'writing' })
      }
    } catch (failure) {
      if (failure.project) {
        this.update({ latest: failure.project, conflict: true, error: '' })
        this.onProject?.(failure.project)
        throw failure
      }
      const error = `草稿尚未写入作品。${failure.message}`
      this.update({ error })
      throw new Error(error, { cause: failure })
    }
    // Only an acknowledgement of our own predecessor advances If-Match.
    const local = this.state.local
    this.update({
      local:
        local && local.draft.id !== sent.draft.id ? { ...local, basedOn: sent.draft.id } : null,
      latest: updated,
      conflict: false,
      error: '',
    })
    this.onProject?.(updated)
    return updated
  }

  async flush() {
    for (;;) {
      this.cancelTimer()
      if (this.task) await this.task
      else if (this.state.conflict) throw new Error(conflictMessage)
      else if (this.state.local) {
        const sent = this.state.local
        await this.run('writing', () => this.send(sent))
      } else return
    }
  }

  finish(project, operation) {
    this.cancelTimer()
    if (this.state.activity === 'finishing')
      return Promise.reject(new Error('正在处理清单，请稍候。'))
    // Publish/discard supersede an unsent edit, but never race a PUT already on the wire.
    return this.run('finishing', async (previousWrite) => {
      // The editor may already have consumed that acknowledgement and released state.latest.
      const known = this.current(project)
      const current = previousWrite?.revision > known.revision ? previousWrite : known
      const storedId = current.planDraft?.id ?? null
      const local = this.state.local
      if (
        this.state.conflict ||
        (local && local.draft.id !== storedId && local.basedOn !== storedId)
      )
        throw new Error(conflictMessage)
      const updated = await operation(storedId)
      this.update({ local: null, latest: updated ?? null, conflict: false, error: '' })
      if (updated) this.onProject?.(updated)
    }).finally(() => this.schedule())
  }
}

export function planDraftQueue(projectId, basedOn = null) {
  if (!queues.has(projectId)) queues.set(projectId, new DraftQueue(projectId, basedOn))
  return queues.get(projectId)
}

export function flushPlanDraft(projectId) {
  return planDraftQueue(projectId).flush()
}

if (typeof window !== 'undefined')
  window.addEventListener('online', () => {
    for (const queue of queues.values())
      if (queue.state.local && queue.state.error && !queue.state.conflict)
        void queue.flush().catch(() => {})
  })
