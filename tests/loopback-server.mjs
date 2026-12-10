import { once } from 'node:events'

// Some Windows hosts allocate ephemeral ports below 10081. An HTTP server can
// listen on these ports even when Fetch and Chromium refuse to connect.
const restricted = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080,
])

export async function listenForFetch(server) {
  for (let attempt = 0; attempt < 32; attempt++) {
    const listening = once(server, 'listening')
    server.listen(0, '127.0.0.1')
    await listening
    const { port } = server.address()
    if (port >= 1024 && !restricted.has(port)) return 'http://127.0.0.1:' + port
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
  }
  throw new Error('未能分配浏览器可访问的本机测试端口。')
}
