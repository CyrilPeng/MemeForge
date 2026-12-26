import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Check, ImagePlus, Play, Save, Square, WandSparkles } from 'lucide-react'
import { api, readImageFile } from '../api'
import type { FrameOffset, GifEdit, OffsetLimits } from '../types'
import GifPosition, { positionStyle } from './GifPosition'
import GifFrameRedraw, { type FrameReplacement, type RedrawTarget } from './GifFrameRedraw'
import GifPlayback from './GifPlayback'
import './GifReview.css'

type FrameReview = {
  frames: number
  delays: number[]
  repeated: number[]
  offsetLimits?: OffsetLimits[]
}
type FrameEdit = { duration: number; speed: number }

function roundedDelay(duration: number) {
  return Math.min(10000, Math.max(10, Math.round(duration / 10) * 10))
}

export default function GifReview({
  url,
  initialFrame,
  disabled,
  onSave,
  redraw,
  onBusy,
}: {
  url: string
  initialFrame?: number
  disabled?: boolean
  onSave?: (edit: GifEdit) => Promise<void>
  redraw?: RedrawTarget
  onBusy?: (active: boolean) => void
}) {
  const [open, setOpen] = useState(Boolean(initialFrame))
  const [review, setReview] = useState<FrameReview>()
  const [frame, setFrame] = useState(initialFrame ?? 1)
  const [error, setError] = useState('')
  const [editError, setEditError] = useState('')
  const [saving, setSaving] = useState(false)
  const [reading, setReading] = useState(false)
  const [speed, setSpeed] = useState(1)
  const [edits, setEdits] = useState<Record<number, FrameEdit>>({})
  const [offsets, setOffsets] = useState<Record<number, FrameOffset>>({})
  const shifted = Object.keys(offsets).length > 0
  const [playing, setPlaying] = useState(false)
  const [playbackError, setPlaybackError] = useState('')
  const [replacement, setReplacement] = useState<FrameReplacement>()
  const [useAI, setUseAI] = useState(Boolean(initialFrame && redraw))
  const [redrawing, setRedrawing] = useState(false)
  const timeline = useRef<HTMLDivElement>(null)
  const working = saving || reading || redrawing
  const endpoint = url.split('?')[0] + '/frames'
  useEffect(() => {
    if (!open || review) return
    const controller = new AbortController()
    setError('')
    void api<FrameReview>(endpoint.slice('/api'.length), { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return
        setFrame((number) => (number >= 1 && number <= result.frames ? number : 1))
        setReview(result)
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setError((failure as Error).message)
      })
    return () => controller.abort()
  }, [open, review, endpoint])
  useEffect(() => {
    if (initialFrame && review) timeline.current?.scrollIntoView({ block: 'start' })
  }, [initialFrame, review])
  useEffect(() => {
    const strip = timeline.current
    const selected = strip?.children[frame - 1] as HTMLElement | undefined
    if (!strip || !selected) return
    const left = selected.offsetLeft - strip.scrollLeft
    if (left < 0 || left + selected.offsetWidth > strip.clientWidth)
      strip.scrollLeft = selected.offsetLeft - (strip.clientWidth - selected.offsetWidth) / 2
  }, [frame, review, open])
  const editable = Boolean(onSave && review && review.frames >= 2 && review.frames <= 60)
  const originalDelays = useMemo(
    () =>
      review &&
      Array.from({ length: review.frames }, (_, index) => {
        const duration = review.delays[index] ?? 150
        if (!editable) return duration
        return duration === 0 ? 100 : roundedDelay(duration)
      }),
    [review, editable],
  )
  // A manual value belongs to the speed at which it was entered. Never rescale rounded results.
  const timing = useMemo(
    () =>
      originalDelays?.map((duration, index) => {
        const edit = edits[index]
        if (!edit && speed === 1) return duration
        if (edit?.speed === speed) return edit.duration
        const base = edit ? edit.duration * edit.speed : duration
        return roundedDelay(base / speed)
      }),
    [originalDelays, edits, speed],
  )
  const timingChanged = timing?.some((delay, index) => delay !== originalDelays?.[index])
  const validTiming = timing?.every(
    (delay) => Number.isInteger(delay / 10) && delay >= 10 && delay <= 10000,
  )
  const canPlay = validTiming && !working
  useEffect(() => {
    if (!open || !canPlay) setPlaying(false)
  }, [open, canPlay])
  const failPlayback = useCallback((message: string) => {
    setPlaying(false)
    setPlaybackError(message)
  }, [])
  const previous = frame === 1 ? (review?.frames ?? 1) : frame - 1
  const next = frame === review?.frames ? 1 : frame + 1
  const original = (number: number) => endpoint + '?frame=' + number
  const preview = (number: number) =>
    replacement?.frame === number ? replacement.dataUrl : original(number)

  function selectFrame(number: number) {
    setPlaying(false)
    setFrame(number)
  }

  async function save() {
    setSaving(true)
    onBusy?.(true)
    setEditError('')
    try {
      await onSave?.({
        delays: timingChanged ? timing : undefined,
        replacement,
        offsets: shifted
          ? Object.entries(offsets).map(([key, delta]) => ({ frame: Number(key), ...delta }))
          : undefined,
      })
    } catch (failure) {
      setEditError((failure as Error).message)
    } finally {
      setSaving(false)
      onBusy?.(false)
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
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{onSave ? '逐帧检查与编辑' : '逐帧检查'}</summary>
      {(open || review) &&
        (error ? (
          <p className="error-box" role="alert">
            {error}
          </p>
        ) : review && timing ? (
          <>
            {review.repeated.length > 0 && (
              <p className="field-note" role="status">
                第 {review.repeated.join('、')} 帧与前一帧近似重复。
              </p>
            )}
            <div className="gif-timeline" role="group" aria-label="帧时间轴" ref={timeline}>
              {timing.map((delay, index) => {
                const number = index + 1
                return (
                  <button
                    key={number}
                    type="button"
                    aria-label={`第 ${number} 帧，${Number.isFinite(delay) ? delay + ' 毫秒' : '待设置时长'}`}
                    aria-pressed={number === frame}
                    tabIndex={number === frame ? 0 : -1}
                    disabled={working}
                    onClick={() => selectFrame(number)}
                    onKeyDown={(event) => {
                      const keys: Record<string, number> = {
                        ArrowLeft: previous,
                        ArrowRight: next,
                        Home: 1,
                        End: review.frames,
                      }
                      const target = keys[event.key]
                      if (!target) return
                      event.preventDefault()
                      selectFrame(target)
                      const button = timeline.current?.children[target - 1] as HTMLButtonElement
                      button.focus({ preventScroll: true })
                    }}
                  >
                    <span className="position-thumb">
                      <img
                        src={preview(number)}
                        alt=""
                        width={54}
                        height={54}
                        loading="lazy"
                        style={positionStyle(offsets[number])}
                      />
                    </span>
                    <strong>
                      {number}
                      {(replacement?.frame === number || offsets[number]) && ' *'}
                    </strong>
                    <span>{Number.isFinite(delay) ? delay + 'ms' : '待填'}</span>
                  </button>
                )
              })}
            </div>
            <label className="field gif-frame-select">
              <span className="sr-only">查看帧</span>
              <select
                disabled={working}
                value={frame}
                onChange={(event) => selectFrame(Number(event.target.value))}
              >
                {timing.map((delay, index) => (
                  <option key={index} value={index + 1}>
                    第 {index + 1} / {review.frames} 帧
                    {Number.isFinite(delay) && ' · ' + delay + ' 毫秒'}
                  </option>
                ))}
              </select>
            </label>
            {editable && (
              <>
                <div className="gif-playback-bar">
                  <button
                    type="button"
                    className="button small secondary"
                    disabled={!canPlay}
                    onClick={() => {
                      setPlaybackError('')
                      setPlaying(!playing)
                    }}
                  >
                    {playing ? (
                      <Square size={14} aria-hidden="true" />
                    ) : (
                      <Play size={15} aria-hidden="true" />
                    )}
                    {playing ? '停止预览' : '播放预览'}
                  </button>
                  <span role="status">
                    {validTiming
                      ? '一轮 ' +
                        (timing.reduce((sum, delay) => sum + delay, 0) / 1000).toFixed(2) +
                        ' 秒'
                      : '请检查时长'}
                  </span>
                  {Object.keys(edits).length > 0 && (
                    <button
                      type="button"
                      className="text-button"
                      disabled={disabled || working}
                      onClick={() => {
                        setSpeed(1)
                        setEdits({})
                      }}
                    >
                      重置时长
                    </button>
                  )}
                </div>
                <div className="segmented gif-speed" role="group" aria-label="整张动图速度">
                  {[0.5, 0.75, 1, 1.25, 1.5].map((rate) => (
                    <button
                      key={rate}
                      type="button"
                      disabled={disabled || working || !validTiming}
                      aria-pressed={speed === rate}
                      className={speed === rate ? 'active' : ''}
                      onClick={() => setSpeed(rate)}
                    >
                      {rate === 1 ? '原速' : rate + '×'}
                    </button>
                  ))}
                </div>
                {review.delays.some((duration) => duration === 0 || duration > 10000) && (
                  <p className="field-note">
                    原图中 0 毫秒的帧按 100 毫秒预览，超过 10000 毫秒的按 10000
                    毫秒预览。调整时长后按预览值保存。
                  </p>
                )}
                {playbackError && (
                  <p className="error-box" role="alert">
                    {playbackError}
                  </p>
                )}
              </>
            )}
            {open && playing && canPlay ? (
              <GifPlayback
                timeline={timeline}
                timing={timing}
                offsets={offsets}
                replacement={replacement}
                onError={failPlayback}
              />
            ) : (
              <div className="gif-review-frames gif-neighbors">
                {[previous, frame, next].map((number, index) => (
                  <button
                    key={index}
                    type="button"
                    disabled={working}
                    aria-current={index === 1 ? 'step' : undefined}
                    onClick={() => setFrame(number)}
                  >
                    <span className="position-neighbor checkerboard">
                      <img
                        style={positionStyle(offsets[number])}
                        src={preview(number)}
                        alt=""
                        width={160}
                        height={160}
                      />
                    </span>
                    {['上一帧', '当前帧', '下一帧'][index]} · {number}
                    {(replacement?.frame === number || offsets[number]) && ' *'}
                  </button>
                ))}
              </div>
            )}
            {editable && (
              <fieldset className="gif-frame-editor" disabled={disabled || saving || reading}>
                <legend>编辑第 {frame} 帧</legend>
                <label className="field">
                  时长（毫秒）
                  <input
                    disabled={redrawing}
                    type="number"
                    min={10}
                    max={10000}
                    step={10}
                    value={Number.isNaN(timing[frame - 1]) ? '' : timing[frame - 1]}
                    onChange={(event) => {
                      const duration = event.currentTarget.valueAsNumber
                      setEdits({ ...edits, [frame - 1]: { duration, speed } })
                    }}
                  />
                </label>
                <GifPosition
                  frame={frame}
                  limits={review.offsetLimits?.[frame - 1]}
                  onSelect={selectFrame}
                  previous={previous}
                  next={next}
                  preview={preview}
                  offsets={offsets}
                  locked={replacement?.frame === frame}
                  disabled={working || !!disabled}
                  onChange={(next) => {
                    setPlaying(false)
                    setOffsets(next)
                    setEditError('')
                  }}
                />
                {offsets[frame] && (
                  <p className="field-note">重置当前帧位置或保存后，可替换这一帧。</p>
                )}
                {redraw && !replacement && !offsets[frame] && (
                  <div className="segmented" role="group" aria-label="替换方式">
                    <button
                      type="button"
                      className={!useAI ? 'active' : ''}
                      aria-pressed={!useAI}
                      disabled={working}
                      onClick={() => setUseAI(false)}
                    >
                      <ImagePlus aria-hidden="true" size={15} />
                      本地图片
                    </button>
                    <button
                      type="button"
                      className={useAI ? 'active' : ''}
                      aria-pressed={useAI}
                      disabled={working}
                      onClick={() => setUseAI(true)}
                    >
                      <WandSparkles aria-hidden="true" size={15} />
                      AI 单帧重绘
                    </button>
                  </div>
                )}
                {redraw && useAI && !offsets[frame] && (
                  <div hidden={Boolean(replacement)}>
                    <GifFrameRedraw
                      key={frame}
                      target={redraw}
                      frame={frame}
                      onPreview={(result) => {
                        setEditError('')
                        setReplacement(result)
                      }}
                      onBusy={(active) => {
                        setRedrawing(active)
                        onBusy?.(active)
                      }}
                    />
                  </div>
                )}
                {!useAI && !replacement && !offsets[frame] && (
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
                )}
                {replacement && (
                  <>
                    <div className="gif-review-frames gif-comparison" role="status">
                      <figure>
                        <img
                          className="checkerboard"
                          src={original(replacement.frame)}
                          alt=""
                          width={180}
                          height={180}
                        />
                        <figcaption>第 {replacement.frame} 帧 · 原图</figcaption>
                      </figure>
                      <figure>
                        <img
                          className="checkerboard"
                          src={replacement.dataUrl}
                          alt=""
                          width={180}
                          height={180}
                        />
                        <figcaption>
                          第 {replacement.frame} 帧 · {replacement.redraw ? '重绘预览' : '替换预览'}
                        </figcaption>
                      </figure>
                    </div>
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => {
                        setPlaying(false)
                        setPlaybackError('')
                        setReplacement(undefined)
                      }}
                    >
                      取消替换第 {replacement.frame} 帧
                    </button>
                  </>
                )}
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
                {(timingChanged || replacement || shifted) && (
                  <button
                    type="button"
                    className="button small primary"
                    disabled={redrawing || Boolean(timingChanged && !validTiming)}
                    onClick={() => void save()}
                  >
                    {replacement?.redraw ? (
                      <Check size={15} aria-hidden="true" />
                    ) : (
                      <Save size={15} aria-hidden="true" />
                    )}
                    {saving
                      ? '正在合成…'
                      : replacement?.redraw
                        ? '采用第 ' + replacement.frame + ' 帧并保存新版本'
                        : '保存为新 GIF 版本'}
                  </button>
                )}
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
