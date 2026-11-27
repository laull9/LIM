let current: (() => void) | undefined

export function pauseAllVoicePlayers() {
  const pause = current
  current = undefined
  pause?.()
}

export function claimVoicePlayback(pause: () => void) {
  if (current === pause) return
  pauseAllVoicePlayers()
  current = pause
}

export function releaseVoicePlayback(pause: () => void) {
  if (current === pause) current = undefined
}
