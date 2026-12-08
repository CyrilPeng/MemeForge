import { memo } from 'react'
import { Check, Clapperboard, ImagePlus, LoaderCircle, RotateCcw } from 'lucide-react'

type StickerCardProps = {
  id: string
  label: string
  index: number
  previewUrl?: string
  hasPng: boolean
  isGif: boolean
  frames?: number
  stale: boolean
  qualityIssue?: string
  generating?: string
  selected: boolean
  multiSelect: boolean
  background: string
  canRedraw: boolean
  busy: boolean
  onOpen: (id: string) => void
  onToggle: (id: string) => void
  onRedraw: (id: string) => void
}

function StickerCard({
  id,
  label,
  index,
  previewUrl,
  hasPng,
  isGif,
  frames,
  stale,
  qualityIssue,
  generating,
  selected,
  multiSelect,
  background,
  canRedraw,
  busy,
  onOpen,
  onToggle,
  onRedraw,
}: StickerCardProps) {
  return (
    <article className={`sticker-card ${selected ? 'selected' : ''} ${stale ? 'stale' : ''}`}>
      <button
        className={`sticker-preview preview-${background} mood-${index % 4}`}
        aria-label={`${id} ${label}${multiSelect ? (selected ? '，已选择' : '，选择') : '，查看详情'}`}
        aria-pressed={multiSelect ? selected : undefined}
        onClick={() => (multiSelect ? onToggle(id) : onOpen(id))}
      >
        <span className="sticker-number">{id}</span>
        {isGif && (
          <span className="gif-badge">
            <Clapperboard aria-hidden="true" size={10} />
            GIF
          </span>
        )}
        {multiSelect && (
          <span className={`selection-check ${selected ? 'checked' : ''}`}>
            {selected && <Check aria-hidden="true" size={13} />}
          </span>
        )}
        {previewUrl ? (
          <img
            src={previewUrl}
            width={240}
            height={240}
            alt={label}
            loading={index > 7 ? 'lazy' : 'eager'}
          />
        ) : (
          <div className="sticker-empty">
            <ImagePlus aria-hidden="true" size={31} strokeWidth={1.2} />
            <small>{generating ?? '等一个小表情'}</small>
          </div>
        )}
        {qualityIssue ? (
          <span className="stale-tag">待检查</span>
        ) : (
          stale && <span className="stale-tag">需要重绘</span>
        )}
        {generating && (
          <span className="generating-overlay">
            <LoaderCircle aria-hidden="true" className="spin" size={23} />
            <small>{generating}</small>
          </span>
        )}
      </button>
      <div className="sticker-card-bottom">
        <strong>{label}</strong>
        <span>{isGif ? `${frames || 8} 帧动图` : hasPng ? 'PNG' : '待生成'}</span>
        <button
          className="icon-button"
          aria-label={`重绘${label}`}
          disabled={busy || !canRedraw}
          onClick={() => onRedraw(id)}
        >
          <RotateCcw aria-hidden="true" size={14} />
        </button>
      </div>
    </article>
  )
}

export default memo(StickerCard)
