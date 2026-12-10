import { useRef, useState } from 'react'
import {
  captionEditBase,
  rebaseCaptionEdit,
  type CaptionEditBase,
  type CaptionSettings,
} from '../../shared/sticker-download.mjs'
import { ApiError } from '../api'
import type { Project } from '../types'

export type SaveCaptions = (
  desired: CaptionSettings | null,
  base: CaptionEditBase,
) => Promise<Project>
type Field = keyof CaptionSettings
const fieldNames: Record<Field, string> = {
  enabled: '嵌入字幕',
  position: '位置',
  font: '字体',
  size: '字号',
  outline: '描边',
}
function showValue(value: CaptionSettings[Field]) {
  if (typeof value === 'boolean') return value ? '开启' : '关闭'
  if (value === 'top') return '画面上方'
  if (value === 'bottom') return '画面下方'
  if (value === 'system') return '系统默认'
  return String(value)
}

export function useCaptionSave(
  project: Project,
  stickerId: string | undefined,
  send: SaveCaptions,
  accept: (next: Project) => void,
) {
  const baseline = useRef<CaptionEditBase | undefined>(undefined)
  const [conflict, setConflict] = useState<{
    desired: CaptionSettings | null
    base: CaptionEditBase
    latest: Project
    fields: Field[]
  }>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  function begin() {
    baseline.current ??= captionEditBase(project, stickerId)
  }
  function reset(next: Project) {
    baseline.current = undefined
    setConflict(undefined)
    setError('')
    accept(next)
  }
  async function save(
    desired: CaptionSettings | null,
    base = baseline.current ?? captionEditBase(project, stickerId),
  ) {
    setSaving(true)
    setError('')
    try {
      reset(await send(desired, base))
    } catch (failure) {
      if (
        failure instanceof ApiError &&
        failure.data.code === 'caption_conflict' &&
        failure.data.project &&
        Array.isArray(failure.data.fields)
      ) {
        setConflict({
          desired,
          base,
          latest: failure.data.project as Project,
          fields: failure.data.fields.filter((key): key is Field => Object.hasOwn(fieldNames, key)),
        })
      } else setError((failure as Error).message)
    } finally {
      setSaving(false)
    }
  }
  const latest = conflict && captionEditBase(conflict.latest, stickerId)
  const feedback = (
    <>
      {error && (
        <p className="error-box" role="alert">
          {error}
        </p>
      )}
      {conflict && latest && (
        <section className="error-box" role="alert" aria-label="字幕设置冲突">
          <p>其他窗口修改了同一项字幕设置。你的修改仍在。</p>
          <ul>
            {conflict.fields.map((key) => (
              <li key={key}>
                {fieldNames[key]}：当前为「{showValue(latest.values[key])}」，本次
                {conflict.desired ? '为「' + showValue(conflict.desired[key]) + '」' : '要恢复默认'}
              </li>
            ))}
          </ul>
          <div className="button-row">
            <button
              type="button"
              className="button small secondary"
              disabled={saving}
              onClick={() => reset(conflict.latest)}
            >
              放弃本次修改，载入对方设置
            </button>
            <button
              type="button"
              className="button small secondary"
              disabled={saving}
              onClick={() =>
                void save(rebaseCaptionEdit(conflict.desired, conflict.base, latest), latest)
              }
            >
              {conflict.desired ? '保留我的修改并重试' : '按最新设置重新重置'}
            </button>
          </div>
        </section>
      )}
    </>
  )
  return {
    begin,
    save,
    saving,
    blocked: saving || Boolean(conflict),
    feedback,
    editing: () => baseline.current !== undefined,
  }
}
