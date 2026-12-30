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

  // A custom count only applies once the user finishes typing, so an intermediate
  // keystroke can never shrink the manifest on its own.
  function commit() {
    const next = input.trim() === '' || !Number.isInteger(parsed) ? value : normalize(parsed)
    setInput(String(next))
    if (next !== value) onChange(next)
  }

  return (
    <div className="sticker-count-picker">
      <div className="segmented" role="group" aria-label="表情数量">
        {STICKER_COUNT_PRESETS.map((count) => (
          <button
            key={count}
            type="button"
            className={value === count ? 'active' : ''}
            aria-pressed={value === count}
            onClick={() => onChange(count)}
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
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              commit()
            }
          }}
          onBlur={() => {
            setFocused(false)
            commit()
          }}
        />
        <small>
          {STICKER_COUNT_MIN}–{STICKER_COUNT_MAX} 张
        </small>
      </label>
    </div>
  )
}
