type AudioSessionHost = { audioSession?: { type: string } }
export type CaptureInterruption = 'interrupted' | 'ended' | null

/** Opt into simultaneous capture/playback where the browser exposes Audio Session. */
export function configureCaptureSession(host: AudioSessionHost): () => void {
  const session = host.audioSession
  if (!session) return () => {}
  const previous = session.type
  try {
    session.type = 'play-and-record'
  } catch {
    return () => {}
  }
  return () => {
    try {
      if (session.type === 'play-and-record') session.type = previous
    } catch {
      // Session policy can change while the browser is suspending the page.
    }
  }
}

/** Observe actual capture state; being hidden alone does not mean recording stopped. */
export function monitorCapture(
  context: AudioContext,
  streams: MediaStream[],
  onInterruption: (reason: CaptureInterruption) => void
): () => void {
  const tracks = streams.flatMap((stream) => stream.getAudioTracks())
  let disposed = false
  let resuming = false
  let attemptedRecovery = false
  const check = () => {
    if (disposed) return
    const ended = tracks.some((track) => track.readyState === 'ended') || context.state === 'closed'
    const canCapture = tracks.some(
      (track) => track.readyState === 'live' && track.enabled !== false && !track.muted
    )
    if (context.state === 'running') attemptedRecovery = false
    onInterruption(
      ended
        ? 'ended'
        : context.state !== 'running' || tracks.some((track) => track.muted)
          ? 'interrupted'
          : null
    )
    if (!ended && !resuming && !attemptedRecovery && context.state !== 'running' && canCapture) {
      // An active microphone can outlive page visibility. Try to keep processing
      // it in the background, without looping if browser policy rejects resume.
      attemptedRecovery = true
      resuming = true
      void context
        .resume()
        .catch(() => {})
        .finally(() => {
          resuming = false
          if (!disposed && context.state === 'running') check()
        })
    }
  }
  const retry = () => {
    attemptedRecovery = false
    check()
  }
  context.addEventListener('statechange', check)
  document.addEventListener('visibilitychange', retry)
  window.addEventListener('focus', retry)
  for (const track of tracks) {
    for (const event of ['mute', 'ended']) track.addEventListener(event, check)
    track.addEventListener('unmute', retry)
  }
  check()
  return () => {
    disposed = true
    context.removeEventListener('statechange', check)
    document.removeEventListener('visibilitychange', retry)
    window.removeEventListener('focus', retry)
    for (const track of tracks) {
      for (const event of ['mute', 'ended']) track.removeEventListener(event, check)
      track.removeEventListener('unmute', retry)
    }
  }
}
