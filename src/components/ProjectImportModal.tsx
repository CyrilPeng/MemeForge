import { useState } from 'react'
import { FolderUp, LoaderCircle } from 'lucide-react'
import Modal from './Modal'

export default function ProjectImportModal({
  offline,
  onImport,
  onClose,
}: {
  offline: boolean
  onImport: (file: File) => Promise<void>
  onClose: () => void
}) {
  const [file, setFile] = useState<File>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  async function upload() {
    if (!file) return
    setPending(true)
    setError('')
    try {
      await onImport(file)
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setPending(false)
    }
  }

  return (
    <Modal title="导入表情包 ZIP" onClose={() => !pending && onClose()}>
      <p className="modal-description">
        工程备份可恢复参考图、分镜和历史版本。素材包可恢复其中的表情、缩略图和上架物料。
      </p>
      <label className="field">
        选择导出的 ZIP 文件
        <input
          type="file"
          accept=".zip,application/zip"
          disabled={pending}
          onChange={(event) => {
            const selected = event.target.files?.[0]
            setError(
              selected && selected.size > 256 * 1024 * 1024 ? 'ZIP 文件最大支持 256 MB。' : '',
            )
            setFile(selected && selected.size <= 256 * 1024 * 1024 ? selected : undefined)
          }}
        />
      </label>
      <p className="field-note">导入会创建一份独立作品，模型连接使用本机设置。</p>
      {error && (
        <p className="error-box" role="alert">
          {error}
        </p>
      )}
      <footer className="modal-footer">
        <span role="status">{pending ? '正在校验和还原素材…' : file?.name}</span>
        <button
          className="button primary"
          disabled={offline || pending || !file}
          onClick={() => void upload()}
        >
          {pending ? (
            <LoaderCircle aria-hidden="true" className="spin" size={16} />
          ) : (
            <FolderUp aria-hidden="true" size={16} />
          )}
          导入为新作品
        </button>
      </footer>
    </Modal>
  )
}
