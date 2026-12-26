import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// Keep a single OS-backed lock, independent of the HTTP port and PID namespace.
// No application data lives here. Never unlink this file: two processes would
// otherwise be able to hold locks on different inodes at the same path.
export async function lockWorkspace(directory) {
  await mkdir(directory, { recursive: true })
  const lock = new DatabaseSync(path.join(directory, '.workspace-lock.sqlite'))
  try {
    lock.exec('BEGIN EXCLUSIVE')
  } catch (error) {
    lock.close()
    if (error.errcode === 5 || error.errcode === 6)
      throw new Error(
        '此数据目录已有 Meme Forge 工作台在运行。请先退出原工作台，或为新实例指定其他 DATA_DIR。',
        { cause: error },
      )
    throw error
  }
  // Retain the handle for the lifetime of this process, even during shutdown.
  // The OS releases the underlying lock automatically on a crash or SIGKILL.
  process.once('exit', () => lock.close())
}
