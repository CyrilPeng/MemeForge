import sharp from 'sharp'
import { dogSvg } from '../shared/sticker-illustration.mjs'
import { defaultPlan, MATERIAL_SPECS } from '../server/specs.mjs'
import {
  checkImage,
  composeMaterial,
  encodeGif,
  motionFrames,
  normalizePortrait,
} from '../server/images.mjs'
import { materialSignature, rememberMaterial } from '../server/versions.mjs'
import { wechatPalette } from '../server/wechat-materials.mjs'
import { saveStaticSticker } from '../server/sticker-assets.mjs'

export function storyboardSheet(frames) {
  const cells = Array.from(
    { length: frames },
    (_, i) =>
      `<g transform="translate(${(i % 4) * 120} ${Math.floor(i / 4) * 120})"><circle cx="60" cy="69" r="29" fill="#efaf80"/><circle cx="${26 + i * 4}" cy="${35 - i}" r="9" fill="#762912"/></g>`,
  )
  return sharp(
    Buffer.from(
      `<svg width="480" height="${30 * frames}"><rect width="100%" height="100%" fill="white"/>${cells.join('')}</svg>`,
    ),
  )
    .png()
    .toBuffer()
}

export function characterPlan(count = 8) {
  return {
    ...defaultPlan(count),
    name: '摸鱼小柴的打工日常',
    character: '一只圆滚滚的金黄色柴犬，奶油白的脸颊和肚子，小小的三角耳，戴着薄荷绿的围巾。',
    introduction: '圆滚滚的摸鱼小柴，替你说出每一个打工人的心声。',
  }
}

export async function seedLegacyProject(store, { wechat = false } = {}) {
  const project = await store.createProject()
  project.plan = { ...characterPlan(16), wechatName: '摸鱼小柴' }
  project.isSample = true
  const portraitBytes = await normalizePortrait(Buffer.from(dogSvg(0)))
  const portrait = await store.asset(project.id, 'portrait.png', portraitBytes, {
    model: '演示插画',
    demo: true,
  })
  portrait.inspection = await checkImage(portraitBytes, 768, 768)
  project.portraits.push(portrait)
  project.selectedPortraitId = portrait.id
  project.characterLocked = true
  for (const item of project.plan.stickers)
    await saveStaticSticker(store, project, item, Buffer.from(dogSvg(Number(item.id) - 1)), {
      model: '演示插画',
      demo: true,
    })
  for (const id of ['03', '08']) {
    const source = await store.readAsset(project.id, project.stickers[id].png)
    const gif = await encodeGif(await motionFrames(source, 8, id === '03' ? 'bounce' : 'sway'), 150)
    const asset = await store.asset(project.id, `sticker-${id}.gif`, gif, {
      model: '演示轻动效',
      demo: true,
    })
    asset.inspection = await checkImage(gif, 240, 240, { gif: true })
    asset.frames = 8
    asset.bakedCaption = false
    asset.sourcePngId = project.stickers[id].png.id
    project.stickers[id].gif = asset
    project.stickers[id].versions.push({ ...asset, type: 'gif' })
  }
  for (const spec of MATERIAL_SPECS) {
    const bytes = await composeMaterial(
      portraitBytes,
      spec,
      wechat ? { palette: wechatPalette(project.id) } : {},
    )
    const asset = await store.asset(project.id, spec.filename, bytes, {
      model: '本地排版',
      demo: true,
    })
    asset.inspection = await checkImage(bytes, spec.width, spec.height)
    asset.sourcePortraitId = portrait.id
    if (wechat) asset.wechat = true
    asset.signature = materialSignature(project.plan, spec.id, wechat)
    rememberMaterial(project, spec.id, asset)
  }
  await store.saveProject(project)
  return project
}
