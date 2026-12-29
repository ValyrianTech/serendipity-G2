/**
 * Settings persistence for the glasses-side app.
 *
 * The Even App WebView is suspended and torn down between launches, so plain
 * `window.localStorage` is not a reliable place for setup state. The SDK's
 * bridge storage is the documented way to remember setup across launches, and
 * the QA guidelines explicitly reject apps that re-prompt for setup they have
 * already been given.
 */

const STORAGE_KEY = 'serendipity.settings'

export interface Settings {
  bridgeUrl: string
  agent: string
}

export const DEFAULT_SETTINGS: Settings = {
  bridgeUrl: 'http://192.168.0.124:5055',
  agent: 'Serendipity',
}

/** The subset of the Even App bridge this module needs. */
export interface LocalStorageBridge {
  getLocalStorage(key: string): Promise<string | null | undefined>
  setLocalStorage(key: string, value: string): Promise<unknown>
}

/** Trims whitespace and trailing slashes so paths can be appended safely. */
export function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, '')
}

export async function loadSettings(bridge: LocalStorageBridge): Promise<Settings> {
  try {
    const stored = await bridge.getLocalStorage(STORAGE_KEY)
    if (!stored) {
      return { ...DEFAULT_SETTINGS }
    }
    const parsed = JSON.parse(stored) as Partial<Settings>
    return {
      bridgeUrl: parsed.bridgeUrl ? normalizeBaseUrl(parsed.bridgeUrl) : DEFAULT_SETTINGS.bridgeUrl,
      agent: parsed.agent?.trim() || DEFAULT_SETTINGS.agent,
    }
  } catch (error) {
    console.warn('Could not read stored settings, using defaults.', error)
    return { ...DEFAULT_SETTINGS }
  }
}

export async function saveSettings(bridge: LocalStorageBridge, settings: Settings): Promise<Settings> {
  const normalized: Settings = {
    bridgeUrl: normalizeBaseUrl(settings.bridgeUrl) || DEFAULT_SETTINGS.bridgeUrl,
    agent: settings.agent.trim() || DEFAULT_SETTINGS.agent,
  }
  await bridge.setLocalStorage(STORAGE_KEY, JSON.stringify(normalized))
  return normalized
}
