import assert from 'node:assert/strict'
import test from 'node:test'
import { hasImageReference, readImageReference } from './image-context.ts'
import { startMediaImageDrag } from './media-image-actions.ts'

test('startMediaImageDrag transfers a media image reference and cleans it up on release', () => {
  const values = new Map<string, string>()
  const data = {
    effectAllowed: 'none' as DataTransfer['effectAllowed'],
    get types() { return Array.from(values.keys()) },
    setData(type: string, value: string) { values.set(type, value) },
    getData(type: string) { return values.get(type) ?? '' },
  }
  const file = new File([new Uint8Array([137, 80, 78, 71])], 'photo.png', { type: 'image/png' })
  const release = startMediaImageDrag(data, 'media:web:test:uploads/photo.png', file)
  assert.equal(data.effectAllowed, 'copy')
  assert.equal(hasImageReference(data), true)
  const reference = readImageReference(data)
  assert.equal(reference?.sourceKey, 'media:web:test:uploads/photo.png')
  assert.equal(reference?.file, file)
  release()
  assert.throws(() => readImageReference(data), /no longer available/i)
})
