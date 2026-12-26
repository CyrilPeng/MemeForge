import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

export async function until(label, predicate, timeout = 12000) {
  const end = Date.now() + timeout
  do {
    const result = await predicate()
    if (result) return result
    await sleep(30)
  } while (Date.now() < end)
  assert.fail(`等待超时：${label}`)
}

async function executable() {
  const candidates = process.env.BROWSER_PATH
    ? [process.env.BROWSER_PATH]
    : {
        win32: [
          'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
          'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
          'C:/Program Files/Google/Chrome/Application/chrome.exe',
        ],
        darwin: [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        ],
        linux: ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'],
      }[process.platform] || []
  for (const filename of candidates) {
    assert.ok(path.isAbsolute(filename), 'BROWSER_PATH 须为浏览器可执行文件的绝对路径')
    if (
      await fs.stat(filename).then(
        (s) => s.isFile(),
        () => false,
      )
    )
      return filename
  }
  throw new Error('请设置 BROWSER_PATH 指向已安装的 Chromium、Chrome 或 Edge。')
}

// Only attach to the debugger port written into this run's new profile.
export async function chromium(root, defer) {
  const profile = await fs.mkdtemp(path.join(root, 'profile-'))
  // Chromium checks that --user-data-dir differs from the OS default. Windows Known Folders
  // must still resolve; redirect the browser profile, not the shell's account metadata.
  const windowsFolders =
    process.platform === 'win32'
      ? [
          'USERPROFILE',
          'APPDATA',
          'LOCALAPPDATA',
          'HOMEDRIVE',
          'HOMEPATH',
          'ProgramData',
          'ALLUSERSPROFILE',
          'PUBLIC',
          'USERNAME',
          'USERDOMAIN',
        ]
      : []
  const env = Object.fromEntries(
    [
      'PATH',
      'SystemRoot',
      'WINDIR',
      'SystemDrive',
      'COMSPEC',
      'ProgramFiles',
      'ProgramFiles(x86)',
      'LANG',
      'LD_LIBRARY_PATH',
      ...windowsFolders,
    ].flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : [])),
  )
  const binary = await executable()
  const startupLog = path.join(profile, 'browser-startup.log')
  const stderr = await fs.open(startupLog, 'w')
  const child = spawn(
    binary,
    [
      '--headless=new',
      '--no-first-run',
      '--enable-logging=stderr',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-sync',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-gpu',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=0',
      '--user-data-dir=' + profile,
      'about:blank',
    ],
    {
      cwd: root,
      stdio: ['ignore', 'ignore', stderr.fd],
      windowsHide: true,
      env: {
        ...env,
        TMP: root,
        TEMP: root,
        TMPDIR: root,
        HOME: root,
        XDG_CONFIG_HOME: root,
        XDG_CACHE_HOME: root,
      },
    },
  )
  let stopped = false,
    startError,
    socket
  const ended = new Promise((resolve) => {
    child.once('error', (e) => {
      startError = e
      stopped = true
      resolve()
    })
    child.once('exit', () => {
      stopped = true
      resolve()
    })
  })
  defer(async () => {
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ id: 0, method: 'Browser.close' }))
      await Promise.race([ended, sleep(1200)])
    }
    socket?.close()
    if (!stopped) {
      child.kill()
      await until('测试浏览器退出', () => stopped, 5000)
    }
  })
  await stderr.close()
  let portContents = ''
  const lines = await until(
    '本次临时浏览器的 DevToolsActivePort',
    async () => {
      if (stopped) throw startError || new Error('测试浏览器提前退出，请核对 BROWSER_PATH')
      const data = await fs
        .readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')
        .catch((e) => {
          if (e.code !== 'ENOENT' && e.code !== 'EBUSY') throw e
          return ''
        })
      portContents = data
      const [port, endpoint] = data.trim().split(/\r?\n/u)
      return (
        /^\d+$/u.test(port) && /^\/devtools\/browser\/[\w-]+$/u.test(endpoint) && [port, endpoint]
      )
    },
    25000,
  ).catch(async (cause) => {
    const log = (await fs.readFile(startupLog, 'utf8').catch(() => '')).slice(-2400).trim()
    throw new Error(
      `${path.basename(binary)} 尚未就绪；exit=${child.exitCode}, portFile=${JSON.stringify(portContents.slice(0, 160))}。${log || '无浏览器启动日志'}`,
      { cause },
    )
  })
  socket = new WebSocket('ws://127.0.0.1:' + lines[0] + lines[1])
  await once(socket, 'open', { signal: AbortSignal.timeout(8000) })
  const pending = new Map(),
    pages = new Map()
  let serial = 0
  function call(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++serial
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error('CDP 超时：' + method))
      }, 10000)
      pending.set(id, { resolve, reject, timer })
      socket.send(JSON.stringify({ id, method, params, sessionId }))
    })
  }
  socket.addEventListener('close', () => {
    for (const p of pending.values()) {
      clearTimeout(p.timer)
      p.reject(new Error('CDP 已断开'))
    }
    pending.clear()
  })
  socket.addEventListener('message', ({ data }) => {
    const m = JSON.parse(data),
      p = pending.get(m.id)
    if (p) {
      pending.delete(m.id)
      clearTimeout(p.timer)
      if (m.error) p.reject(new Error(m.error.message))
      else p.resolve(m.result)
    } else {
      pages.get(m.sessionId)?.(m.method, m.params)
    }
  })
  return {
    async context(origin, downloads, release) {
      assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/u)
      const { browserContextId } = await call('Target.createBrowserContext', {
        disposeOnDetach: true,
      })
      release(() => call('Target.disposeBrowserContext', { browserContextId }))
      await call('Browser.setDownloadBehavior', {
        browserContextId,
        behavior: 'allow',
        downloadPath: downloads,
      })
      return async function tab({ projectId, mobile = false } = {}) {
        const { targetId } = await call('Target.createTarget', {
          url: 'about:blank',
          browserContextId,
        })
        const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true })
        const cmd = (m, p) => call(m, p, sessionId)
        const errors = [],
          responses = [],
          canceled = new Set(),
          inFlight = new Map()
        let closing = false
        pages.set(sessionId, (method, p) => {
          if (method === 'Runtime.exceptionThrown')
            errors.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text)
          if (method === 'Network.responseReceived' && p.response.url.startsWith(origin + '/api/'))
            inFlight.set(p.requestId, {
              route: new URL(p.response.url).pathname,
              status: p.response.status,
            })
          if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
            if (method === 'Network.loadingFailed' && p.canceled) canceled.add(p.requestId)
            if (method === 'Network.loadingFinished' && inFlight.has(p.requestId))
              responses.push(inFlight.get(p.requestId))
            inFlight.delete(p.requestId)
          }
          if (method === 'Fetch.requestPaused') {
            const url = new URL(p.request.url)
            const ok = url.origin === origin || ['about:', 'data:'].includes(url.protocol)
            if (!ok) errors.push('页面试图请求测试源以外的资源：' + url.origin)
            void cmd(ok ? 'Fetch.continueRequest' : 'Fetch.failRequest', {
              requestId: p.requestId,
              ...(!ok && { errorReason: 'BlockedByClient' }),
            }).catch((e) => {
              // An aborted preview may invalidate the pause before the browser receives continue.
              if (
                url.origin === origin &&
                e.message === 'Invalid InterceptionId.' &&
                canceled.delete(p.networkId)
              )
                return
              if (!closing) errors.push(e.message)
            })
          }
        })
        release(() => {
          closing = true
          pages.delete(sessionId)
        })
        await cmd('Runtime.enable')
        await cmd('Network.enable')
        await cmd('Page.enable')
        await cmd('Fetch.enable', { patterns: [{ urlPattern: '*' }] })
        await cmd('Emulation.setDeviceMetricsOverride', {
          width: mobile ? 390 : 1440,
          height: mobile ? 844 : 900,
          deviceScaleFactor: 1,
          mobile,
        })
        let init
        if (projectId)
          init = await cmd('Page.addScriptToEvaluateOnNewDocument', {
            source: `if(location.origin===${JSON.stringify(origin)}) localStorage.setItem('emoji-studio-project',${JSON.stringify(projectId)})`,
          })
        await cmd('Page.navigate', { url: origin })
        async function evaluate(fn, ...args) {
          const r = await cmd('Runtime.evaluate', {
            awaitPromise: true,
            returnByValue: true,
            expression: `(${fn.toString()})(...${JSON.stringify(args)})`,
          })
          if (r.exceptionDetails)
            throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
          return r.result.value
        }
        await until('文档加载', () =>
          evaluate((o) => location.origin === o && document.readyState === 'complete', origin),
        )
        if (init)
          await cmd('Page.removeScriptToEvaluateOnNewDocument', { identifier: init.identifier })
        function check() {
          assert.deepEqual(errors, [], '浏览器页面异常')
        }
        async function wait(label, fn, ...args) {
          return until(label, () => {
            check()
            return evaluate(fn, ...args)
          })
        }
        async function point(x, y) {
          for (const type of ['mousePressed', 'mouseReleased'])
            await cmd('Input.dispatchMouseEvent', {
              type,
              x,
              y,
              button: 'left',
              clickCount: 1,
              buttons: type === 'mousePressed' ? 1 : 0,
            })
        }
        async function click(selector, text = '') {
          const pos = await wait(
            `可点击：${selector} ${text}`,
            (s, t) => {
              const el = [...document.querySelectorAll(s)].find(
                (n) => n.textContent.includes(t) && n.getClientRects().length && !n.disabled,
              )
              if (!el) return false
              el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
              const r = el.getBoundingClientRect(),
                x = r.x + r.width / 2,
                y = r.y + r.height / 2
              return el.contains(document.elementFromPoint(x, y)) && [x, y]
            },
            selector,
            text,
          )
          await point(...pos)
        }
        async function type(selector, text) {
          await wait(
            '可输入：' + selector,
            (s) => {
              const e = document.querySelector(s)
              if (!e || !e.getClientRects().length || e.matches(':disabled')) return false
              e.focus()
              e.select()
              return document.activeElement === e
            },
            selector,
          )
          if (text) await cmd('Input.insertText', { text })
          else await key('Backspace')
        }
        async function key(name, shift = false) {
          const n = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8 }[name]
          assert.ok(n, name)
          const p = { key: name, code: name, windowsVirtualKeyCode: n, modifiers: shift ? 8 : 0 }
          await cmd('Input.dispatchKeyEvent', {
            ...p,
            type: 'keyDown',
            ...(name === 'Enter' && { text: '\r' }),
          })
          await cmd('Input.dispatchKeyEvent', { ...p, type: 'keyUp' })
        }
        return {
          cmd,
          evaluate,
          wait,
          click,
          type,
          key,
          point,
          check,
          responses,
          frames: () =>
            evaluate(
              () =>
                new Promise((r) =>
                  requestAnimationFrame(() => requestAnimationFrame(() => r(true))),
                ),
            ),
          front: () => cmd('Page.bringToFront'),
        }
      }
    },
  }
}
