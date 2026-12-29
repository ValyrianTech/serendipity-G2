/**
 * Client for the local queue bridge (`queue_bridge.py`).
 *
 * The Even G2 app runs in a WebView on the phone: it cannot write files, and
 * `AddMessage` is a SignedMessage trigger that needs the hot wallet private key.
 * The bridge accepts a POST and drops a queue file that
 * `workflows/conversation_queue_monitor.py` picks up, signs and runs.
 *
 * Two gates apply to every request made from the Even App WebView:
 *
 *   1. Even-side whitelist - the bridge origin must be listed in
 *      `app.json` -> `permissions[].whitelist`. Blocked requests never leave the
 *      WebView, so they surface as an opaque fetch rejection.
 *   2. Browser CORS - the WebView engine enforces standard CORS. The bridge
 *      answers `OPTIONS` and sends `Access-Control-Allow-Origin`.
 *
 * The whitelist is not a CORS bypass. Both have to be right.
 */

export interface QueueConversationRequest {
  agent: string
  content: string
  conversation_id?: string
  folder_name?: string
  sender?: string
}

export interface QueueConversationResponse {
  success: boolean
  agent: string
  conversation_id: string
  folder_name: string
  is_new_conversation: boolean
  queue_file: string
}

export interface BridgeHealth {
  status: string
  queue_dir: string
  pending: number
}

export interface TranscriptionResult {
  text: string
  duration_seconds: number
  calculation_time: number
}

export interface AgentsResponse {
  agent_names: string[]
}

export interface ConversationSnapshot {
  conversation_id: string
  agent: string
  folder_name: string
  message_count: number
  last_user_message: string
  last_agent_message: string
  last_agent_timestamp: number | null
  has_new_reply: boolean
}

export type BridgeErrorKind = 'blocked' | 'http' | 'payload'

export class BridgeError extends Error {
  readonly kind: BridgeErrorKind

  constructor(message: string, kind: BridgeErrorKind) {
    super(message)
    this.name = 'BridgeError'
    this.kind = kind
  }
}

const DEFAULT_TIMEOUT_MS = 8000

async function request<T>(
  baseUrl: string,
  path: string,
  init: RequestInit = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<T> {
  const url = `${baseUrl}${path}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  let response: Response
  try {
    response = await fetch(url, { ...init, signal: controller.signal })
  } catch (error) {
    const reason = error instanceof DOMException && error.name === 'AbortError' ? 'timed out' : 'was blocked'
    throw new BridgeError(
      `${url} ${reason}. Check the app.json network whitelist and the bridge CORS headers.`,
      'blocked',
    )
  } finally {
    clearTimeout(timer)
  }

  const text = await response.text()
  let payload: unknown = null

  if (text) {
    try {
      payload = JSON.parse(text)
    } catch {
      throw new BridgeError(`${url} did not return JSON.`, 'payload')
    }
  }

  if (!response.ok) {
    const detail =
      payload && typeof payload === 'object' && 'error' in payload
        ? String((payload as { error: unknown }).error)
        : `HTTP ${response.status}`
    throw new BridgeError(`${url}: ${detail}`, 'http')
  }

  return payload as T
}

/** GET /health - bridge liveness plus the number of queued files. */
export function getHealth(baseUrl: string): Promise<BridgeHealth> {
  return request<BridgeHealth>(baseUrl, '/health')
}

/** POST /queue - write a conversation_queue file for the monitor to pick up. */
export function queueConversation(
  baseUrl: string,
  body: QueueConversationRequest,
): Promise<QueueConversationResponse> {
  return request<QueueConversationResponse>(baseUrl, '/queue', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

/**
 * POST /transcribe - raw PCM s16le @ 16 kHz mono in, transcript out.
 *
 * The first call after the bridge starts also loads the whisper model, so the
 * timeout is generous.
 */
export function transcribePcm(baseUrl: string, pcm: Uint8Array): Promise<TranscriptionResult> {
  // `pcm` is normally a freshly merged buffer, but slice anyway so a caller
  // passing a view over a larger ArrayBuffer cannot leak neighbouring bytes.
  const body = pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength) as ArrayBuffer

  return request<TranscriptionResult>(
    baseUrl,
    '/transcribe',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body,
    },
    60_000,
  )
}

/** GET /agents - agent names available under Serendipity's agents directory. */
export function getAgents(baseUrl: string): Promise<AgentsResponse> {
  return request<AgentsResponse>(baseUrl, '/agents')
}

/** GET /conversation - latest user and agent message for a conversation. */
export function getConversation(
  baseUrl: string,
  params: { agent: string; conversation_id: string; folder_name?: string; since?: number },
): Promise<ConversationSnapshot> {
  const query = new URLSearchParams({
    agent: params.agent,
    conversation_id: params.conversation_id,
  })
  if (params.folder_name) {
    query.set('folder_name', params.folder_name)
  }
  if (params.since !== undefined) {
    query.set('since', String(params.since))
  }
  return request<ConversationSnapshot>(baseUrl, `/conversation?${query.toString()}`)
}
