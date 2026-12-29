/**
 * Speech-to-text client for the G2 microphone.
 *
 * Adapted from the official `asr` template
 * (github.com/even-realities/evenhub-templates/tree/main/asr). That template
 * streams PCM to a hosted STT provider through `startSttStream`, which is a
 * blank stub you are expected to fill in. This variant batches instead, because
 * `queue_bridge.py` transcribes locally with faster-whisper — no API key, no
 * third-party host to whitelist.
 *
 * The G2 mic emits PCM s16le @ 16 kHz mono via `bridge.audioControl(true)`.
 * Each `onEvenHubEvent` callback carrying `audioEvent.audioPcm` delivers a
 * chunk of roughly 100 ms (3,200 bytes).
 */

import { transcribePcm } from '../serendipity'

const SAMPLE_RATE = 16000
const SAMPLE_WIDTH = 2
const CHANNELS = 1

export interface SttClient {
  /** Append a PCM chunk. Safe to call with an empty array. */
  sendPcm(chunk: Uint8Array): void
  /** Seconds of audio captured so far. */
  durationSeconds(): number
  /** Stop capturing and resolve with the transcript. */
  finish(): Promise<string>
  /** Drop the buffer without transcribing. */
  close(): void
}

function mergeChunks(chunks: Uint8Array[], totalBytes: number): Uint8Array {
  const merged = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.length
  }
  return merged
}

export function createBridgeStt(bridgeUrl: string, onError?: (error: unknown) => void): SttClient {
  const chunks: Uint8Array[] = []
  let totalBytes = 0

  return {
    sendPcm(chunk) {
      if (!chunk || chunk.length === 0) {
        return
      }
      chunks.push(chunk)
      totalBytes += chunk.length
    },

    durationSeconds() {
      return totalBytes / (SAMPLE_RATE * SAMPLE_WIDTH * CHANNELS)
    },

    async finish() {
      const pcm = mergeChunks(chunks, totalBytes)
      chunks.length = 0
      totalBytes = 0

      if (pcm.length === 0) {
        return ''
      }

      try {
        const result = await transcribePcm(bridgeUrl, pcm)
        return result.text
      } catch (error) {
        onError?.(error)
        throw error
      }
    },

    close() {
      chunks.length = 0
      totalBytes = 0
    },
  }
}
