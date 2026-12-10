import { useEffect, useState } from 'react'
import { LoaderCircle } from 'lucide-react'
import { api, ApiError, fileBlob } from '../api'
import type { CaptionSettings } from '../../shared/sticker-download.mjs'

type LocalFont = { id: string; label: string; family: string }

function CaptionFontField({ font, onChange }: { font: string; onChange: (font: string) => void }) {
  const [fonts, setFonts] = useState<LocalFont[]>()
  const [search, setSearch] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    void api<LocalFont[]>('/fonts', { signal: controller.signal })
      .then((list) => {
        if (!controller.signal.aborted) setFonts(list)
      })
      .catch(() => {
        if (!controller.signal.aborted) setFonts([])
      })
    return () => controller.abort()
  }, [])

  const selected = font
  const filter = search.trim().toLocaleLowerCase()
  const matches = fonts?.filter(({ label, family }) =>
    `${label} ${family}`.toLocaleLowerCase().includes(filter),
  )
  const active = fonts?.find(({ id }) => id === selected)
  const visible =
    active && !matches?.some(({ id }) => id === selected) ? [active, ...(matches ?? [])] : matches
  const missing = selected.startsWith('local-') && !active
  return (
    <div className="caption-font-picker">
      <label className="field">
        字体
        <select
          aria-label="字体"
          value={selected}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="system">系统默认</option>
          {selected === 'sans' && <option value="sans">黑体（旧设置）</option>}
          {selected === 'serif' && <option value="serif">宋体（旧设置）</option>}
          {missing && (
            <option value={selected} disabled>
              {fonts ? '已选字体不可用' : '正在查找已选字体…'}
            </option>
          )}
          {visible?.map(({ id, label }) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {!!fonts?.length && (
        <label className="field">
          搜索本机字体
          <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} />
        </label>
      )}
      {!fonts && (
        <div className="field-note" role="status">
          正在读取本机字体…
        </div>
      )}
      {fonts && missing && (
        <div className="field-note" role="status">
          暂时使用系统默认字体。
        </div>
      )}
      {fonts?.length === 0 && !missing && (
        <div className="field-note" role="status">
          暂未读到本机字体列表。
        </div>
      )}
      {!!filter && matches?.length === 0 && (
        <div className="field-note" role="status">
          没有匹配的字体。
        </div>
      )}
    </div>
  )
}

export function CaptionFields({
  value,
  onChange,
  disabled,
  showSwitch = true,
}: {
  value: CaptionSettings
  onChange: (settings: CaptionSettings) => void
  disabled?: boolean
  showSwitch?: boolean
}) {
  return (
    <fieldset className="caption-options" aria-label="字幕样式" disabled={disabled}>
      {showSwitch && (
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={value.enabled}
            onChange={(event) => onChange({ ...value, enabled: event.target.checked })}
          />
          嵌入画面字幕
        </label>
      )}
      {value.enabled && (
        <div className="caption-style-grid">
          <CaptionFontField font={value.font} onChange={(font) => onChange({ ...value, font })} />
          <label className="field">
            位置
            <select
              aria-label="位置"
              value={value.position}
              onChange={(event) =>
                onChange({ ...value, position: event.target.value as CaptionSettings['position'] })
              }
            >
              <option value="bottom">画面下方</option>
              <option value="top">画面上方</option>
            </select>
          </label>
          <label className="field">
            字号 <span className="field-counter">{value.size} px</span>
            <input
              type="range"
              aria-label="字号"
              aria-valuetext={`${value.size} 像素`}
              min={16}
              max={40}
              step={1}
              value={value.size}
              onChange={(event) => onChange({ ...value, size: event.target.valueAsNumber })}
            />
          </label>
          <label className="field">
            白色描边
            <select
              aria-label="白色描边"
              value={value.outline}
              onChange={(event) => onChange({ ...value, outline: Number(event.target.value) })}
            >
              <option value={0}>关闭</option>
              {[1, 2, 3, 4].map((width) => (
                <option key={width} value={width}>
                  {width} px
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
    </fieldset>
  )
}

export function StickerDownloadPreview({
  url,
  label,
  animated,
  onOutdated,
}: {
  url: string
  label: string
  animated: boolean
  onOutdated?: () => void
}) {
  const [playing, setPlaying] = useState(
    () => !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  )
  const [result, setResult] = useState<{ request: string; image?: string; error?: string }>()
  const request = url + '&preview=true' + (animated && !playing ? '&still=true' : '')
  useEffect(() => {
    const controller = new AbortController()
    let image: string | undefined
    const timer = window.setTimeout(() => {
      void fileBlob(request, controller.signal)
        .then((blob) => {
          if (controller.signal.aborted) return
          image = URL.createObjectURL(blob)
          setResult({ request, image })
        })
        .catch((error: Error) => {
          if (controller.signal.aborted) return
          setResult({ request, error: error.message })
          if (error instanceof ApiError && error.status === 412) onOutdated?.()
        })
    }, 240)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
      if (image) URL.revokeObjectURL(image)
    }
  }, [request, onOutdated])
  const current = result?.request === request ? result : undefined
  return (
    <div className="sticker-download-preview">
      <div className="checkerboard" aria-busy={!current}>
        {current?.image ? (
          <img src={current.image} alt={`${label}的下载预览`} width={144} height={144} />
        ) : current?.error ? (
          <p role="alert">{current.error}</p>
        ) : (
          <span role="status">
            <LoaderCircle aria-hidden="true" className="spin" size={16} /> 正在合成预览…
          </span>
        )}
      </div>
      {animated && (
        <button className="text-button" type="button" onClick={() => setPlaying(!playing)}>
          {playing ? '暂停预览' : '播放预览'}
        </button>
      )}
    </div>
  )
}
