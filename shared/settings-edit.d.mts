import type { Settings } from '../src/types'
import type { ModelKind } from './model-cost.mjs'

export type ProfileAction =
  | { type: 'create'; name: string }
  | { type: 'switch' | 'delete'; id: string }
export type SettingsConflict = { fields: string[]; settings: Settings }
type KeyAction =
  | { action: 'replace'; origin: string; value: string }
  | { action: 'clear'; origin: string }
export const settingLabels: Readonly<Record<string, string>>
export function pricingGuards(changes: Record<string, unknown>): string[]
export function settingValue(
  settings: Settings,
  path: string,
): string | number | boolean | null | undefined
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
  onlyKind?: ModelKind,
): {
  baseVersion: Settings['version']
  changes: Record<string, string | boolean | number | null>
  keyActions: Partial<Record<ModelKind, KeyAction>>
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
