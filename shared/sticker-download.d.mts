export type CaptionSettings = {
  enabled: boolean
  position: 'top' | 'bottom'
  font: string
  size: number
  outline: number
}

export type CaptionPreferences = {
  default?: Partial<CaptionSettings>
  stickers?: Record<string, Partial<CaptionSettings>>
}

export const DEFAULT_CAPTION: CaptionSettings

export function captionSettings(
  project: { plan: { textMode: string }; captions?: CaptionPreferences },
  stickerId?: string,
): CaptionSettings
export type CaptionEditBase = { values: CaptionSettings; overrides: Partial<CaptionSettings> }
export function captionEditBase(
  project: { plan: { textMode: string }; captions?: CaptionPreferences },
  stickerId?: string,
): CaptionEditBase
export function rebaseCaptionEdit(
  desired: CaptionSettings | null,
  base: CaptionEditBase,
  latest: CaptionEditBase,
): CaptionSettings | null
export function mergeCaptionEdit(
  desired: CaptionSettings | null,
  base: CaptionEditBase,
  latest: CaptionEditBase,
): { overrides: Partial<CaptionSettings>; conflicts: (keyof CaptionSettings)[] }
export function stickerDownloadName(item: { id: string; label: string }): string
export function wechatKeyword(item: { label: string; wechatKeyword?: string }): string
export function wechatKeywordError(value: string): string
export function wechatKeywordIssues(
  stickers: { id: string; label: string; wechatKeyword?: string }[],
): Record<string, string>
export function wechatNameError(name: string): string
