// Each partial has its own attack and exponential decay. Times are in seconds.
type PartialTone = [offset: number, hz: number, peak: number, attack: number, end: number]
export const questionTones: PartialTone[] = [
  [0, 659.25, 0.12, 0.012, 0.18], [0.16, 880, 0.12, 0.012, 0.18],
]
export const replyTones = {
  classic: [
    [0, 659.25, 0.12, 0.012, 0.18], [0.16, 523.25, 0.12, 0.012, 0.18],
  ],
  // A soft fifth, with the upper partials fading before the body of each note.
  felt: [
    [0, 440, 0.085, 0.009, 0.32], [0, 880.8, 0.026, 0.004, 0.14], [0, 1322, 0.008, 0.003, 0.08],
    [0.115, 659.25, 0.075, 0.012, 0.49], [0.115, 1319.6, 0.017, 0.005, 0.18],
    [0.115, 330, 0.031, 0.018, 0.42], [0.14, 661, 0.012, 0.032, 0.48],
  ],
  // A short wooden strike, with a hollow resonance below the mallet overtone.
  wood: [
    [0, 523.25, 0.119, 0.004, 0.265], [0, 522 * 4, 0.031, 0.002, 0.065],
    [0, 1445, 0.023, 0.002, 0.048], [0.003, 261.63, 0.066, 0.008, 0.21],
    [0.01, 786, 0.027, 0.006, 0.118],
  ],
  // Staggered glass harmonics over a descending major third; a soft high glint at the end.
  glass: [
    [0, 987.77, 0.063, 0.008, 0.43], [0, 992, 0.014, 0.014, 0.34], [0, 2667, 0.009, 0.003, 0.145],
    [0.092, 783.99, 0.071, 0.012, 0.62], [0.092, 1569.5, 0.012, 0.006, 0.31],
    [0.1, 392, 0.024, 0.025, 0.54], [0.188, 1174.66, 0.032, 0.023, 0.57],
    [0.202, 1177, 0.01, 0.034, 0.46],
  ],
} satisfies Record<string, PartialTone[]>
export type ReplyTone = keyof typeof replyTones
