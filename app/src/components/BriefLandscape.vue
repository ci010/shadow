<template>
  <!-- A small ink landscape for the masthead. Not a chart or a progress meter. -->
  <svg aria-hidden="true" focusable="false" viewBox="0 0 540 104" fill="none">
    <circle cx="365" cy="44" r="27" fill="color-mix(in srgb, var(--c-amber) 75%, var(--c-bg-card))" />
    <path d="M0 104 54 99 92 89 111 91 155 73 169 75 193 62 203 65 235 49 260 60 302 40 336 54 349 52 396 72 452 58 510 64 540 76V104Z" fill="var(--c-bg-card)" />
    <path d="M0 104 54 99 92 89 111 91 155 73 169 75 193 62 203 65 235 49 260 60 302 40 336 54 349 52 396 72 452 58 510 64 540 76V104Z" fill="currentColor" opacity=".18" />
    <path d="m119 104 53-10 21-9 31-5 50-18 17 4 17-6 47 14 30-11 17 3 53-25 30 10 25-12 30 11v54Z" fill="currentColor" opacity=".32" />
    <path d="M32 104 Q111 100 152 90 T237 86 Q310 97 374 76 T492 77 L540 88V104Z" fill="var(--c-bg-card)" />
    <g stroke="currentColor" stroke-width="1.1">
      <path v-for="n in 13" :key="n" :d="`M${30 + n * 11} 104 Q118 ${99 + n * 1.2} 152 ${89 + n * 2.4} T237 ${85 + n * 2} Q310 ${96 + n * 1.6} 374 ${75 + n * 1.9} T492 ${76 + n * 2} L540 ${87 + n * 2}`" />
    </g>
    <path d="M317 104 364 97 401 91 439 76 459 76 490 61 503 62 540 45V104Z" fill="currentColor" />
    <path d="M172 45q7-2 11 3 2-6 10-7m20-14q6 0 8 4 3-4 8-4m-33 9q4-1 7 2 2-4 6-4" stroke="var(--c-text-body)" stroke-width="1.6" stroke-linecap="round" />
  </svg>
</template>

<style scoped>
svg { display: block; width: 100%; color: var(--c-primary); overflow: hidden; }
</style>
