import type { Finding, Project, RepairCandidate } from '../src/types'
export type RepairMethod = 'frame' | 'still' | 'storyboard' | 'material'
export function repairMethod(
  project: Project,
  finding: Pick<Finding, 'id' | 'format' | 'assetId' | 'frame' | 'code' | 'ignored'>,
): RepairMethod | undefined
export function candidateCurrent(project: Project, candidate: RepairCandidate): boolean
export function repairLabel(method: RepairMethod, frame?: number): string
