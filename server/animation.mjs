import sharp from 'sharp'
import {
  artworkFingerprint,
  checkMotionPoses,
  encodeGif,
  motionFrames,
  normalizeNativeGif,
  normalizeSticker,
  normalizeStoryboard,
} from './images.mjs'
import { designStickerAnimations, generateImage, generateNativeGif } from './providers.mjs'
import { supportsDrawing, supportsPlanning } from './schemas.mjs'
import { acceptsReferenceImages } from '../shared/image-capabilities.mjs'

export function supportsStoryboard(settings) {
  return supportsDrawing(settings) && acceptsReferenceImages(settings.image)
}

export async function planStickerAnimation({
  settings,
  plan,
  sticker,
  action,
  autoPlan,
  signal,
  onUsage,
}) {
  if (autoPlan) {
    if (!supportsPlanning(settings))
      throw Object.assign(new Error('请在「模型连接」配置 LLM 后使用自动规划。'), { status: 400 })
    const designs = await designStickerAnimations({
      settings,
      plan,
      stickers: [sticker],
      action,
      signal,
      onUsage,
    })
    return designs[sticker.id]
  }
  return {
    start:
      '保持参考图的角色和镜头，按动作描述画出动作发生前的姿势。把即将移动的肢体或道具放在起点。',
    action: `让描述中指定的部位或道具开始变化。动作：${action.trim().slice(0, 276)}`,
    peak: '完成描述中最鲜明的一拍，把肢体或道具画到目标位置，保留指定的表情变化。',
    loop: '让同一肢体或道具回到起手位置。画出收回的过程，最后一帧接近起手姿势。',
  }
}

// A pace hint belongs to the performance, not the identity of the artwork.
// Older and handwritten storyboards still work without a planning request.
export function suiteDuration(sticker, duration) {
  if (duration) return duration
  const { animation, label } = sticker
  const pace = animation?.pace
  if (pace) return { brisk: 800, normal: 1000, gentle: 1400, slow: 1800 }[pace] ?? 1000
  const action = [label, animation?.action, animation?.peak].join(' ')
  if (/晚安|入睡|熟睡|睡着|呼吸|打盹|打呼|沉睡|breath|asleep/i.test(action)) return 1800
  if (/冲刺|飞奔|狂奔|奔跑|赶路|连拍|快速|打颤|发抖|sprint|running/i.test(action)) return 800
  if (/轻抚|慢慢递|缓缓|温柔|拥抱|捧杯|轻轻递|安慰|gentl|slowly/i.test(action)) return 1400
  return 1000
}

export function storyboardDelays({ frames, duration, delay }) {
  if (!duration && frames === 4)
    return [Math.round(delay * 1.7), delay, Math.round(delay * 1.35), delay]

  const ticks = Math.round((duration ?? 1000) / 10)
  const totalWeight = frames + 0.7 + 0.35
  let elapsedWeight = 0
  let previousEnd = 0
  return Array.from({ length: frames }, (_, index) => {
    elapsedWeight += index === 0 ? 1.7 : index === frames / 2 ? 1.35 : 1
    const end = Math.round((elapsedWeight / totalWeight) * ticks)
    const frameDelay = (end - previousEnd) * 10
    previousEnd = end
    return frameDelay
  })
}

export async function renderStickerGif({
  source,
  inset = false,
  options,
  settings,
  signal,
  prompt,
  label,
  caption = '',
  textMode = 'none',
  references = [{ bytes: source }],
  animation,
  onUsage,
  onFrame,
  onStage,
  timing,
  correction,
}) {
  const beats = animation && [animation.start, animation.action, animation.peak, animation.loop]
  if (options.gifMode === 'storyboard') {
    if (!supportsStoryboard(settings)) throw new Error('AI 动作分镜需要配置生图模型及参考图编辑。')
    const directions = beats ?? [
      'Show the initial pose with the expression or prop clearly visible.',
      'Start a specific gesture that expresses the brief. Change a facial feature, limb pose or prop position.',
      'Show the most readable pose or visual outcome of that gesture.',
      'Show the brief settling pose with the changed part returning toward frame one.',
    ]
    const count = options.frames
    const columns = count === 4 ? 2 : 4
    const rows = count / columns
    const framesPerBeat = count / directions.length
    const timeline = Array.from({ length: count }, (_, index) => {
      const beat = Math.floor(index / framesPerBeat)
      const transition = index % framesPerBeat
      const pose =
        transition === 0
          ? directions[beat]
          : `Draw the intermediate pose ${transition}/${framesPerBeat} of the way from ${directions[beat]} toward ${directions[(beat + 1) % directions.length]}. Change the moving part along its path.`
      return `Keyframe ${index + 1} (row ${Math.floor(index / columns) + 1}, column ${(index % columns) + 1}): ${pose}`
    })
    const storyboardPrompt = [
      `Draw one animation keyframe sheet for ONE chat sticker. Exactly ${columns} equal columns and ${rows} equal rows cover the whole canvas edge to edge, with exactly ${count} panels in left-to-right, top-to-bottom order. Keep each full drawing within the middle 76% of its cell; clean pure white or transparent throughout the sheet. No cell borders, text, glyphs or labels.`,
      'Match the character and material style of the first reference. Follow the timing below for the pose even if the reference shows a different phase of the movement. Lock the camera, the apparent size, and the positions of stationary parts. Draw the actual facial, limb, or prop change in each keyframe. Keep hands, prop ownership, colors and outlines consistent. Make neighboring poses continuous, including the transition back to the first pose. Give each frame a distinct pose or expression, and show the intermediate poses rather than duplicating a frame.',
      'The main action must be legible even at thumbnail size without speed lines. Keep both eyes in sync unless the action explicitly calls for a wink. For a blink, show a single continuous close and reopen, never alternating open and shut between adjacent frames. Small movements should visibly deform the moving part while its support stays anchored.',
      'Use the same local coordinates inside every cell for stationary props and planted feet. Crossing to the next row continues the previous pose; never reset the framing or let a stationary object drift across a row. Trace the path of each held object, including the last-to-first transition. If an action consumes, releases or accumulates something, show a repeatable part of the gesture or a visible handoff. No sudden refills, vanished results or teleporting props.',
      `Character and resting composition: ${prompt}`,
      ...timeline,
      ...(correction
        ? [
            `Correction for the entire cycle, including the seam. Override any conflicting pose above. Carry this correction through every affected keyframe: ${correction}`,
          ]
        : []),
      ...(inset
        ? [
            'Reframe each drawing to fix a previously clipped panel. Fit the entire pose and all props inside the central 60% of each cell, even if the reference crops a detail. Show incoming objects and handing paws as small, complete shapes floating beside the character. Keep a continuous empty margin around each panel.',
          ]
        : []),
    ].join('\n')
    const reference =
      caption && textMode === 'caption'
        ? await sharp(source).extract({ left: 0, top: 0, width: 240, height: 200 }).png().toBuffer()
        : source
    await onStage?.('drawing')
    const sheet = await generateImage({
      settings,
      signal,
      prompt: storyboardPrompt,
      references: [{ bytes: reference }, ...references.slice(1)],
      label,
      onUsage,
    })
    await onStage?.('encoding')
    const { frames, sheet: storyboard } = await normalizeStoryboard(sheet, caption, textMode, {
      count,
      columns,
    })
    return {
      buffer: await encodeGif(frames, timing?.delays ?? storyboardDelays(options), {
        loop: timing?.loop,
      }),
      frames: frames.length,
      storyboard,
    }
  }
  if (options.gifMode === 'motion') {
    await onStage?.('encoding')
    const frames = await motionFrames(source, options.frames, options.motion)
    return { buffer: await encodeGif(frames, options.delay), frames: frames.length }
  }
  if (options.gifMode === 'native') {
    await onStage?.('drawing')
    const native = await generateNativeGif({
      settings,
      prompt: `${prompt} Make a smooth seamless looping animation.${beats ? ` Four action beats in order: ${beats.join(' / ')}` : ''}`,
      reference: { bytes: source },
      frames: options.frames,
      delay: options.delay,
      signal,
      label,
      onUsage,
    })
    await onStage?.('encoding')
    return normalizeNativeGif(native, caption, textMode)
  }
  if (!acceptsReferenceImages(settings.image))
    throw new Error('AI 逐帧需要参考图编辑，请在模型连接中开启编辑。')
  await onStage?.('drawing')
  const frames = []
  for (let index = 0; index < options.frames; index++) {
    signal?.throwIfAborted()
    await onFrame?.(index + 1)
    const artwork = await generateImage({
      settings,
      signal,
      label: `${label} 第${index + 1}帧`,
      references,
      onUsage,
      prompt: `${prompt} Animation frame ${index + 1} of ${options.frames}, cyclic phase ${(index / options.frames).toFixed(3)}. ${beats ? `Draw this action beat: ${beats[Math.floor((index / options.frames) * beats.length)]}.` : ''} Keep the same canvas, scale, camera and character identity. Vary the pose smoothly so the last and first frames connect. One frame with no text, no borders and no contact sheet.`,
    })
    frames.push(await normalizeSticker(artwork, caption, textMode, { trim: false }))
  }
  await onStage?.('encoding')
  checkMotionPoses(await Promise.all(frames.map(artworkFingerprint)))
  return { buffer: await encodeGif(frames, options.delay), frames: frames.length }
}
