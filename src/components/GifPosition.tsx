import { useState } from 'react'
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp } from 'lucide-react'
import type { FrameOffset, OffsetLimits } from '../types'
import './GifPosition.css'

const fallbackLimits = { left: 24, right: 24, up: 24, down: 24 }
const directions = [
  { name: '向左', x: -1, y: 0, Icon: ArrowLeft },
  { name: '向上', x: 0, y: -1, Icon: ArrowUp },
  { name: '向下', x: 0, y: 1, Icon: ArrowDown },
  { name: '向右', x: 1, y: 0, Icon: ArrowRight },
]

export function positionStyle(offset?: FrameOffset) {
  if (!offset) return
  return {
    transform: 'translate(' + (offset.x / 240) * 100 + '%, ' + (offset.y / 240) * 100 + '%)',
  }
}

export default function GifPosition({
  frame,
  limits = fallbackLimits,
  onSelect,
  previous,
  next,
  preview,
  offsets,
  locked,
  disabled,
  onChange,
}: {
  frame: number
  limits?: OffsetLimits
  onSelect: (frame: number) => void
  previous: number
  next: number
  preview: (number: number) => string
  offsets: Record<number, FrameOffset>
  locked: boolean
  disabled: boolean
  onChange: (value: Record<number, FrameOffset>) => void
}) {
  const [reference, setReference] = useState<'prev' | 'next' | 'off'>('prev')
  const ref = reference === 'prev' ? previous : next
  const { x, y } = offsets[frame] ?? { x: 0, y: 0 }
  const { left, right, up, down } = limits
  const fixed = !(left || right || up || down)
  const count = Object.keys(offsets).length
  function update(x: number, y: number) {
    const positions = { ...offsets }
    if (x || y) positions[frame] = { x, y }
    else delete positions[frame]
    onChange(positions)
  }
  return (
    <details className="gif-position">
      <summary>位置微调{count > 0 && <span>已调整 {count} 帧</span>}</summary>
      <div className="position-nav">
        <button
          className="text-button"
          type="button"
          disabled={disabled}
          onClick={() => onSelect(previous)}
        >
          上一帧
        </button>
        <strong>第 {frame} 帧</strong>
        <button
          className="text-button"
          type="button"
          disabled={disabled}
          onClick={() => onSelect(next)}
        >
          下一帧
        </button>
      </div>
      {locked ? (
        <p className="field-note">
          第 {frame} 帧已有替换图，请先取消替换，或保存为新版本后调整位置。
        </p>
      ) : (
        <>
          <div className="position-guide">
            <label>
              叠影参考
              <select
                aria-label="叠影参考"
                value={reference}
                disabled={disabled}
                onChange={(e) => setReference(e.target.value as typeof reference)}
              >
                <option value="prev">上一帧 · {previous}</option>
                <option value="next">下一帧 · {next}</option>
                <option value="off">关闭叠影</option>
              </select>
            </label>
            <div className="position-stage checkerboard">
              <img
                src={preview(frame)}
                width={240}
                height={240}
                alt={'第 ' + frame + ' 帧位置预览'}
                style={positionStyle(offsets[frame])}
              />
              {reference !== 'off' && (
                <img
                  className="position-ghost"
                  src={preview(ref)}
                  alt=""
                  width={240}
                  height={240}
                  style={positionStyle(offsets[ref])}
                />
              )}
            </div>
          </div>
          <div className="position-arrows" role="group" aria-label="逐像素移动">
            {directions.map(({ name, Icon, x: dx, y: dy }) => (
              <button
                key={name}
                type="button"
                className="button secondary small"
                aria-label={name + '移动 1 像素'}
                title={name + '移动 1 像素'}
                onClick={() => update(x + dx, y + dy)}
                disabled={
                  disabled || x + dx < -left || x + dx > right || y + dy < -up || y + dy > down
                }
              >
                <Icon size={16} aria-hidden="true" />
              </button>
            ))}
          </div>
          {(['x', 'y'] as const).map((axis) => {
            const value = axis === 'x' ? x : y
            const name = axis === 'x' ? '水平' : '垂直'
            const min = axis === 'x' ? -left : -up
            const max = axis === 'x' ? right : down
            return (
              <label className="position-axis" key={axis}>
                {name}
                <input
                  type="range"
                  min={min}
                  max={max}
                  step={1}
                  value={value}
                  aria-label={name + '位移'}
                  aria-valuetext={value + ' 像素'}
                  disabled={disabled || min === max}
                  onChange={(e) => {
                    const v = e.currentTarget.valueAsNumber
                    update(axis === 'x' ? v : x, axis === 'y' ? v : y)
                  }}
                />
                <output>
                  {value > 0 ? '+' : ''}
                  {value} px
                </output>
              </label>
            )
          })}
          <p className="field-note">
            {fixed
              ? '这一帧四边都没有透明留白，无法移动。'
              : '对照淡色叠影移动当前帧。向右、向下为正值，可移动范围取决于四边留白。'}
          </p>
        </>
      )}
      {count > 0 && (
        <div className="position-reset">
          {offsets[frame] && (
            <button
              type="button"
              className="text-button"
              disabled={disabled}
              onClick={() => update(0, 0)}
            >
              重置当前帧位置
            </button>
          )}
          {(count > 1 || !offsets[frame]) && (
            <button
              type="button"
              className="text-button"
              disabled={disabled}
              onClick={() => onChange({})}
            >
              重置全部位置
            </button>
          )}
        </div>
      )}
    </details>
  )
}
