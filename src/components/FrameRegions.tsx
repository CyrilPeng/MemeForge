import { useRef, useState, type PointerEvent } from 'react'
import { Check, Plus } from 'lucide-react'
import type { Crop } from '../types'

export type RegionPreview = { dataUrl: string; frameUrl: string }

const size = 240
const fields = [
  ['left', '左缘', 0],
  ['top', '上缘', 0],
  ['width', '宽度', 2],
  ['height', '高度', 2],
] as const

function valid(region: Crop) {
  return (
    fields.every(([key, , min]) => Number.isInteger(region[key]) && region[key] >= min) &&
    region.left + region.width <= size &&
    region.top + region.height <= size
  )
}

function point(event: PointerEvent<HTMLDivElement>) {
  const bounds = event.currentTarget.getBoundingClientRect()
  const pixel = (fraction: number) => Math.min(size, Math.max(0, Math.round(fraction * size)))
  return {
    x: pixel((event.clientX - bounds.left) / bounds.width),
    y: pixel((event.clientY - bounds.top) / bounds.height),
  }
}

export default function FrameRegions({
  source,
  revision,
  disabled,
  onPreview,
  onAccept,
  onCancel,
}: {
  source: string
  revision: number
  disabled: boolean
  onPreview: (regions: Crop[]) => Promise<RegionPreview | undefined>
  onAccept: (regions: Crop[]) => void
  onCancel: () => void
}) {
  const [regions, setRegions] = useState<Crop[]>([{ left: 60, top: 60, width: 120, height: 120 }])
  const [active, setActive] = useState(0)
  const [result, setResult] = useState<RegionPreview & { regions: Crop[]; revision: number }>()
  const preview = result?.regions === regions && result.revision === revision ? result : undefined
  const start = useRef<{ x: number; y: number }>(null)
  const current = regions[active]
  const ready = regions.every(valid)

  function change(next: Crop[], index = active) {
    setResult(undefined)
    setRegions(next)
    setActive(index)
  }
  function update(region: Crop) {
    change(regions.map((item, index) => (index === active ? region : item)))
  }
  async function previewSelected() {
    const images = await onPreview(regions)
    if (images) setResult({ ...images, regions, revision })
  }
  function draw(event: PointerEvent<HTMLDivElement>) {
    if (disabled || !event.currentTarget.hasPointerCapture(event.pointerId) || !start.current)
      return
    const { x, y } = point(event)
    const origin = start.current
    update({
      left: Math.min(x, origin.x, size - 2),
      top: Math.min(y, origin.y, size - 2),
      width: Math.max(2, Math.abs(x - origin.x)),
      height: Math.max(2, Math.abs(y - origin.y)),
    })
  }

  return (
    <section className="frame-regions" aria-label="只采用局部">
      <p>在候选帧上拖动框选，框外保留原稿。可按像素微调，最多选 4 处。</p>
      <div
        className="frame-region-source checkerboard"
        onPointerDown={(event) => {
          if (disabled || !event.isPrimary || event.button !== 0) return
          event.currentTarget.setPointerCapture(event.pointerId)
          start.current = point(event)
        }}
        onPointerMove={draw}
        onPointerUp={draw}
        onLostPointerCapture={() => {
          start.current = null
        }}
      >
        <img src={source} width={size} height={size} draggable={false} alt="可框选的候选帧" />
        {regions.map(
          (region, index) =>
            valid(region) && (
              <span
                key={index}
                aria-hidden="true"
                className={index === active ? 'active' : ''}
                style={{
                  left: (region.left / size) * 100 + '%',
                  top: (region.top / size) * 100 + '%',
                  width: (region.width / size) * 100 + '%',
                  height: (region.height / size) * 100 + '%',
                }}
              />
            ),
        )}
      </div>
      <div className="button-row">
        {regions.length > 1 &&
          regions.map((_, index) => (
            <button
              className="button small secondary"
              aria-pressed={index === active}
              disabled={disabled}
              key={index}
              onClick={() => setActive(index)}
            >
              选区 {index + 1}
            </button>
          ))}
        {regions.length < 4 && (
          <button
            className="text-button"
            disabled={disabled || !ready}
            onClick={() =>
              change(
                [...regions, { left: 40 * regions.length, top: 80, width: 60, height: 60 }],
                regions.length,
              )
            }
          >
            <Plus size={15} aria-hidden="true" />
            添加选区
          </button>
        )}
        {regions.length > 1 && (
          <button
            className="text-button"
            disabled={disabled}
            onClick={() =>
              change(
                regions.filter((_, index) => index !== active),
                Math.max(active - 1, 0),
              )
            }
          >
            删除选区 {active + 1}
          </button>
        )}
      </div>
      <div className="crop-fields">
        {fields.map(([key, label, min]) => (
          <label className="field" key={key}>
            {label}
            <input
              type="number"
              min={min}
              max={min ? size : size - 2}
              step={1}
              inputMode="numeric"
              disabled={disabled}
              value={Number.isNaN(current[key]) ? '' : current[key]}
              onChange={(event) => update({ ...current, [key]: event.target.valueAsNumber })}
            />
          </label>
        ))}
      </div>
      {!ready && <p role="alert">选区须在 240 × 240 像素内，宽高至少为 2 像素，请填写整数。</p>}
      {preview && (
        <div className="candidate-images region-preview">
          <figure>
            <img className="checkerboard" alt="修改后的帧" src={preview.frameUrl} />
            <figcaption>修改后的帧</figcaption>
          </figure>
          <figure>
            <img className="checkerboard" alt="修改后的整段动图" src={preview.dataUrl} />
            <figcaption>整段动图</figcaption>
          </figure>
        </div>
      )}
      <div className="button-row">
        <button className="button secondary" disabled={disabled} onClick={onCancel}>
          取消局部
        </button>
        {preview ? (
          <button
            className="button primary"
            disabled={disabled}
            onClick={() => {
              setResult(undefined)
              onAccept(preview.regions)
            }}
          >
            <Check size={15} aria-hidden="true" />
            确认采用局部
          </button>
        ) : (
          <button
            className="button primary"
            disabled={!ready || disabled}
            onClick={() => void previewSelected()}
          >
            本地预览
          </button>
        )}
      </div>
    </section>
  )
}
