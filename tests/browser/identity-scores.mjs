import assert from 'node:assert/strict'

export async function identityScores(fx) {
  const project = fx.get(fx.a)
  function rating(id, format, score, reason = '毛色、围巾和头身比例与定妆一致。') {
    return {
      id,
      format,
      score,
      reason,
      assetId: project.stickers[id][format].id,
      portraitId: project.selectedPortraitId,
    }
  }
  const identities = [
    rating('01', 'png', 97),
    rating('02', 'png', 91),
    rating('03', 'png', 70),
    rating(
      '03',
      'gif',
      49,
      '围巾变成了红色。' + '毛色和五官基本保持一致。'.repeat(8) + '检查结尾。',
    ),
    { ...rating('04', 'png', 51), assetId: 'previous-version' },
    { ...rating('05', 'png', 53), portraitId: 'previous-portrait' },
    rating('06', 'png', 80),
    rating('07', 'png', 95),
    rating('16', 'png', 59),
  ]
  project.plan.stickers = project.plan.stickers.slice(0, 8)
  project.plan.count = 8
  project.jobs.unshift({
    id: crypto.randomUUID(),
    kind: 'suite',
    status: 'completed',
    createdAt: new Date().toISOString(),
    parameters: { kind: 'suite', mode: 'review', vision: true, animated: true, frames: 8 },
    items: [{ id: 'review-0', phase: 'review', status: 'completed', label: '检查表情' }],
    calls: 1,
    succeeded: 1,
    total: 1,
    progress: 1,
    findings: [
      {
        id: '16',
        format: 'png',
        assetId: project.stickers['16'].png.id,
        message: '核对第十六张',
        source: 'vision',
      },
    ],
    identities,
  })
  for (const mobile of [false, true]) {
    const page = await fx.tab(fx.a, mobile)
    await page.click('.suite-status button', '查看质检报告')
    await page.wait('默认折叠，统计当前低分', () => {
      const summary = document.querySelector('.identity-scores summary')?.textContent
      return (
        summary?.includes('已评分 9 项') &&
        summary.includes('1 项需复核') &&
        document.querySelector('.suite-report li')?.textContent.includes('已从清单移除') &&
        !document.querySelector('.suite-report li button') &&
        !document.querySelector('.identity-row')
      )
    })
    await page.click('.identity-scores summary')
    await page.wait('先展示六条评分', () => document.querySelectorAll('.identity-row').length === 6)
    const rows = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.identity-row'), (row) => ({
        text: row.textContent,
        canOpen: !!row.querySelector('.button'),
      })),
    )
    assert.match(rows[0].text, /03.*GIF.*49 分.*围巾变成了红色/)
    assert.match(rows[1].text, /旧版本/)
    assert.match(rows[2].text, /定妆已变更/)
    assert.match(rows[3].text, /已从清单移除/)
    assert.deepEqual(
      rows.slice(0, 5).map((row) => row.canOpen),
      [true, false, false, false, true],
    )
    await page.click('.identity-row .text-button', '查看完整依据')
    await page.wait('显示完整理由', () =>
      document.querySelector('.identity-row')?.textContent.includes('检查结尾。'),
    )
    await page.click('.identity-scores > .button', '显示更多评分')
    await page.wait('展开剩余评分且弹窗宽度正常', () => {
      const dialog = document.querySelector('dialog[open]')
      return (
        document.querySelectorAll('.identity-row').length === 9 &&
        dialog.scrollWidth <= dialog.clientWidth + 1
      )
    })
    await page.click('.identity-row .button', mobile ? '查看动图' : '查看静态图')
    await page.wait(
      '打开对应版本与格式',
      (alt) => document.querySelector('.detail-preview img')?.alt === alt,
      project.plan.stickers[2].label + (mobile ? '动图' : '静态表情'),
    )
  }
  return '角色评分按低分优先分批展开，旧图与旧定妆停止跳转，桌面和手机分别查看 PNG、GIF'
}
