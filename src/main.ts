import {
  AudioInputSource,
  CreateStartUpPageContainer,
  MenuContainerProperty,
  MenuItemProperty,
  OsEventTypeList,
  RebuildPageContainer,
  TextContainerProperty,
  TextContainerUpgrade,
  waitForEvenAppBridge,
} from '@evenrealities/even_hub_sdk'

import { createBridgeStt, type SttClient } from './asr/stt'
import { splitByBytes, truncateToBytes } from './pagination'
import { BridgeError, getAgents, getConversation, getHealth, queueConversation } from './serendipity'
import { loadSettings, saveSettings, type Settings } from './settings'

/**
 * Serendipity for Even G2.
 *
 * The web page renders on the phone inside the Even App WebView; the glasses
 * only receive the containers declared below. Canvas is 576x288 per eye, 4-bit
 * greyscale, no background fill, and exactly one container may hold
 * `isEventCapture: 1`.
 *
 * Voice capture follows the official `asr` template: `audioControl(true,
 * AudioInputSource.Glasses)` starts the mic and PCM arrives on
 * `event.audioEvent.audioPcm`. Instead of streaming to a hosted STT provider,
 * the buffer is POSTed to `queue_bridge.py`, which transcribes locally with
 * faster-whisper and writes the conversation_queue file.
 */

const HEADER = { id: 1, name: 'header' } as const
const BODY = { id: 2, name: 'body' } as const

const REFRESH_INTERVAL_MS = 30_000
const POLL_INTERVAL_MS = 2_000
const REPLY_TIMEOUT_MS = 180_000
const MIN_RECORDING_SECONDS = 0.3

// The host rejects textContainerUpgrade content above 999 bytes, so long
// replies are paginated rather than truncated.
const MAX_CONTENT_BYTES = 999

// Contextual menu: the OS caps it at 10 items and 32 UTF-8 bytes per label.
// Each page spends one slot on "New conversation", one on "Close app" and one
// on "More agents" or "< Back", leaving six for agents.
const MENU_NEW_CONVERSATION_ID = 1
const MENU_MORE_ID = 2
const MENU_BACK_ID = 3
const MENU_CLOSE_ID = 4
const MENU_AGENT_ID_BASE = 100
const MENU_AGENTS_PER_PAGE = 6
const MENU_LABEL_MAX_BYTES = 32

// Pinned to the front of the menu, in this order, when the agent exists.
const PRIORITY_AGENTS = [
  'Serendipity',
  'Grace',
  'Penelope',
  'Scarlett',
  'Eleanor',
  'Lydia',
  'Victoria',
  'Elara',
  'Amara',
  'Sophia',
]

type Phase = 'idle' | 'recording' | 'transcribing' | 'confirming' | 'queued' | 'replied' | 'error'

const bridge = await waitForEvenAppBridge()

let settings: Settings = await loadSettings(bridge)
let phase: Phase = 'idle'
let transcript = ''
let reply = ''
let conversationId = ''
let lastError = ''
let lastLatencyMs = 0
let lastUpdated = ''
let pending = 0
let agents: string[] = []
let menuPage = 0
let pendingMenuPage: number | null = null
let pendingMenuTimer: number | null = null
let pageIndex = 0
let pageReady = false
let stt: SttClient | null = null
let micOn = false
let recordingTimer: number | null = null
let cleanedUp = false
let sending = false

function pageTitle(): string {
  return currentScreen().title
}

function headerContent(): string {
  return `${settings.agent} / ${pageTitle()}`
}

/**
 * Agents reply in markdown and the glasses render plain text, so strip the
 * syntax that would otherwise show up literally on the display.
 */
function plainText(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]*#{1,6}[ \t]*/gm, '')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/^[ \t]*[-*+][ \t]+/gm, '- ')
    .replace(/^[ \t]*---+[ \t]*$/gm, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function replyPage(): string {
  switch (phase) {
    case 'recording':
      return `Listening...\n\n${(stt?.durationSeconds() ?? 0).toFixed(1)}s\n\nTap to stop.`
    case 'transcribing':
      return 'Transcribing...'
    case 'queued':
      return `You: ${transcript}\n\nWaiting for reply...`
    case 'confirming':
      return `Tap to send · long press for options\n\n${transcript}`
    case 'error':
      return `! ${lastError}`
    default:
      return 'Tap to speak.\n\nDouble tap to exit.'
  }
}

function replyChunks(): string[] {
  if (phase === 'replied' && reply) {
    return splitByBytes(plainText(reply), MAX_CONTENT_BYTES)
  }
  if (phase === 'confirming' && transcript) {
    return splitByBytes(replyPage(), MAX_CONTENT_BYTES)
  }
  return [replyPage()]
}

function statusPage(): string {
  return [
    `Bridge   ${settings.bridgeUrl}`,
    `Agent    ${settings.agent}`,
    `Conv     ${conversationId || 'none yet'}`,
    `Pending  ${pending}`,
    `Latency  ${lastLatencyMs} ms`,
    `Updated  ${lastUpdated || 'never'}`,
    `Error    ${lastError || 'none'}`,
  ].join('\n')
}

function helpPage(): string {
  return [
    'Tap          start / stop talking',
    'Long press   next page',
    '',
    'Tap then long press opens the',
    'menu: new conversation, agents,',
    'and Close app.',
    '',
    'After speaking: tap to send,',
    'long press to reach Discard.',
  ].join('\n')
}

interface Screen {
  title: string
  body: string
  action?: 'send' | 'discard'
}

function screens(): Screen[] {
  const chunks = replyChunks()
  const label = phase === 'confirming' ? 'Confirm' : 'Reply'
  const list: Screen[] = chunks.map((body, index) => ({
    title: chunks.length > 1 ? `${label} ${index + 1}/${chunks.length}` : label,
    body,
    action: phase === 'confirming' ? 'send' : undefined,
  }))

  if (phase === 'confirming') {
    list.push({
      title: 'Discard',
      body: 'Tap to discard this transcript.\n\nLong press to keep it.',
      action: 'discard',
    })
  }

  list.push({ title: 'Status', body: statusPage() })
  list.push({ title: 'Help', body: helpPage() })
  return list
}

function currentScreen(): Screen {
  const list = screens()
  const index = Math.min(pageIndex, list.length - 1)
  return list[index] ?? { title: 'Reply', body: replyPage() }
}

function bodyContent(): string {
  return currentScreen().body
}

// --- Contextual menu --------------------------------------------------------

function menuPageCount(): number {
  return Math.max(1, Math.ceil(agents.length / MENU_AGENTS_PER_PAGE))
}

function menuItems(): MenuItemProperty[] {
  const pageCount = menuPageCount()
  const page = Math.min(menuPage, pageCount - 1)

  const items = [new MenuItemProperty({ itemName: 'New conversation', itemID: MENU_NEW_CONVERSATION_ID })]

  if (page > 0) {
    items.push(new MenuItemProperty({ itemName: '< Back', itemID: MENU_BACK_ID }))
  }

  const start = page * MENU_AGENTS_PER_PAGE
  for (const [offset, agent] of agents.slice(start, start + MENU_AGENTS_PER_PAGE).entries()) {
    items.push(
      new MenuItemProperty({
        itemName: truncateToBytes(agent, MENU_LABEL_MAX_BYTES),
        itemID: MENU_AGENT_ID_BASE + start + offset,
      }),
    )
  }

  if (page < pageCount - 1) {
    items.push(new MenuItemProperty({ itemName: 'More agents >', itemID: MENU_MORE_ID }))
  }

  items.push(new MenuItemProperty({ itemName: 'Close app', itemID: MENU_CLOSE_ID }))

  return items
}

async function rebuildPage(): Promise<void> {
  if (!pageReady) {
    return
  }

  const rebuilt = await bridge.rebuildPageContainer(
    new RebuildPageContainer({
      containerTotalNum: 2,
      textObject: [header, body],
      menuObject: new MenuContainerProperty({ menuItems: menuItems() }),
    }),
  )

  if (!rebuilt) {
    console.error('rebuildPageContainer failed')
    setPhoneStatus('Could not rebuild the glasses page.', 'error')
    return
  }

  // A rebuild replaces the page, so force the next render to rewrite both containers.
  lastHeader = ''
  lastBody = ''
  await render()
}

/** Put the pinned agents first, then everything else in the order the bridge returned. */
function orderAgents(names: string[]): string[] {
  const available = new Set(names)
  const pinned = PRIORITY_AGENTS.filter((name) => available.has(name))
  const pinnedSet = new Set(pinned)
  return [...pinned, ...names.filter((name) => !pinnedSet.has(name))]
}

async function loadAgents(): Promise<void> {
  try {
    const response = await getAgents(settings.bridgeUrl)
    agents = orderAgents(response.agent_names)
  } catch {
    agents = []
  }

  menuPage = 0
}

function startNewConversation(): void {
  conversationId = ''
  reply = ''
  transcript = ''
  phase = 'idle'
  pageIndex = 0
  setPhoneStatus(`New conversation with ${settings.agent}.`, 'ok')
  void render()
}

async function selectAgent(agent: string): Promise<void> {
  if (agent === settings.agent) {
    startNewConversation()
    return
  }

  try {
    settings = await saveSettings(bridge, { bridgeUrl: settings.bridgeUrl, agent })
    conversationId = ''
    reply = ''
    transcript = ''
    phase = 'idle'
    pageIndex = 0
    if (agentInput) {
      agentInput.value = settings.agent
    }
    setPhoneStatus(`Agent is now ${settings.agent}.`, 'ok')
    await render()
  } catch (error) {
    setPhoneStatus(`Could not switch agent: ${String(error)}`, 'error')
  }
}

function queueMenuPage(page: number): void {
  pendingMenuPage = page

  if (pendingMenuTimer !== null) {
    window.clearTimeout(pendingMenuTimer)
  }

  // The host delivers FOREGROUND_EXIT_EVENT when the overlay closes; fall back
  // to a timer in case an older host does not.
  pendingMenuTimer = window.setTimeout(() => {
    pendingMenuTimer = null
    applyPendingMenuPage()
  }, 600)
}

function applyPendingMenuPage(): void {
  if (pendingMenuPage === null) {
    return
  }

  if (pendingMenuTimer !== null) {
    window.clearTimeout(pendingMenuTimer)
    pendingMenuTimer = null
  }

  menuPage = pendingMenuPage
  pendingMenuPage = null
  void rebuildPage()
}

function handleMenuClick(itemID: number): void {
  if (itemID === MENU_NEW_CONVERSATION_ID) {
    startNewConversation()
    return
  }

  if (itemID === MENU_CLOSE_ID) {
    // Mode 1 shows the system exit-confirmation dialog.
    void bridge.shutDownPageContainer(1)
    return
  }

  if (itemID === MENU_MORE_ID) {
    queueMenuPage(Math.min(menuPage + 1, menuPageCount() - 1))
    return
  }

  if (itemID === MENU_BACK_ID) {
    queueMenuPage(Math.max(menuPage - 1, 0))
    return
  }

  const agent = agents[itemID - MENU_AGENT_ID_BASE]
  if (agent) {
    void selectAgent(agent)
  }
}

const statusEl = document.querySelector<HTMLParagraphElement>('#status')
const bridgeInput = document.querySelector<HTMLInputElement>('#bridge-url')
const agentInput = document.querySelector<HTMLInputElement>('#agent')
const messageInput = document.querySelector<HTMLTextAreaElement>('#message')
const sendButton = document.querySelector<HTMLButtonElement>('#send')

function setPhoneStatus(message: string, state: 'ok' | 'error' | 'idle' = 'idle'): void {
  if (!statusEl) {
    return
  }
  statusEl.textContent = message
  statusEl.dataset.state = state
}

let lastHeader = ''
let lastBody = ''

async function render(): Promise<void> {
  if (!pageReady) {
    return
  }

  const header = headerContent()
  if (header !== lastHeader) {
    lastHeader = header
    await bridge.textContainerUpgrade(
      new TextContainerUpgrade({
        containerID: HEADER.id,
        containerName: HEADER.name,
        content: header,
      }),
    )
  }

  const body = bodyContent()
  if (body !== lastBody) {
    lastBody = body
    await bridge.textContainerUpgrade(
      new TextContainerUpgrade({
        containerID: BODY.id,
        containerName: BODY.name,
        content: body,
      }),
    )
  }
}

async function refresh(): Promise<void> {
  const startedAt = performance.now()
  try {
    const health = await getHealth(settings.bridgeUrl)
    pending = health.pending
    lastError = ''
  } catch (error) {
    pending = 0
    lastError = error instanceof BridgeError ? error.message : String(error)
  } finally {
    lastLatencyMs = Math.round(performance.now() - startedAt)
    lastUpdated = new Date().toLocaleTimeString()
  }

  if (lastError) {
    setPhoneStatus(lastError, 'error')
  } else {
    setPhoneStatus(`Bridge reachable, ${pending} file(s) queued.`, 'ok')
  }

  await render()
}

async function send(): Promise<void> {
  const content = messageInput?.value.trim() ?? ''
  if (!content) {
    setPhoneStatus('Type a message first.', 'error')
    return
  }

  if (messageInput) {
    messageInput.value = ''
  }

  await queueText(content)
}

async function queueText(content: string): Promise<void> {
  const queuedAt = Date.now() / 1000
  const startedAt = performance.now()

  try {
    const response = await queueConversation(settings.bridgeUrl, {
      agent: settings.agent,
      content,
      conversation_id: conversationId,
    })
    conversationId = response.conversation_id
    transcript = content
    phase = 'queued'
    lastError = ''
    pageIndex = 0
    pending += 1
    setPhoneStatus(`Queued for ${response.agent}.`, 'ok')
  } catch (error) {
    phase = 'error'
    lastError = error instanceof BridgeError ? error.message : String(error)
    setPhoneStatus(lastError, 'error')
  } finally {
    lastLatencyMs = Math.round(performance.now() - startedAt)
    lastUpdated = new Date().toLocaleTimeString()
  }

  await render()

  if (phase === 'queued') {
    void pollForReply(queuedAt)
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function pollForReply(since: number): Promise<void> {
  const deadline = Date.now() + REPLY_TIMEOUT_MS

  while (Date.now() < deadline && conversationId && phase === 'queued') {
    await sleep(POLL_INTERVAL_MS)
    try {
      const snapshot = await getConversation(settings.bridgeUrl, {
        agent: settings.agent,
        conversation_id: conversationId,
        since,
      })
      if (snapshot.has_new_reply && snapshot.last_agent_message) {
        reply = snapshot.last_agent_message
        phase = 'replied'
        pageIndex = 0
        lastUpdated = new Date().toLocaleTimeString()
        setPhoneStatus('Reply received.', 'ok')
        await render()
        return
      }
    } catch {
      // The conversation file may not exist yet, or the agent is still working.
    }
  }

  if (phase === 'queued') {
    phase = 'idle'
    setPhoneStatus('No reply yet. Check the Status page.', 'error')
    await render()
  }
}

async function startRecording(): Promise<void> {
  if (!pageReady || phase === 'recording' || phase === 'transcribing') {
    return
  }

  stt?.close()
  stt = createBridgeStt(settings.bridgeUrl, (error) => {
    lastError = error instanceof BridgeError ? error.message : String(error)
  })

  phase = 'recording'
  lastError = ''
  // The reply may have been paginated; jump back to the first screen so the
  // recording state is what you see.
  pageIndex = 0

  try {
    await bridge.audioControl(true, AudioInputSource.Glasses)
  } catch (error) {
    stt?.close()
    stt = null
    phase = 'error'
    lastError = error instanceof BridgeError ? error.message : String(error)
    setPhoneStatus(lastError, 'error')
    await render()
    return
  }

  micOn = true

  recordingTimer = window.setInterval(() => {
    void render()
  }, 1000)

  setPhoneStatus('Recording from the glasses microphone.', 'ok')
  await render()
}

async function stopRecording(): Promise<void> {
  if (!micOn) {
    return
  }

  await bridge.audioControl(false)
  micOn = false

  if (recordingTimer !== null) {
    window.clearInterval(recordingTimer)
    recordingTimer = null
  }

  const client = stt
  stt = null

  if (!client) {
    phase = 'idle'
    await render()
    return
  }

  if (client.durationSeconds() < MIN_RECORDING_SECONDS) {
    client.close()
    phase = 'idle'
    setPhoneStatus('Too short, try again.', 'error')
    await render()
    return
  }

  phase = 'transcribing'
  await render()

  try {
    const text = (await client.finish()).trim()
    if (!text) {
      phase = 'idle'
      setPhoneStatus('Nothing recognised.', 'error')
      await render()
      return
    }
    transcript = text
    phase = 'confirming'
    pageIndex = 0
    setPhoneStatus('Check the transcript on the glasses, then tap to send.', 'ok')
    await render()
  } catch (error) {
    phase = 'error'
    lastError = error instanceof BridgeError ? error.message : String(error)
    setPhoneStatus(lastError, 'error')
    await render()
  }
}

async function confirmTranscript(): Promise<void> {
  if (phase !== 'confirming' || !transcript || sending) {
    return
  }

  sending = true
  try {
    await queueText(transcript)
  } finally {
    sending = false
  }
}

function discardTranscript(): void {
  if (phase !== 'confirming') {
    return
  }

  transcript = ''
  phase = 'idle'
  pageIndex = 0
  setPhoneStatus('Transcript discarded.', 'idle')
  void render()
}

function cleanup(): void {
  if (cleanedUp) {
    return
  }
  cleanedUp = true
  void bridge.audioControl(false)
  if (recordingTimer !== null) {
    window.clearInterval(recordingTimer)
    recordingTimer = null
  }
  if (pendingMenuTimer !== null) {
    window.clearTimeout(pendingMenuTimer)
    pendingMenuTimer = null
  }
  stt?.close()
  stt = null
  unsubscribe()
}

// --- Glasses page -----------------------------------------------------------

const header = new TextContainerProperty({
  xPosition: 0,
  yPosition: 0,
  width: 576,
  height: 32,
  borderWidth: 1,
  borderColor: 4,
  paddingLength: 4,
  containerID: HEADER.id,
  containerName: HEADER.name,
  content: headerContent(),
  textColor: 4,
  isEventCapture: 0,
})

const body = new TextContainerProperty({
  xPosition: 0,
  yPosition: 36,
  width: 576,
  height: 248,
  borderWidth: 1,
  borderColor: 4,
  paddingLength: 6,
  containerID: BODY.id,
  containerName: BODY.name,
  content: bodyContent(),
  textColor: 3,
  isEventCapture: 1,
})

const result = await bridge.createStartUpPageContainer(
  new CreateStartUpPageContainer({
    containerTotalNum: 2,
    textObject: [header, body],
  }),
)

if (result === 0) {
  pageReady = true
} else {
  // 1 = invalid params, 2 = oversize, 3 = out of memory
  console.error('createStartUpPageContainer failed with result code', result)
  setPhoneStatus(`Glasses page failed to open (code ${result}).`, 'error')
}

await loadAgents()
await rebuildPage()

// --- Input ------------------------------------------------------------------

// Reads the event type out of one envelope.
//
// CLICK_EVENT is 0 and protobuf omits zero-value fields, so a single tap
// arrives as an envelope with no `eventType` at all. The default has to be
// resolved INSIDE the envelope check — flattening this to
// `event.sysEvent?.eventType ?? CLICK_EVENT` would read CLICK on events that
// carry no sysEvent, and every audio frame would fire the tap handler.
function eventTypeOf(envelope?: { eventType?: OsEventTypeList }): OsEventTypeList | null {
  if (!envelope) {
    return null
  }
  return envelope.eventType ?? OsEventTypeList.CLICK_EVENT
}

const unsubscribe = bridge.onEvenHubEvent((event) => {
  // Menu clicks are their own top-level field and ignore isEventCapture.
  const menuItemID = event.menuItemClickEvent?.itemID
  if (menuItemID !== undefined) {
    handleMenuClick(menuItemID)
    return
  }

  const pcm = event.audioEvent?.audioPcm
  if (pcm) {
    stt?.sendPcm(pcm)
  }

  const sysType = eventTypeOf(event.sysEvent)
  const textType = eventTypeOf(event.textEvent)

  // The menu overlay closed. Apply a queued menu-page change now that the
  // overlay is gone, so the rebuild registers the new menu cleanly.
  if (sysType === OsEventTypeList.FOREGROUND_EXIT_EVENT || textType === OsEventTypeList.FOREGROUND_EXIT_EVENT) {
    applyPendingMenuPage()
    return
  }

  if (sysType === OsEventTypeList.LONG_PRESS_EVENT || textType === OsEventTypeList.LONG_PRESS_EVENT) {
    pageIndex = (pageIndex + 1) % screens().length
    void render()
    return
  }

  if (sysType === OsEventTypeList.CLICK_EVENT || textType === OsEventTypeList.CLICK_EVENT) {
    if (phase === 'recording') {
      void stopRecording()
      return
    }

    if (phase === 'confirming') {
      const action = currentScreen().action
      if (action === 'discard') {
        discardTranscript()
      } else if (action === 'send') {
        void confirmTranscript()
      }
      return
    }

    void startRecording()
    return
  }

  if (sysType === OsEventTypeList.SYSTEM_EXIT_EVENT || sysType === OsEventTypeList.ABNORMAL_EXIT_EVENT) {
    cleanup()
  }
})

window.addEventListener('beforeunload', cleanup)

// --- Phone-side settings ----------------------------------------------------

if (bridgeInput) {
  bridgeInput.value = settings.bridgeUrl
}

if (agentInput) {
  agentInput.value = settings.agent
}

sendButton?.addEventListener('click', () => {
  void send()
})

messageInput?.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
    event.preventDefault()
    void send()
  }
})

for (const input of [bridgeInput, agentInput]) {
  input?.addEventListener('change', () => {
    void (async () => {
      try {
        const previousAgent = settings.agent
        settings = await saveSettings(bridge, {
          bridgeUrl: bridgeInput?.value ?? settings.bridgeUrl,
          agent: agentInput?.value ?? settings.agent,
        })
        if (settings.agent !== previousAgent) {
          conversationId = ''
        }
        if (bridgeInput) {
          bridgeInput.value = settings.bridgeUrl
        }
        if (agentInput) {
          agentInput.value = settings.agent
        }
        setPhoneStatus(`Saved. Agent is ${settings.agent}.`, 'ok')
        await loadAgents()
        await rebuildPage()
        await refresh()
      } catch (error) {
        setPhoneStatus(`Could not save settings: ${String(error)}`, 'error')
      }
    })()
  })
}

await refresh()
setInterval(() => {
  void refresh()
}, REFRESH_INTERVAL_MS)
