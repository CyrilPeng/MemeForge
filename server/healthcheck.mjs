import { workspaceAuthorization } from './deployment.mjs'

try {
  const authorization = workspaceAuthorization(process.env)
  const port = process.env.PORT || 8787
  const response = await fetch('http://127.0.0.1:' + port + '/api/health', {
    headers: authorization ? { Authorization: authorization } : undefined,
    signal: AbortSignal.timeout(4000),
  })
  if (!response.ok || (await response.json()).ok !== true) process.exitCode = 1
} catch {
  process.exitCode = 1
}
