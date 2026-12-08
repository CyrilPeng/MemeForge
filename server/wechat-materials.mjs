import { createHash } from 'node:crypto'
import sharp from 'sharp'
import { composeMaterial } from './images.mjs'

const DIRECTIONS = {
  banner:
    'Draw one full-bleed 15:8 landscape illustration for the album detail banner. Use a bright, colorful, opaque setting with a clear visual story drawn from the sticker actions: show the main character doing something with a couple of relevant props and a foreground and background. Avoid white backgrounds and transparent areas. Keep the important action within the central horizontal band and leave room at the edges for a 15:8 crop. Maintain natural character proportions.',
  cover:
    'Create a centered front-facing half-body portrait of one character. Show the full head, chest, and empty paws resting at the sides. Integrate exactly one readable album cue as headwear, a collar, or a costume detail. Keep a single isolated character silhouette. No scenery, handheld objects, extra figures, or detached marks. Use a transparent background, smooth antialiased edges, a small even margin, and no white outline or shadow.',
  icon: 'Draw a large front-facing character head, recognizable at 50 × 50 pixels. Integrate one bold, simple album motif into the head silhouette. Keep the facial markings and full outline from ears to chin. The isolated head is the only visible shape. Use transparent background, a small even margin and antialiased edges. Omit the neck, torso, paws, tail, floating props, motion marks, border, white outline and shadow.',
  'thanks-guide':
    'Draw one full-bleed 750:560 appreciation guide illustration. Stage a welcoming invitation from the exact sticker character to the viewer. Give the character a readable gesture such as reaching out or offering an album-themed prop. Build a wider composition around that interaction. Keep the entire character and the important props inside the middle 70% of the canvas height so a landscape crop preserves the gesture. Use an opaque, lightly textured background in the album palette.',
  thanks:
    'Draw one full-bleed square appreciation thank-you illustration. Show the exact sticker character expressing gratitude through a distinct pose, such as a little bow, a hug or holding a handmade heart. Use a closer, quieter composition with the full gesture visible and a seasonal detail from the sticker album. Use an opaque, lightly textured background in the album palette.',
}

export function wechatMaterialReference(project, plan, id) {
  const priority =
    id === 'thanks'
      ? /谢|感恩|感激|比心|抱抱/u
      : id === 'thanks-guide'
        ? /给你|来呀|欢迎|等你|请|一起/u
        : undefined
  const available = plan.stickers.filter(
    ({ id }) => project.stickers[id]?.png && !project.stickers[id].stale,
  )
  const item = (priority && available.find(({ label }) => priority.test(label))) || available[0]
  return item && { item, asset: project.stickers[item.id].png }
}

export function wechatMaterialPrompt(plan, spec, note, reference) {
  const appreciation = !spec.wechat.required
  const compact = spec.id === 'cover' || spec.id === 'icon'
  const actions = plan.stickers
    .slice(0, 6)
    .map(({ label, prompt }) => `${label}: ${prompt.slice(0, 150)}`)
    .join(' / ')
  return [
    DIRECTIONS[spec.id],
    `Album theme to show visually: ${plan.name}. ${plan.introduction}`,
    `Character identity: ${plan.character}. Style: ${plan.style}. Keep the reference character recognizable and give this album its own composition and expression.`,
    compact
      ? `Album sticker labels for theme and expression: ${plan.stickers
          .slice(0, 6)
          .map(({ label }) => label)
          .join(' / ')}`
      : `Album sticker actions and visual cues: ${actions}`,
    reference &&
      (compact
        ? `Use the first reference for identity and pose. The second reference is from “${reference.label}” and supplies the palette and drawing texture. Leave out its scenery, objects, decorations, and motion symbols.`
        : `Use the first reference for character identity. Use the second reference, the completed sticker “${reference.label}”, for this album’s palette, recognizable details and expression. Adapt the pose and crop to the requested format.`),
    compact &&
      'Make the album theme visible through one feature worn by the character. Keep all other pixels transparent outside the single character silhouette.',
    appreciation &&
      'Match the completed sticker reference in character proportions, outline, surface texture and palette. Keep every prop and detail within the existing sticker theme. Use only the established character and relevant seasonal motifs. Omit unrelated mascots, logos, coins, currency, payment imagery, QR codes, menus and web or app overlays.',
    note && `Additional direction: ${note}`,
    spec.id === 'icon' &&
      'The first reference may show a cropped face. Redraw it as a full floating head with a curved chin and keep the album cue readable at chat size.',
    'The requested framing and background take priority over the general character description and visual style. Return only the single finished illustration. Do not render any text, letters, numbers, watermarks, grids, or mockups.',
  ]
    .filter(Boolean)
    .join('\n')
}

export async function wechatIconReference(portrait) {
  const { data, info } = await sharp(portrait)
    .trim({ threshold: 5 })
    .png()
    .toBuffer({ resolveWithObject: true })
  return sharp(data)
    .extract({ top: 0, left: 0, width: info.width, height: Math.ceil(info.height * 0.56) })
    .png()
    .toBuffer()
}

export function wechatPalette(projectId) {
  const hue = createHash('sha256').update(projectId).digest().readUInt16BE() % 360
  return [
    `hsl(${hue}, 75%, 72%)`,
    `hsl(${(hue + 32) % 360}, 61%, 46%)`,
    `hsl(${(hue + 155) % 360}, 72%, 79%)`,
  ]
}

export async function composeLocalWechatMaterial(source, spec, { textOnly, palette }) {
  if (textOnly && spec.id === 'icon') {
    const bubble = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="50" height="50"><path d="M25 5c12 0 21 7 21 17s-9 17-21 17c-2 0-4-.2-6-.8L9 44l2-9A15 15 0 0 1 4 22C4 12 13 5 25 5Z" fill="${palette[1]}"/><circle cx="15" cy="22" r="2.3" fill="white"/><circle cx="25" cy="22" r="2.3" fill="white"/><circle cx="35" cy="22" r="2.3" fill="white"/></svg>`,
    )
    return sharp(bubble).png().toBuffer()
  }
  if (textOnly && spec.id === 'cover')
    source = await sharp(source).tint(palette[1]).png().toBuffer()
  return composeMaterial(source, spec, { textOnly, palette, artOnly: !spec.wechat.required })
}
