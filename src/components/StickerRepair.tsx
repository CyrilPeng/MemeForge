import { useState } from 'react'
import { Crop as CropIcon, Upload } from 'lucide-react'
import { readImageFile } from '../api'
import type { Crop, RepairSource, StickerRepair as Repair } from '../types'

const cropFields = [
  ['left', '左缘'],
  ['top', '上缘'],
  ['width', '宽度'],
  ['height', '高度'],
] as const

export default function StickerRepair({
  source,
  applied,
  disabled,
  onSubmit,
}: {
  source?: RepairSource
  applied?: RepairSource
  disabled: boolean
  onSubmit: (repair: Repair) => Promise<void>
}) {
  const [crop, setCrop] = useState<Crop>(source?.crop ?? { left: 0, top: 0, width: 1, height: 1 })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const unchanged =
    applied &&
    applied.asset.id === source?.asset.id &&
    cropFields.every(([key]) => crop[key] === applied.crop[key])
  const valid =
    crop.width > 0 &&
    crop.height > 0 &&
    crop.left + crop.width <= 1.000001 &&
    crop.top + crop.height <= 1.000001
  async function submit(repair: () => Promise<Repair>) {
    setBusy(true)
    setError('')
    try {
      await onSubmit(await repair())
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <details className="sticker-repair">
      <summary>
        <CropIcon aria-hidden="true" size={16} />
        裁切或替换图片
      </summary>
      {source && (
        <div className="repair-crop">
          <div className="crop-source checkerboard">
            <img
              src={source.asset.url}
              width={source.asset.width}
              height={source.asset.height}
              alt="带裁切范围的表情原图"
            />
            <span
              aria-hidden="true"
              className="crop-rectangle"
              style={{
                left: crop.left * 100 + '%',
                top: crop.top * 100 + '%',
                width: crop.width * 100 + '%',
                height: crop.height * 100 + '%',
              }}
            />
          </div>
          <div className="crop-fields">
            {cropFields.map(([key, label]) => (
              <label key={key} className="field">
                {label}（%）
                <input
                  type="number"
                  min={0}
                  max={100}
                  step="0.1"
                  disabled={disabled || busy}
                  value={Number((crop[key] * 100).toFixed(2))}
                  onChange={(event) => {
                    const percent = Math.min(100, Math.max(0, Number(event.target.value)))
                    setCrop({ ...crop, [key]: percent / 100 })
                  }}
                />
              </label>
            ))}
          </div>
          {!valid && (
            <p className="field-note error-text">裁切范围要在原图内，并保留宽度和高度。</p>
          )}
          <div className="repair-actions">
            <button
              className="button small secondary"
              disabled={disabled || busy}
              onClick={() => setCrop(source.crop)}
            >
              恢复原裁框
            </button>
            <button
              className="button small secondary"
              disabled={disabled || busy || !valid || unchanged}
              onClick={() =>
                void submit(async () => ({ type: 'crop', sourceId: source.asset.id, crop }))
              }
            >
              应用裁切
            </button>
          </div>
        </div>
      )}
      <label className="field repair-upload">
        <span>
          <Upload aria-hidden="true" size={15} />
          上传新图片替换
        </span>
        <input
          type="file"
          disabled={disabled || busy}
          accept="image/png,image/jpeg,image/webp"
          onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file)
              void submit(async () => ({ type: 'upload', dataUrl: await readImageFile(file) }))
          }}
        />
      </label>
      {busy && (
        <p className="field-note" role="status">
          正在检查并保存图片…
        </p>
      )}
      {error && (
        <p className="error-box" role="alert">
          {error}
        </p>
      )}
    </details>
  )
}
