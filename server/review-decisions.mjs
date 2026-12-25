import { createHash } from 'node:crypto'

// A decision concerns this version and this issue. No model text or job history
// needs to travel with the decision when the WebDAV snapshot is restored.
export function findingKey({ id, assetId, format, frame, code, message }) {
  const category = code && code !== 'other' ? code : message
  const location = code === 'sway' ? null : frame
  return createHash('sha256')
    .update(JSON.stringify([id, assetId, format, location, category]))
    .digest('hex')
}

function decisions(project) {
  return new Set(
    project.ignoredFindings ??
      project.jobs.flatMap((job) =>
        (job.findings || []).filter((entry) => entry.ignored).map(findingKey),
      ),
  )
}

export function setFindingIgnored(project, key, ignored) {
  const known = decisions(project)
  if (ignored) known.add(key)
  else known.delete(key)
  project.ignoredFindings = [...known].sort()
  for (const job of project.jobs) {
    for (const entry of job.findings ?? []) {
      if (findingKey(entry) === key) entry.ignored = ignored
    }
  }
}

export function inheritIgnores(project, findings) {
  const known = decisions(project)
  for (const entry of findings) {
    if (known.has(findingKey(entry))) entry.ignored = true
    else if (entry.ignored) entry.ignored = false
  }
}
