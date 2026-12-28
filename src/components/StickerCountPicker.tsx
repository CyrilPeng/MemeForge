import { useEffect, useState } from 'react'
import { STICKER_COUNT_MAX, STICKER_COUNT_MIN, STICKER_COUNT_PRESETS } from '../constants'

type Props = {
  value: number
  onChange: (value: number) => void
}

function normalize(value: number) {
  return Math.min(STICKER_COUNT_MAX, Math.max(STICKER_COUNT_MIN, Math.round(value)))
}

export default function StickerCountPicker({ value, onChange }: Props) {
  const [input, setInput] = useState(String(value))
  const [focused, setFocused] = useState(false)

  useEffect(() => {
    if (!focused) setInput(String(value))
  }, [focused, value])

  const parsed = Number(input)
  const valid =
    Number.isInteger(parsed) && parsed >= STICKER_COUNT_MIN && parsed <= STICKER_COUNT_MAX
  const custom = !STICKER_COUNT_PRESETS.includes(value as (typeof STICKER_COUNT_PRESETS)[number])

  return (
    <div className="sticker-count-picker">
      <div className="segmented" role="group" aria-label="表情数量">
        {STICKER_COUNT_PRESETS.map((count) => (
          <button
            key={count}
            type="button"
            className={value === count ? 'active' : ''}
            aria-pressed={value === count}
            onClick={() => {
              setInput(String(count))
              onChange(count)
            }}
          >
            {count === 9 ? '9 张 · 九宫格' : String(count) + ' 张'}
          </button>
        ))}
      </div>
      <label className={'custom-count-field' + (custom ? ' active' : '')}>
        <span>自定义</span>
        <input
          type="number"
          min={STICKER_COUNT_MIN}
          max={STICKER_COUNT_MAX}
          step={1}
          inputMode="numeric"
          value={input}
          aria-label={'自定义表情数量，' + STICKER_COUNT_MIN + ' 到 ' + STICKER_COUNT_MAX + ' 张'}
          aria-invalid={focused && input !== '' && !valid}
          onFocus={() => setFocused(true)}
          onChange={(event) => {
            const next = event.target.value
            setInput(next)
            const nextValue = Number(next)
            if (
              Number.isInteger(nextValue) &&
              nextValue >= STICKER_COUNT_MIN &&
              nextValue <= STICKER_COUNT_MAX
            )
              onChange(nextValue)
          }}
          onBlur={() => {
            setFocused(false)
            if (!valid) {
              const fallback = Number.isInteger(parsed) ? normalize(parsed) : value
              setInput(String(fallback))
              onChange(fallback)
            }
          }}
        />
        <small>
          {STICKER_COUNT_MIN}–{STICKER_COUNT_MAX} 张
        </small>
      </label>
    </div>
  )
}
