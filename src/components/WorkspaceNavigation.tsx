import { useLayoutEffect, useRef, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { X } from 'lucide-react'

export default function WorkspaceNavigation({
  open,
  onClose,
  opener,
  children,
}: {
  open: boolean
  onClose: () => void
  opener: RefObject<HTMLButtonElement | null>
  children: ReactNode
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const dismiss = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (!open || !dialog.current) return
    const element = dialog.current
    const trigger = opener.current
    const mobile = matchMedia('(max-width: 720px)')
    const onResize = () => {
      if (!mobile.matches) onClose()
    }
    element.showModal()
    dismiss.current?.focus({ preventScroll: true })
    mobile.addEventListener('change', onResize)
    return () => {
      mobile.removeEventListener('change', onResize)
      element.close()
      if (trigger?.isConnected && trigger.getClientRects().length)
        trigger.focus({ preventScroll: true })
    }
  }, [open, onClose, opener])

  function cycle(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.key !== 'Tab') return
    const controls = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), a[href]'),
    ).filter((node) => node.tabIndex >= 0 && node.getClientRects().length)
    const first = controls[0],
      last = controls.at(-1)
    if (
      (event.shiftKey && document.activeElement === first) ||
      (!event.shiftKey && document.activeElement === last)
    ) {
      event.preventDefault()
      ;(event.shiftKey ? last : first)?.focus()
    }
  }
  const sidebar = (
    <aside
      id="workspace-navigation"
      className={open ? 'sidebar mobile-open' : 'sidebar'}
      onClick={(event) => {
        if (open && event.target instanceof Element && event.target.closest('a,button')) onClose()
      }}
    >
      {open && (
        <button ref={dismiss} className="icon-button mobile-nav-close" aria-label="收起导航">
          <X aria-hidden="true" size={18} />
        </button>
      )}
      {children}
    </aside>
  )
  return open ? (
    <dialog
      ref={dialog}
      className="navigation-dialog"
      aria-label="创作空间导航"
      onKeyDown={cycle}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
    >
      <button className="sidebar-scrim" aria-label="关闭导航" tabIndex={-1} onClick={onClose} />
      {sidebar}
    </dialog>
  ) : (
    sidebar
  )
}
