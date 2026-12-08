export type CaptionSettings = {
  enabled: boolean
  position: 'top' | 'bottom'
  font: string
  size: number
  outline: number
}

export type CaptionPreferences = {
  default?: CaptionSettings
  stickers?: Record<string, CaptionSettings>
}

export const DEFAULT_CAPTION: CaptionSettings

export function captionSettings(
  project: { plan: { textMode: string }; captions?: CaptionPreferences },
  stickerId?: string,
): CaptionSettings
export function stickerDownloadName(item: { id: string; label: string }): string
export function wechatKeyword(item: { label: string; wechatKeyword?: string }): string
export function wechatKeywordError(value: string): string
export function wechatKeywordIssues(
  stickers: { id: string; label: string; wechatKeyword?: string }[],
): Record<string, string>
export function wechatNameError(name: string): string
