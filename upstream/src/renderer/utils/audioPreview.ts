export function isTruncatedAudioDuration(actualMs: number, expectedMs: number): boolean {
  return Number.isFinite(actualMs) && Number.isFinite(expectedMs) &&
    actualMs > 0 && expectedMs >= 90_000 && actualMs * 100 < expectedMs * 55;
}

export function isRestrictedAudioPreview(
  audio: { freeTrialInfo?: unknown; time?: unknown; dt?: unknown } | null | undefined,
  expectedMs = 0
): boolean {
  return audio != null && (
    audio.freeTrialInfo != null ||
    isTruncatedAudioDuration(Number(audio.time), expectedMs || Number(audio.dt))
  );
}
