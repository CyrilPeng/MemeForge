import { useEffect, useState } from 'react'
import { api, readImageFile } from '../api'
import type { GifEdit } from '../types'

type FrameReview = { frames: number; delays: number[]; repeated: number[] }

export default function GifReview({
  url,
  disabled,
  onSave,
}: {
  url: string
  disabled?: boolean
  onSave?: (edit: GifEdit) => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const [review, setReview] = useState<FrameReview>()
  const [frame, setFrame] = useState(1)
  const [error, setError] = useState('')
  const [editError, setEditError] = useState('')
  const [saving, setSaving] = useState(false)
  const [reading, setReading] = useState(false)
  const [delays, setDelays] = useState<number[]>()
  const [replacement, setReplacement] = useState<GifEdit['replacement']>()
  const endpoint = url.split('?')[0] + '/frames'
  useEffect(() => {
    if (!open || review) return
    const controller = new AbortController()
    setError('')
    void api<FrameReview>(endpoint.slice('/api'.length), { signal: controller.signal })
      .then(setReview)
      .catch((failure) => {
        if (!controller.signal.aborted) setError((failure as Error).message)
      })
    return () => controller.abort()
  }, [open, review, endpoint])
  const originalDelays =
    review && Array.from({ length: review.frames }, (_, index) => review.delays[index] || 150)
  const timing = delays ?? originalDelays
  const timingChanged = delays?.some((delay, index) => delay !== originalDelays?.[index])
  const validTiming = timing?.every(
    (delay) => Number.isInteger(delay / 10) && delay >= 10 && delay <= 10000,
  )
  async function save() {
    setSaving(true)
    setEditError('')
    try {
      await onSave?.({ delays: timingChanged ? delays : undefined, replacement })
    } catch (failure) {
      setEditError((failure as Error).message)
    } finally {
      setSaving(false)
    }
  }

  async function chooseReplacement(file: File, selectedFrame: number) {
    setReading(true)
    setEditError('')
    try {
      setReplacement({ frame: selectedFrame, dataUrl: await readImageFile(file) })
    } catch (failure) {
      setEditError((failure as Error).message)
    } finally {
      setReading(false)
    }
  }

  return (
    <details
      className="animation-design gif-review"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{onSave ? '逐帧检查与编辑' : '逐帧检查'}</summary>
      {open &&
        (error ? (
          <p className="error-box" role="alert">
            {error}
          </p>
        ) : review ? (
          <>
            {review.repeated.length > 0 && (
              <p className="field-note" role="status">
                第 {review.repeated.join('、')} 帧与前一帧近似重复。
              </p>
            )}
            <label className="field">
              查看帧
              <select value={frame} onChange={(event) => setFrame(Number(event.target.value))}>
                {Array.from({ length: review.frames }, (_, index) => (
                  <option key={index} value={index + 1}>
                    第 {index + 1} 帧
                    {review.delays[index] ? ' · ' + review.delays[index] + ' 毫秒' : ''}
                  </option>
                ))}
              </select>
            </label>
            <div className="gif-review-frames">
              <figure>
                <img
                  className="checkerboard"
                  src={
                    replacement?.frame === frame
                      ? replacement.dataUrl
                      : endpoint + '?frame=' + frame
                  }
                  alt={'第 ' + frame + ' 帧'}
                  width={140}
                  height={140}
                />
                <figcaption>
                  {frame === 1 ? '首帧' : '第 ' + frame + ' 帧'}
                  {replacement?.frame === frame && ' · 待替换'}
                </figcaption>
              </figure>
              <figure>
                <img
                  className="checkerboard"
                  src={endpoint + '?frame=' + review.frames}
                  alt="尾帧"
                  width={140}
                  height={140}
                />
                <figcaption>尾帧</figcaption>
              </figure>
            </div>
            {onSave && review.frames >= 2 && review.frames <= 60 && timing && (
              <fieldset className="gif-frame-editor" disabled={disabled || saving || reading}>
                <legend>编辑第 {frame} 帧</legend>
                <label className="field">
                  时长（毫秒）
                  <input
                    type="number"
                    min={10}
                    max={10000}
                    step={10}
                    value={Number.isNaN(timing[frame - 1]) ? '' : timing[frame - 1]}
                    onChange={(event) => {
                      const duration = event.currentTarget.valueAsNumber
                      setDelays(
                        timing.map((value, index) => (index === frame - 1 ? duration : value)),
                      )
                    }}
                  />
                </label>
                <label className="field">
                  用图片替换这一帧
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    onChange={(event) => {
                      const file = event.currentTarget.files?.[0]
                      event.currentTarget.value = ''
                      if (file) void chooseReplacement(file, frame)
                    }}
                  />
                </label>
                {replacement && (
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => setReplacement(undefined)}
                  >
                    取消替换第 {replacement.frame} 帧
                  </button>
                )}
                <p className="field-note">
                  时长以 10 毫秒为单位，替换时可用同尺寸的透明 PNG 保留构图。
                </p>
                {timingChanged && !validTiming && (
                  <p className="error-box" role="alert">
                    请检查每帧时长，填写 10–10000 毫秒内的 10 的倍数。
                  </p>
                )}
                {editError && (
                  <p className="error-box" role="alert">
                    {editError}
                  </p>
                )}
                <button
                  type="button"
                  className="button small primary"
                  disabled={
                    (!timingChanged && !replacement) || Boolean(timingChanged && !validTiming)
                  }
                  onClick={() => void save()}
                >
                  {saving ? '正在合成…' : '保存为新 GIF 版本'}
                </button>
              </fieldset>
            )}
          </>
        ) : (
          <p className="field-note" role="status">
            正在读取动图帧…
          </p>
        ))}
    </details>
  )
}
