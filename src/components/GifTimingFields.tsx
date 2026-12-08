const frameOptions = [4, 6, 8, 12, 16]

export default function GifTimingFields({
  storyboard,
  frames,
  duration,
  delay,
  disabled = false,
  onChange,
}: {
  storyboard: boolean
  frames: number
  duration: number
  delay: number
  disabled?: boolean
  onChange: (value: { frames?: number; duration?: number; delay?: number }) => void
}) {
  return (
    <div className="form-row">
      <label className="field">
        动画帧数
        <select
          disabled={disabled}
          value={frames}
          onChange={(event) => onChange({ frames: Number(event.target.value) })}
        >
          {frameOptions
            .filter((count) => !storyboard || count % 4 === 0)
            .map((count) => (
              <option key={count} value={count}>
                {count} 帧
              </option>
            ))}
        </select>
      </label>
      <label className="field">
        {storyboard ? '循环总时长' : '每帧时长'}
        <select
          disabled={disabled}
          value={storyboard ? duration : delay}
          onChange={(event) => {
            const value = Number(event.target.value)
            onChange(storyboard ? { duration: value } : { delay: value })
          }}
        >
          {(storyboard ? [800, 1000, 1200, 1600, 2000] : [80, 100, 150, 200, 300]).map((value) => (
            <option key={value} value={value}>
              {storyboard ? `${value / 1000} 秒` : `${value} 毫秒`}
            </option>
          ))}
        </select>
      </label>
    </div>
  )
}
