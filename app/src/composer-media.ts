export type MediaPicker = 'library' | 'photo' | 'video' | 'audio' | 'files'

/** Reuse the persistent draft input: the sheet disappears before the picker returns. */
export function configurePicker(input: HTMLInputElement, mode: MediaPicker, filesAccept = '') {
  input.value = ''
  input.multiple = mode === 'library' || mode === 'files'
  input.accept = mode === 'files' ? filesAccept : mode === 'video' ? 'video/*' : mode === 'audio' ? 'audio/*' : 'image/*'
  if (input.multiple) input.removeAttribute('capture')
  else input.setAttribute('capture', mode === 'audio' ? 'user' : 'environment')
}

export function recordingFile(chunks: Blob[], mime: string) {
  const type = (chunks[0]?.type || mime).split(';')[0].toLowerCase()
  const extension = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'weba'
  return new File(chunks, `recording-${Date.now()}.${extension}`, { type })
}
