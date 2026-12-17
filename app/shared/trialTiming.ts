export const TRIAL_FPS = 24
export const MIN_TRIAL_SECONDS = 0.5
export const MAX_TRIAL_SECONDS = 120

// Generated clips reserve six source frames at each end of the 15-second limit.
export function maxTrialShotSeconds(localVideo: boolean) {
  return localVideo ? 15 : 14.5
}

export function trialFrame(seconds: number) {
  const frames = seconds * TRIAL_FPS
  // Decimal cut points can sum to just below an exact half frame in binary.
  return Math.round(frames + Math.abs(frames) * Number.EPSILON * 4)
}
