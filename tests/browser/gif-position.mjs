import assert from 'node:assert/strict'
import { received, route } from './workspace-cases.mjs'

export async function gifPosition(fx) {
  const { a } = fx
  const original = a.stickers['03'].gif
  const endpoint = route(a, '/stickers/03/gif-frames')
  const page = await fx.tab(a, true)
  await page.click('.sticker-preview[aria-label^="03 "]')
  await page.click('.detail-meta button', 'GIF 动图')
  await page.click('.gif-review > summary')
  await page.click('.gif-position > summary')
  const up = '.position-arrows [aria-label^="向上"]'
  const right = '.position-arrows [aria-label^="向右"]'
  await page.wait('首帧默认用末帧作叠影', () =>
    document.querySelector('.position-ghost')?.src.endsWith('frame=8'),
  )
  const first = (await fx.api(original.url.split('?')[0] + '/frames')).offsetLimits[0]
  const boundaries = await page.evaluate(() =>
    Array.from(document.querySelectorAll('.position-axis input'), (el) => [
      Number(el.min),
      Number(el.max),
    ]),
  )
  assert.deepEqual(boundaries, [
    [-first.left, first.right],
    [-first.up, first.down],
  ])
  await page.evaluate(() => {
    const slider = document.querySelector('[aria-label="水平位移"]')
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    set.call(slider, slider.max)
    slider.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await page.wait('透明边距耗尽时不允许继续右移', (s) => document.querySelector(s).disabled, right)
  await page.click('.position-reset button', '重置当前帧位置')
  await page.click(up)
  await page.wait(
    '向上移动一个像素',
    () => document.querySelector('[aria-label="垂直位移"]').value === '-1',
  )
  await page.click('.position-reset button', '重置当前帧位置')
  assert.ok(await page.evaluate(() => !document.querySelector('.gif-frame-editor > .primary')))
  await page.click(right)
  await page.click('.position-nav button', '下一帧')
  await page.wait('上一帧的叠影同步微调', () => {
    const first = document.querySelector('.gif-timeline img')
    const ghost = document.querySelector('.position-ghost')
    return (
      ghost?.src === first.src &&
      first.style.transform &&
      ghost.style.transform === first.style.transform
    )
  })
  await page.click(up)
  await page.wait('保留两帧的位移', () =>
    document.querySelector('.gif-position summary').textContent.includes('已调整 2 帧'),
  )
  await page.click('.position-reset button', '重置当前帧位置')
  await page.wait('当前帧已复位时也能清空其他帧的调整', () =>
    document.querySelector('.gif-position summary').textContent.includes('已调整 1 帧'),
  )
  await page.click('.position-reset button', '重置全部位置')
  await page.click(up)
  await page.click('.gif-neighbors button', '上一帧')
  await page.click(right)
  assert.ok(
    await page.evaluate(() => {
      const dialog = document.querySelector('dialog[open]')
      const panel = document.querySelector('.gif-position')
      return (
        dialog.scrollWidth <= dialog.clientWidth + 1 &&
        panel.scrollWidth <= panel.clientWidth + 1 &&
        !document.querySelector('.gif-frame-editor input[type=file]')
      )
    }),
    '手机位置微调不溢出，同一帧不同时替换',
  )
  await page.click('.gif-playback-bar button', '播放预览')
  const expected = []
  for (const frame of [1, 2]) {
    expected.push(
      await page.wait(
        '预览准确移动第 ' + frame + ' 帧',
        (n) => {
          const canvas = document.querySelector('.gif-playback canvas')
          const current = document
            .querySelector('.gif-timeline')
            .children[n - 1].querySelector('img')
          if (!canvas || !current.naturalWidth) return false
          const reference = document.createElement('canvas')
          reference.width = reference.height = 240
          reference.getContext('2d').drawImage(current, n === 1 ? 1 : 0, n === 2 ? -1 : 0)
          const pixels = canvas.toDataURL()
          return pixels === reference.toDataURL() ? pixels : false
        },
        frame,
      ),
    )
  }
  assert.equal(fx.get(a).stickers['03'].gif.id, original.id)
  const mark = page.responses.length
  await page.click('.gif-frame-editor > .primary', '保存为新 GIF 版本')
  await received(page, mark, endpoint)
  const sticker = fx.get(a).stickers['03']
  assert.notEqual(sticker.gif.id, original.id)
  assert.ok(sticker.versions.some((v) => v.id === original.id))
  const actual = await page.evaluate(async (url) => {
    const frames = []
    for (const n of [1, 2]) {
      const image = new Image()
      image.src = url.split('?')[0] + '/frames?frame=' + n
      await image.decode()
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 240
      canvas.getContext('2d').drawImage(image, 0, 0)
      frames.push(canvas.toDataURL())
    }
    return frames
  }, sticker.gif.url)
  assert.ok(
    actual.every((frame, i) => frame === expected[i]),
    '保存后两帧的像素应与播放预览一致',
  )
  assert.deepEqual(fx.calls, [])
  return '手机叠影与两帧微调、重置逐帧和全部位置、保存像素与播放一致，保留原稿，未调用模型'
}
