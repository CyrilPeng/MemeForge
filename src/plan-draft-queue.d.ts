import type { PlanDraft, Project } from './types'

type DraftState = {
  local: { draft: PlanDraft; basedOn: string | null } | null
  activity: 'idle' | 'writing' | 'waiting' | 'finishing'
  latest: Project | null
  conflict: boolean
  error: string
}

interface ProjectDraftQueue {
  getSnapshot(): DraftState
  subscribe(listener: () => void): () => void
  observe(project: Project, onProject: (updated: Project) => void): void
  edit(draft: PlanDraft, storedId: string | null): void
  resolveConflict(project: Project, keepLocal: boolean): void
  flush(): Promise<void>
  finish(
    project: Project,
    operation: (storedId: string | null) => Promise<Project | void>,
  ): Promise<void>
}

export function planDraftQueue(projectId: string, basedOn?: string | null): ProjectDraftQueue
export function flushPlanDraft(projectId: string): Promise<void>
