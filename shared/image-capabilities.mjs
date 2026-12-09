// Both the project and quick-GIF flows must keep the source image on every AI frame.
export function acceptsReferenceImages(image) {
  return (
    image.protocol === 'chat-completions' || (image.protocol === 'images' && image.supportsEdits)
  )
}
