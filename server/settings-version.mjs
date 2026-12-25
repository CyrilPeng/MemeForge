import { z } from 'zod'

export const settingsVersionSchema = z
  .object({ id: z.string(), revision: z.number().int().nonnegative() })
  .optional()
export const settingsChanged = '模型配置已更新，请刷新页面核对模型后重试。'

export function matchesSettingsVersion(version, clock) {
  return version?.id === clock.id && version.revision === clock.revision
}
