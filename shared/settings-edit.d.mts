import type { Settings } from '../src/types'

type Kind = 'chat' | 'image'
export type SettingsConflict = { fields: string[]; settings: Settings }
type KeyAction =
  | { action: 'replace'; origin: string; value: string }
  | { action: 'clear'; origin: string }
export const settingLabels: Readonly<Record<string, string>>
export function settingValue(
  settings: Settings,
  path: string,
): string | number | boolean | undefined
export function serviceOrigin(value: string): string
export function settingsRequest(
  method: 'PUT' | 'POST',
  body: unknown,
  signal?: AbortSignal,
): RequestInit
export function settingsUpdate(
  base: Settings,
  draft: Settings,
  clears: string[],
  onlyKind?: Kind,
): {
  baseVersion: Settings['version']
  changes: Record<string, string | boolean | number>
  keyActions: Partial<Record<Kind, KeyAction>>
}
export function draftConflict(
  base: Settings,
  draft: Settings,
  clears: string[],
  conflict: SettingsConflict & { changed: string[] },
): SettingsConflict
export function rebaseSettings(
  base: Settings,
  draft: Settings,
  clears: string[],
  conflict: SettingsConflict,
  keepMine: boolean,
): { draft: Settings; clears: string[]; reenterKey: boolean }
