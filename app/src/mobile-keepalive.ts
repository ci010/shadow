import { readonly, ref } from 'vue'

const key = 'shadow.mobile.iroh.keepAliveMs'
export const keepAliveChoices = [
  { ms: 0, label: 'Disconnect immediately' },
  { ms: 30_000, label: '30 seconds' },
  { ms: 60_000, label: '1 minute' },
  { ms: 300_000, label: '5 minutes' },
  { ms: 900_000, label: '15 minutes' },
  { ms: 1_800_000, label: '30 minutes' },
  { ms: 3_600_000, label: '1 hour' },
  { ms: 7_200_000, label: '2 hours' },
  { ms: -1, label: 'As long as possible' },
] as const
function readDuration() {
  try {
    const saved = localStorage.getItem(key)
    return keepAliveChoices.find(choice => String(choice.ms) === saved)?.ms ?? 1_800_000
  } catch { return 1_800_000 }
}

// Device preference only. A WebView without writable storage keeps it until exit.
const duration = ref<number>(readDuration())
export const keepAliveMs = readonly(duration)
export function setKeepAliveMs(value: number) {
  if (!keepAliveChoices.some(choice => choice.ms === value)) return
  duration.value = value
  try { localStorage.setItem(key, String(value)) } catch { /* In-memory only */ }
}
