import { ANIMATION_BEATS } from '../constants'
import type { AnimationDesign, StickerPlan } from '../types'

export const emptyDesign: AnimationDesign = { start: '', action: '', peak: '', loop: '' }

export function isCompleteDesign(design?: AnimationDesign) {
  const beats = ANIMATION_BEATS.map(([key]) => design?.[key].trim() || '')
  return beats.every((beat) => beat.length >= 2) && new Set(beats).size === ANIMATION_BEATS.length
}

export function AnimationFields({
  design,
  disabled,
  onChange,
}: {
  design: AnimationDesign
  disabled: boolean
  onChange: (design: AnimationDesign) => void
}) {
  return ANIMATION_BEATS.map(([key, label]) => (
    <label className="field" key={key}>
      {label}
      <textarea
        value={design[key]}
        maxLength={300}
        rows={2}
        disabled={disabled}
        onChange={(event) => onChange({ ...design, [key]: event.target.value })}
      />
    </label>
  ))
}

export default function AnimationDesigns({
  targets,
  designs,
  disabled,
  onChange,
}: {
  targets: StickerPlan[]
  designs: Record<string, AnimationDesign>
  disabled: boolean
  onChange: (id: string, design: AnimationDesign) => void
}) {
  return (
    <div className="animation-design-list">
      {targets.map((item) => {
        const design = designs[item.id] ?? emptyDesign
        return (
          <details
            className="animation-design"
            key={item.id}
            open={targets.length === 1 || undefined}
          >
            <summary>
              <span>
                {item.id} · {item.label}
              </span>
              <small>{isCompleteDesign(design) ? design.action : '待设计动作'}</small>
            </summary>
            <AnimationFields
              design={design}
              disabled={disabled}
              onChange={(value) => onChange(item.id, value)}
            />
          </details>
        )
      })}
    </div>
  )
}
