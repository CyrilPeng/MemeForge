import { dogSvg } from '../../shared/sticker-illustration.mjs'

export default function Artwork({
  index = 0,
  label = '',
  className = '',
  character = '',
}: {
  index?: number
  label?: string
  className?: string
  character?: string
}) {
  return (
    <span
      className={`demo-art ${className}`}
      role="img"
      aria-label={label || '柴犬插画'}
      dangerouslySetInnerHTML={{ __html: dogSvg(index, label, character) }}
    />
  )
}
