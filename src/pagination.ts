/**
 * Byte-aware text pagination for the glasses display.
 *
 * The host rejects `textContainerUpgrade` content above 999 bytes, so long
 * agent replies are split across pages instead of being truncated. Splits
 * happen on line boundaries where possible and on character boundaries when a
 * single line is too long, so multi-byte characters are never cut in half.
 */

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length
}

/** Split a single over-long line on character boundaries. */
export function hardSplit(line: string, maxBytes: number): string[] {
  const parts: string[] = []
  let current = ''
  let currentBytes = 0

  for (const char of line) {
    const charBytes = byteLength(char)
    if (current && currentBytes + charBytes > maxBytes) {
      parts.push(current)
      current = ''
      currentBytes = 0
    }
    current += char
    currentBytes += charBytes
  }

  if (current) {
    parts.push(current)
  }

  return parts
}

/** Truncate text so its UTF-8 encoding fits within maxBytes. */
export function truncateToBytes(text: string, maxBytes: number): string {
  if (byteLength(text) <= maxBytes) {
    return text
  }

  return hardSplit(text, maxBytes)[0] ?? ''
}

/** Pack text into chunks that each fit the host's content byte limit. */
export function splitByBytes(text: string, maxBytes: number): string[] {
  if (byteLength(text) <= maxBytes) {
    return [text]
  }

  const chunks: string[] = []
  let current = ''
  let hasCurrent = false

  const flush = () => {
    if (hasCurrent && current !== '') {
      chunks.push(current)
    }
    current = ''
    hasCurrent = false
  }

  for (const line of text.split('\n')) {
    const candidate = hasCurrent ? `${current}\n${line}` : line

    if (byteLength(candidate) <= maxBytes) {
      current = candidate
      hasCurrent = true
      continue
    }

    flush()

    if (byteLength(line) <= maxBytes) {
      current = line
      hasCurrent = true
      continue
    }

    const parts = hardSplit(line, maxBytes)
    chunks.push(...parts.slice(0, -1))
    current = parts[parts.length - 1] ?? ''
    hasCurrent = current !== ''
  }

  flush()

  return chunks
}
