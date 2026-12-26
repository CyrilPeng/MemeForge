import { ANIMATION_BEATS } from './constants'
import type { AnimationDesign } from './types'

type Beat = (typeof ANIMATION_BEATS)[number][0]
type BeatEdits = Partial<Record<Beat, { base: string; value: string }>>
export type StoryboardEdits = Record<string, BeatEdits>

// Keep the value the user started editing, not a snapshot of the entire sticker.
// Untouched beats can then follow changes made in another window.
export function recordDesign(
  edits: BeatEdits = {},
  source: AnimationDesign,
  design: AnimationDesign,
) {
  const next: BeatEdits = {}
  for (const [key] of ANIMATION_BEATS) {
    if (design[key] !== source[key])
      next[key] = { base: edits[key]?.base ?? source[key], value: design[key] }
  }
  return next
}

export function fillMissingBeats(
  edits: StoryboardEdits,
  generated: Record<string, AnimationDesign>,
  sources = generated,
) {
  const next = { ...edits }
  for (const [id, draft] of Object.entries(generated)) {
    const design = { ...draft }
    for (const [key] of ANIMATION_BEATS) {
      const value = edits[id]?.[key]?.value
      if (value?.trim()) design[key] = value
    }
    // Compare hand edits with the returned draft. A later change in another
    // window must still be visible as a conflict when the project reloads.
    next[id] = recordDesign({}, sources[id], design)
  }
  return next
}

export function readDesign(source: AnimationDesign, edits: BeatEdits = {}) {
  const design = { ...source }
  const conflicts: { key: Beat; label: string; saved: string; mine: string }[] = []
  for (const [key, label] of ANIMATION_BEATS) {
    const edit = edits[key]
    if (!edit) continue
    design[key] = edit.value
    if (source[key] !== edit.base && source[key] !== edit.value)
      conflicts.push({ key, label, saved: source[key], mine: edit.value })
  }
  return { design, conflicts }
}
