/** LIM 品牌标记 */
export function WaveMark({ size = 36, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" className={className} role="img" aria-label="LIM">
      <rect width="32" height="32" rx="9" fill="var(--tide)" />
      <path d="M5 15c2.8-4 5.6-4 8.4 0s5.6 4 8.4 0 3.6-3 5.2 0" stroke="#fff" strokeWidth="2.6" fill="none" strokeLinecap="round" />
      <path d="M5 22c2.8-4 5.6-4 8.4 0s5.6 4 8.4 0 3.6-3 5.2 0" stroke="var(--coral)" strokeWidth="2.6" fill="none" strokeLinecap="round" />
    </svg>
  )
}

/** 细波浪装饰线 */
export function WaveLine({ className, color = "currentColor" }: { className?: string; color?: string }) {
  return (
    <svg viewBox="0 0 120 8" preserveAspectRatio="none" className={className} aria-hidden="true">
      <path
        d="M0 4c5-4 10-4 15 0s10 4 15 0 10-4 15 0 10 4 15 0 10-4 15 0 10 4 15 0 10-4 15 0 10 4 15 0"
        stroke={color}
        strokeWidth="1.5"
        fill="none"
      />
    </svg>
  )
}

/** 三层柔和波纹背景 */
export function WaveStack({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 400 120" preserveAspectRatio="none" className={className} aria-hidden="true">
      <path
        d="M-30 60 C 40 20, 110 20, 180 60 S 310 100, 430 60 V120 H-30 Z"
        fill="var(--tide)"
        opacity=".16"
        style={{ animation: 'tide-wave-drift 13s ease-in-out infinite alternate' }}
      />
      <path
        d="M-30 80 C 50 45, 125 45, 200 80 S 335 115, 430 80 V120 H-30 Z"
        fill="var(--tide)"
        opacity=".26"
        style={{ animation: 'tide-wave-drift 9.5s ease-in-out infinite alternate-reverse' }}
      />
      <path
        d="M-30 100 C 60 70, 140 70, 220 100 S 345 130, 430 100 V120 H-30 Z"
        fill="var(--tide)"
        opacity=".46"
        style={{ animation: 'tide-wave-drift 7.5s ease-in-out infinite alternate' }}
      />
    </svg>
  )
}
