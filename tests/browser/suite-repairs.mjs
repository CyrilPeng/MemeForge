import assert from 'node:assert/strict'
import { listen, scope } from './fixture.mjs'
import { received, route } from './workspace-cases.mjs'

async function comparison(page, candidate, original, frame = 0) {
  await page.wait(
    '对照 ' + candidate.id + (frame ? ' 第 ' + frame + ' 帧' : ' 播放中'),
    (sources, number) => {
      const images = document.querySelectorAll('.candidate-images img')
      const label = document.querySelector('.candidate-controls span')?.textContent
      return (
        label === (number ? '第 ' + number + ' / 8 帧' : '播放中') &&
        images.length === 2 &&
        sources.every((url, i) => {
          const expected = number ? url.split('?')[0] + '/frames?frame=' + number : url
          return (
            images[i].getAttribute('src') === expected &&
            images[i].complete &&
            images[i].naturalWidth > 0
          )
        })
      )
    },
    [original.url, candidate.asset.url],
    frame,
  )
}

async function checkPhone(page) {
  const overflow = await page.evaluate(() => {
    const areas = document.querySelectorAll(
      'dialog[open], .repair-candidates, .suite-report, .suite-estimate',
    )
    return Math.max(
      document.documentElement.scrollWidth - 390,
      ...Array.from(areas, (area) => area.scrollWidth - area.clientWidth),
    )
  })
  assert.ok(overflow <= 1, '390 像素宽页面或弹窗横向溢出 ' + overflow + ' 像素')
}

export async function suiteRepairs(fx) {
  return scope(async (defer) => {
    const { storyboardSheet } = await import('../sticker-fixtures.mjs')
    const b64_json = (await storyboardSheet(8)).toString('base64')
    let calls = 0
    const baseUrl = await listen(defer, async (req, res) => {
      calls++
      assert.equal(req.url, '/images/edits')
      assert.equal(req.method, 'POST')
      req.resume()
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ data: [{ b64_json }] }))
    })
    await fx.api('/api/settings', 'PUT', {
      image: { baseUrl },
      pricing: { currency: 'CNY', image: 0.2 },
    })
    const { a } = fx
    const original = structuredClone(a.stickers)
    const desktop = await fx.tab(a)
    await desktop.click('.workspace-actions button', '整套创作')
    await desktop.click('.suite-modes button', '仅质检')
    await desktop.wait(
      '自动返工默认关闭，本地质检免费',
      () =>
        document.querySelector('.suite-budget select')?.value === '0' &&
        document.querySelector('.suite-estimate')?.textContent.includes('最多 0 次调用'),
    )
    await desktop.evaluate(() => document.querySelector('.suite-budget select').focus())
    for (let i = 0; i < 2; i++) {
      for (const type of ['keyDown', 'keyUp']) {
        await desktop.cmd('Input.dispatchKeyEvent', {
          type,
          key: 'ArrowDown',
          code: 'ArrowDown',
          windowsVirtualKeyCode: 40,
        })
      }
    }
    await desktop.wait('自动返工估算包含两次调用与费用', () => {
      const quote = document.querySelector('.suite-estimate')?.textContent
      return (
        quote?.includes('最多 2 次自动返工') &&
        quote.includes('最多 2 次调用') &&
        quote.includes('0.40')
      )
    })
    assert.equal(calls, 0)
    await desktop.click('.suite-footer button', '开始质检与返工')
    await desktop.click('.suite-status button', '比较候选')
    const { repairCandidates, jobs } = fx.get(a)
    const [first, second] = repairCandidates
    assert.deepEqual(repairCandidates.map(({ id }) => id).sort(), ['03', '08'])
    assert.equal(calls, 2)
    assert.deepEqual(fx.get(a).stickers, original)
    await comparison(desktop, first, original[first.id].gif)
    await desktop.click('.candidate-controls button', '逐帧对比')
    await comparison(desktop, first, original[first.id].gif, 1)
    await desktop.click('.candidate-controls [aria-label="上一帧"]')
    await comparison(desktop, first, original[first.id].gif, 8)
    await desktop.click('.candidate-controls [aria-label="下一帧"]')
    await comparison(desktop, first, original[first.id].gif, 1)
    await desktop.click('.candidate-controls button', '播放对比')
    await comparison(desktop, first, original[first.id].gif)
    await desktop.click('[aria-label="下一个候选"]')
    await comparison(desktop, second, original[second.id].gif)
    await desktop.click('[aria-label="上一个候选"]')
    await comparison(desktop, first, original[first.id].gif)

    const phone = await fx.tab(a, true)
    await phone.click('.suite-status button', '比较候选')
    await comparison(phone, first, original[first.id].gif)
    await checkPhone(phone)
    await phone.click('.repair-candidates button', '保留原稿并忽略')
    await comparison(phone, second, original[second.id].gif)
    const report = jobs[0]
    const index = report.findings.findIndex(
      (finding) => finding.assetId === first.originalId && finding.code === 'sway',
    )
    assert.ok(index >= 0)
    const row = '.suite-report li:nth-child(' + (index + 1) + ')'
    assert.equal(fx.get(a).jobs[0].findings[index].ignored, true)
    assert.deepEqual(fx.get(a).stickers, original)
    await phone.click('.repair-candidates button', '采用候选')
    await phone.wait(
      '采用后原问题已标记为已替换',
      () =>
        !document.querySelector('.repair-candidates') &&
        document.querySelector('.suite-report')?.textContent.includes('已替换或过期 1 项'),
    )
    const updated = fx.get(a).stickers[second.id]
    assert.equal(updated.gif.id, second.asset.id)
    assert.ok(updated.versions.some(({ id }) => id === second.originalId))
    assert.deepEqual(fx.get(a).repairCandidates, [])

    const mark = phone.responses.length
    await phone.click(row + ' button', '撤回忽略')
    await received(phone, mark, route(a, '/jobs/' + report.id + '/findings/' + index))
    await phone.type('.suite-limit input', '0')
    await phone.click(row + ' .suite-select-repair input')
    await phone.wait('勾选返工保留零次上限，超额时禁止生成', () => {
      const button = document.querySelector('.suite-footer .primary')
      return (
        document.querySelector('.suite-limit input')?.value === '0' &&
        document.querySelector('.suite-fields [role=alert]')?.textContent.includes('超过上限') &&
        button?.textContent.includes('确认生成候选') &&
        button.disabled
      )
    })
    await checkPhone(phone)
    assert.equal(calls, 2)
    await phone.type('.suite-limit input', '1')
    await phone.wait('手动返工只对所选项计价', () => {
      const quote = document.querySelector('.suite-estimate')?.textContent
      return (
        quote?.includes('生成候选，保留原稿') &&
        quote.includes('最多 1 次调用') &&
        quote.includes('0.20') &&
        !document.querySelector('.suite-footer .primary').disabled
      )
    })
    await checkPhone(phone)
    assert.equal(calls, 2)
    await phone.click('.suite-footer button', '确认生成候选')
    await phone.click('.suite-status button', '比较候选')
    const [manual] = fx.get(a).repairCandidates
    assert.equal(calls, 3)
    assert.equal(fx.get(a).jobs[0].parameters.limit, 1)
    assert.equal(manual.id, first.id)
    assert.equal(manual.reportId, report.id)
    assert.notEqual(manual.asset.id, first.asset.id)
    assert.deepEqual(fx.get(a).stickers[first.id], original[first.id])
    await comparison(phone, manual, original[first.id].gif)
    await checkPhone(phone)
    return '自动返工两张，逐帧与播放对照，手机采用和保留原稿，手选返工沿用零次上限，调至一次后生成'
  })
}
