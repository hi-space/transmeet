/** Keep evidence from the beginning, middle and end when matching a recording to an invitation. */
export function scheduleExcerpt(transcript: string): string {
  if (transcript.length <= 8000) return transcript
  const middle = Math.floor(transcript.length / 2)
  return [
    transcript.slice(0, 2600),
    transcript.slice(middle - 1300, middle + 1300),
    transcript.slice(-2600),
  ].join('\n…\n')
}
