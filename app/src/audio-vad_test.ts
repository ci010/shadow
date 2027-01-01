import assert from 'node:assert/strict'
import test from 'node:test'
import { SpeechSegments } from './audio-vad.ts'

test('dictation bounds pre-roll, rejects short bursts, trims pauses and caps uninterrupted speech', () => {
  const lengths: number[] = []
  let voice = false
  const segments = new SpeechSegments(() => voice, wav => lengths.push((wav.size - 44) / 640))
  function frames(n: number, speech: boolean) {
    voice = speech
    segments.push(new Float32Array(n * 320), 16000)
  }
  // Prime the stateful resampler with its 27-sample lookahead.
  segments.push(new Float32Array(27), 16000)
  frames(100, false); frames(11, true); frames(35, false)
  assert.deepEqual(lengths, [])
  frames(50, false); frames(12, true); frames(34, false)
  assert.deepEqual(lengths, [])
  frames(1, false)
  assert.deepEqual(lengths, [15 + 12 + 10])
  frames(1000, true)
  assert.deepEqual(lengths, [37, 1000])
  frames(20, true); segments.finish(); segments.finish()
  assert.deepEqual(lengths, [37, 1000, 20])
})

test('realtime keeps 640 ms of onset, splits after 300 ms and caps at 15 s without repeating audio', () => {
  const lengths: number[] = []
  let voice = false
  const segments = new SpeechSegments(() => voice, wav => lengths.push((wav.size - 44) / 640), 'realtime')
  function frames(n: number, speech: boolean) {
    voice = speech
    segments.push(new Float32Array(n * 320), 16000)
  }
  segments.push(new Float32Array(27), 16000)
  frames(9, true); frames(15, false)
  frames(80, false); frames(10, true); frames(14, false)
  assert.deepEqual(lengths, [])
  frames(1, true); frames(15, false)
  assert.deepEqual(lengths, [32 + 10 + 14 + 1 + 15])
  frames(750, true); frames(15, false); segments.finish()
  assert.deepEqual(lengths, [72, 750])
})
