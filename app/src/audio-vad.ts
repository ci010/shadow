import { Pcm16StreamConverter } from './audio-signal.ts'
import { pcmWav } from './audio-input.ts'

// WebRTC/libfvad, 20 ms mono PCM frames. See docs/audio-setup.md for provenance.
const rate = 16000, frameSize = 320
interface Fvad {
  memory: WebAssembly.Memory
  malloc(bytes: number): number
  fvad_new(): number
  fvad_set_mode(handle: number, mode: number): number
  fvad_set_sample_rate(handle: number, rate: number): number
  fvad_process(handle: number, ptr: number, length: number): number
}

export async function loadDetector(signal: AbortSignal) {
  const response = await fetch(new URL('./libfvad.wasm', import.meta.url), { signal })
  if (!response.ok) throw new Error('Unable to load libfvad')
  return createDetector(await response.arrayBuffer())
}

export async function createDetector(bytes: ArrayBuffer) {
  // One private instance per capture. No imports, shared memory or retained global state.
  const { instance } = await WebAssembly.instantiate(bytes)
  const wasm = instance.exports as unknown as Fvad
  const handle = wasm.fvad_new(), ptr = wasm.malloc(frameSize * 2)
  if (!handle || !ptr || wasm.fvad_set_mode(handle, 2) || wasm.fvad_set_sample_rate(handle, rate)) throw new Error('Invalid libfvad instance')
  const input = new Int16Array(wasm.memory.buffer, ptr, frameSize)
  return (frame: Int16Array) => {
    input.set(frame)
    const result = wasm.fvad_process(handle, ptr, frameSize)
    if (result < 0) throw new Error('Invalid libfvad frame')
    return result === 1
  }
}

// Counts are in 20 ms frames. Dictation prioritizes pauses in prose; a
// realtime utterance should reach the recognizer soon after speech ends.
const profiles = {
  dictation: { preRoll: 15, minSpeech: 12, silence: 35, trailing: 10, max: 1000 },
  realtime: { preRoll: 32, minSpeech: 10, silence: 15, trailing: 15, max: 750 },
} as const

export class SpeechSegments {
  private readonly profile: typeof profiles[keyof typeof profiles]
  private converter?: Pcm16StreamConverter
  private frame = new Int16Array(frameSize)
  private offset = 0
  private frames: Int16Array[] = []
  private voiced = 0
  private quiet = 0

  constructor(private detect: (frame: Int16Array) => boolean, private submit: (wav: Blob) => void,
    mode: keyof typeof profiles = 'dictation') {
    this.profile = profiles[mode]
  }

  push(samples: Float32Array, sampleRate: number) {
    this.converter ??= new Pcm16StreamConverter(sampleRate)
    const bytes = this.converter.push(samples)
    for (const sample of new Int16Array(bytes.buffer)) {
      this.frame[this.offset++] = sample
      if (this.offset !== frameSize) continue
      const voice = this.detect(this.frame)
      this.frames.push(this.frame)
      this.frame = new Int16Array(frameSize)
      this.offset = 0
      if (voice) { this.voiced++; this.quiet = 0 }
      else if (!this.voiced) {
        if (this.frames.length > this.profile.preRoll) this.frames.shift()
      } else this.quiet++
      if (this.quiet >= this.profile.silence || this.frames.length >= this.profile.max) this.finish()
    }
  }

  finish() {
    if (this.voiced >= this.profile.minSpeech) {
      const count = this.frames.length - Math.max(0, this.quiet - this.profile.trailing)
      const samples = new Float32Array(count * frameSize)
      for (let i = 0; i < count; i++) {
        const frame = this.frames[i]!
        for (let j = 0; j < frameSize; j++) samples[i * frameSize + j] = frame[j]! / 32768
      }
      this.submit(pcmWav(samples, rate))
    }
    this.frames = []
    this.voiced = this.quiet = 0
  }
}
