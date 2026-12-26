import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { isolated, listen, scope } from './fixture.mjs'
import { until } from './chromium.mjs'
import { received } from './workspace-cases.mjs'

// No product module, build, provider, database or existing browser is opened by this check.
export async function selfTest() {
  let folder
  await isolated(async (browser, root) => {
    folder = root
    return scope(async (defer) => {
      const downloads = path.join(root, 'downloads')
      await fs.mkdir(downloads)
      let release,
        hits = 0
      const gate = new Promise((r) => {
        release = r
      })
      const origin = await listen(defer, async (req, res) => {
        // Hold these open until the page aborts them, regardless of machine speed.
        if (req.url.startsWith('/api/preview/')) return
        if (req.url === '/api/probe') {
          hits++
          await gate
          res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"value":"released"}')
          return
        }
        res
          .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          .end(
            [
              '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">',
              '<label>输入<textarea id="field"></textarea></label>',
              '<button id="go">请求</button><button id="next">下一项</button><output id="status"></output>',
              '<script>document.querySelector("#go").onclick=async()=>{',
              'const r=await fetch("/api/probe");document.querySelector("output").textContent=(await r.json()).value',
              '}</script>',
            ].join(''),
          )
      })
      const open = await browser.context(origin, downloads, defer)
      const p = await open({ mobile: true })
      defer(release)
      await p.front()
      assert.deepEqual(await p.evaluate(() => [innerWidth, innerHeight]), [390, 844])
      await p.type('#field', '输入')
      await p.cmd('Input.imeSetComposition', { text: '法', selectionStart: 1, selectionEnd: 1 })
      await p.wait('驱动组合串', () => document.querySelector('#field').value === '输入法')
      await p.cmd('Input.insertText', { text: '法' })
      await p.key('Enter', true)
      assert.equal(await p.evaluate(() => document.querySelector('#field').value), '输入法\n')
      await p.key('Tab')
      assert.equal(await p.evaluate(() => document.activeElement.id), 'go')
      await p.key('Tab', true)
      assert.equal(await p.evaluate(() => document.activeElement.id), 'field')
      const mark = p.responses.length
      await p.click('#go')
      await until('本次回环请求抵达', () => hits === 1)
      assert.equal(await p.evaluate(() => document.querySelector('output').value), '')
      release()
      await received(p, mark, '/api/probe')
      await p.wait(
        '闸门释放后渲染响应',
        () => document.querySelector('output').value === 'released',
      )
      // Changing a preview can cancel a request before Fetch.continueRequest reaches Chromium.
      const aborted = await p.evaluate(async () => {
        const results = []
        for (let i = 0; i < 24; i++) {
          const controller = new AbortController()
          const preview = fetch('/api/preview/' + i, { signal: controller.signal })
          await new Promise((resolve) => setTimeout(resolve, 0))
          controller.abort()
          results.push(
            await preview.then(
              () => 'finished',
              (error) => error.name,
            ),
          )
        }
        return results
      })
      assert.ok(aborted.every((name) => name === 'AbortError'))
      await p.evaluate(async () => (await fetch('/api/probe')).json())
      p.check()
      await p.evaluate(() => {
        localStorage.setItem('shared', 'same-context')
        sessionStorage.setItem('private', 'first-tab')
      })
      const second = await open()
      assert.deepEqual(
        await second.evaluate(() => [
          localStorage.getItem('shared'),
          sessionStorage.getItem('private'),
        ]),
        ['same-context', null],
      )
      p.check()
      second.check()
      // A request to a different local origin must still be recorded and blocked.
      let reached = false
      const other = await listen(defer, (_req, res) => {
        reached = true
        res.end()
      })
      const restricted = await open()
      await restricted.evaluate((url) => fetch(url).catch(() => null), other)
      assert.equal(reached, false)
      assert.throws(restricted.check, (error) =>
        error.actual?.some((s) => s.includes('页面试图请求测试源以外的资源：' + other)),
      )
      // Negative control: a thrown browser exception must make the driver's assertion fail.
      await second.evaluate(() => {
        setTimeout(() => {
          throw new Error('expected-driver-negative-control')
        })
      })
      await until('负对照捕捉页面异常', () => {
        try {
          second.check()
        } catch (error) {
          assert.equal(error.code, 'ERR_ASSERTION')
          assert.ok(error.actual.some((s) => s.includes('expected-driver-negative-control')))
          return true
        }
        return false
      })
    })
  })
  await assert.rejects(fs.stat(folder), { code: 'ENOENT' })
}
