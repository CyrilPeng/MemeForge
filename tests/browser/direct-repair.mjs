import assert from 'node:assert/strict'
import { listen, scope } from './fixture.mjs'
import { received, route } from './workspace-cases.mjs'

const note = 'dialog[open] .detail-prompt + label textarea'
const button = '.direct-repair .button'
const card = '.sticker-preview[aria-label^="03 "]'

async function selectRegion(phone, from, to) {
  const bounds = await phone.evaluate(() => {
    const image = document.querySelector('.frame-region-source img')
    image.scrollIntoView({ block: 'center', behavior: 'instant' })
    return image.getBoundingClientRect().toJSON()
  })
  const point = ([x, y]) => ({
    x: bounds.left + (x * bounds.width) / 240,
    y: bounds.top + (y * bounds.height) / 240,
  })
  await phone.cmd('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(from)] })
  await phone.cmd('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(to)] })
  await phone.cmd('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  const actual = await phone.evaluate(() =>
    Array.from(document.querySelectorAll('.frame-regions input'), (input) => input.valueAsNumber),
  )
  const expected = [
    Math.min(from[0], to[0]),
    Math.min(from[1], to[1]),
    Math.abs(from[0] - to[0]),
    Math.abs(from[1] - to[1]),
  ]
  assert.ok(
    expected.every((value, index) => Math.abs(actual[index] - value) <= 1),
    '触摸框选坐标为 ' + actual + '，应接近 ' + expected,
  )
}

async function partialFrame(fx, phone, candidate, original) {
  const endpoint = route(fx.a, '/repair-candidates/' + candidate.asset.id)
  const button = '.frame-regions button'
  await phone.click('.repair-candidates button', '只采用局部')
  await phone.click(button, '取消局部')
  await phone.click('.repair-candidates button', '只采用局部')
  await phone.wait(
    '显示可框选的目标帧',
    () => document.querySelector('.frame-region-source img')?.naturalWidth === 240,
  )
  await phone.cmd('Emulation.setTouchEmulationEnabled', { enabled: true })
  await selectRegion(phone, [2, 2], [12, 12])
  const mark = phone.responses.length
  await phone.click(button, '本地预览')
  await received(phone, mark, endpoint + '/preview', 422)
  await phone.wait('透明区域无法采用', () =>
    document.querySelector('.repair-candidates [role=alert]')?.textContent.includes('没有变化'),
  )
  await selectRegion(phone, [115, 138], [45, 48])
  async function preview() {
    await phone.click(button, '本地预览')
    return phone.wait('同时预览单帧和整段动图', () => {
      const [frame, gif] = document.querySelectorAll('.region-preview img')
      return (
        frame?.naturalWidth === 240 &&
        gif?.naturalWidth === 240 &&
        frame.src.startsWith('data:image/png;') &&
        gif.src.startsWith('data:image/gif;') &&
        gif.src
      )
    })
  }
  const first = await preview()
  await phone.click(button, '添加选区')
  await phone.wait('新增选区后需要重新预览', () => !document.querySelector('.region-preview'))
  await selectRegion(phone, [125, 48], [205, 138])
  await phone.click(button, '添加选区')
  await phone.click(button, '添加选区')
  assert.ok(
    await phone.evaluate(
      () => !document.querySelector('.frame-regions').textContent.includes('添加选区'),
    ),
  )
  await phone.click(button, '删除选区 4')
  await phone.click(button, '删除选区 3')
  await phone.type('.frame-regions input', '222')
  await phone.wait(
    '越界时禁用预览',
    () => document.querySelector('.frame-regions .primary')?.disabled,
  )
  await phone.type('.frame-regions input', '124')
  const merged = await preview()
  assert.notEqual(merged, first)
  assert.deepEqual(fx.get(fx.a).stickers['03'], original)
  await phone.type('.frame-regions input', '126')
  await phone.wait(
    '微调选区后不能沿用旧的预览确认',
    () =>
      !document.querySelector('.region-preview') &&
      !document.querySelector('.frame-regions').textContent.includes('确认采用局部'),
  )
  await preview()
  await fx.api(route(fx.a, '/captions'), 'PUT', {
    stickerId: '03',
    settings: { enabled: true, size: 24, font: 'system', position: 'top', outline: 2 },
  })
  const conflict = phone.responses.length
  await phone.click(button, '确认采用局部')
  await received(phone, conflict, endpoint, 409)
  await received(phone, conflict, route(fx.a))
  await phone.wait(
    '版本冲突后重新核对同一选区',
    () =>
      !document.querySelector('.region-preview') &&
      document.querySelector('.frame-regions input')?.value === '126' &&
      !!document.querySelector('.repair-candidates [role=alert]'),
  )
  assert.deepEqual(fx.get(fx.a).stickers['03'], original)
  const approved = await preview()
  assert.ok(
    await phone.evaluate(() => {
      const dialog = document.querySelector('dialog[open]')
      return dialog.scrollWidth <= dialog.clientWidth + 1
    }),
    '手机局部编辑不能横向溢出',
  )
  await phone.click(button, '确认采用局部')
  await received(phone, mark, endpoint)
  await phone.wait('局部采用后移除待比较项', () => !document.querySelector('.repair-candidates'))
  const saved = fx.get(fx.a).stickers['03']
  assert.notEqual(saved.gif.id, candidate.asset.id)
  assert.equal(saved.versions.length, original.versions.length + 1)
  const response = await fetch(fx.origin + saved.gif.url)
  assert.ok(response.ok)
  assert.deepEqual(
    Buffer.from(await response.arrayBuffer()),
    Buffer.from(approved.split(',')[1], 'base64'),
  )
}

async function estimate(page, target, message, cost) {
  await page.click(button, '生成对比稿')
  await page.wait(
    '估算显示修改目标、说明、费用和保留原稿',
    (expected) => {
      const quote = document.querySelector('.direct-repair-quote')?.textContent
      return quote && expected.every((item) => quote.includes(item))
    },
    [target, message, 'image-fixture', '生图 1 次', cost, '保留原稿'],
  )
}

export async function directRepair(fx) {
  return scope(async (defer) => {
    const { a } = fx
    const original = structuredClone(a.stickers['03'])
    const source = await fetch(fx.origin + a.stickers['01'].png.url)
    assert.ok(source.ok)
    const b64_json = Buffer.from(await source.arrayBuffer()).toString('base64')
    let calls = 0
    const baseUrl = await listen(defer, (req, res) => {
      assert.equal(req.url, '/images/edits')
      calls++
      req.resume()
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ data: [{ b64_json }] }))
    })
    const setPrice = (image) =>
      fx.api('/api/settings', 'PUT', {
        image: { baseUrl },
        pricing: { currency: 'CNY', image },
      })
    await setPrice(0.2)
    const page = await fx.tab(a)
    await page.click(card)
    await page.wait(
      '未填写说明时禁用对比稿',
      () => document.querySelector('.direct-repair button')?.disabled,
    )
    await page.type(note, '新'.repeat(501))
    await page.wait(
      '说明超限时保留直接重绘入口',
      () =>
        document.querySelector('.direct-repair button').disabled &&
        document.querySelector('.direct-repair [role=alert]')?.textContent.includes('500') &&
        !document.querySelector('dialog[open] .modal-footer button').disabled,
    )
    await page.type(note, '举起双手')
    await fx.api(route(a, '/captions'), 'PUT', {
      stickerId: '03',
      settings: { enabled: true, size: 26, font: 'system', position: 'top', outline: 2 },
    })
    const stale = page.responses.length
    await page.click(button, '生成对比稿')
    await received(page, stale, route(a, '/suite/estimate'), 409)
    await page.wait('作品变更后先提示核对最新素材', () =>
      document.querySelector('dialog[open] [role=alert]')?.textContent.includes('作品已更新'),
    )
    await estimate(page, '静态图', '举起双手', '0.20')
    const message = '右手举得更高'
    await page.type(note, message)
    await page.wait('修改说明后撤销旧估算', () => !document.querySelector('.direct-repair-quote'))
    await estimate(page, '静态图', message, '0.20')
    await setPrice(0.3)
    const mark = page.responses.length
    await page.click(button, '确认生成对比稿')
    await received(page, mark, route(a, '/suite'), 409)
    await page.wait(
      '价格变化时提示重新确认',
      () =>
        !document.querySelector('.direct-repair-quote') &&
        !!document.querySelector('dialog[open] [role=alert]'),
    )
    await estimate(page, '静态图', message, '0.30')
    assert.equal(calls, 0)
    assert.equal(fx.get(a).jobs.length, 0)
    await page.click(button, '确认生成对比稿')
    await page.click('.suite-status button', '比较候选')
    assert.equal(calls, 1)
    const [png] = fx.get(a).repairCandidates
    assert.equal(png.originalId, original.png.id)
    assert.equal(png.message, message)
    assert.deepEqual(fx.get(a).stickers['03'], original)
    await page.click('.repair-candidates button', '保留原稿')
    await page.wait('保留原稿并移除对比稿', () => !document.querySelector('.repair-candidates'))

    const phone = await fx.tab(a, true)
    await phone.click(card)
    await phone.click('.detail-meta button', 'GIF 动图')
    await phone.type(note, message)
    await estimate(phone, '整张动图', message, '0.30')
    await phone.evaluate(() => document.querySelector('.direct-repair select').focus())
    for (const type of ['keyDown', 'keyUp']) {
      await phone.cmd('Input.dispatchKeyEvent', {
        type,
        key: 'End',
        code: 'End',
        windowsVirtualKeyCode: 35,
      })
    }
    await phone.wait(
      '切换至最后一帧后撤销整张估算',
      () =>
        document.querySelector('.direct-repair select')?.value === '8' &&
        !document.querySelector('.direct-repair-quote'),
    )
    await estimate(phone, '第 8 帧', message, '0.30')
    assert.ok(
      await phone.evaluate(() => {
        const dialog = document.querySelector('dialog[open]')
        return (
          dialog.scrollWidth <= dialog.clientWidth + 1 &&
          document.documentElement.scrollWidth <= innerWidth
        )
      }),
      '手机详情不能横向溢出',
    )
    assert.equal(calls, 1)
    await phone.click(button, '确认生成对比稿')
    await phone.click('.suite-status button', '比较候选')
    await phone.wait(
      '比较时定位选择的帧',
      () => document.querySelector('.candidate-controls span')?.textContent === '第 8 / 8 帧',
    )
    assert.equal(calls, 2)
    const [gif] = fx.get(a).repairCandidates
    assert.equal(gif.originalId, original.gif.id)
    assert.equal(gif.frame, 8)
    assert.equal(fx.get(a).jobs[0].parameters.limit, 1)
    assert.deepEqual(fx.get(a).stickers['03'], original)
    await partialFrame(fx, phone, gif, original)
    assert.equal(calls, 2)
    return '无报告生成静态和单帧对比稿，手机拖选多处并微调，采用局部的 GIF 与最后一次预览一致'
  })
}
