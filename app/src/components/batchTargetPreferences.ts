import type { Directory, Provider, ShareOptions } from '../global'

const key = 'pannest.batchTargets.v1'

export interface TargetChoice {
  checked: boolean
  target: Directory
  options?: ShareOptions
}

export interface AccountChoices {
  id: string
  provider: Provider
  currentDirId?: string
  links: TargetChoice
  cross?: TargetChoice
  local: TargetChoice
}

interface Preferences {
  skipSaved: boolean
  autoMerge: boolean
  accounts: AccountChoices[]
}

// Use the same allowlist in both directions. Never serialize a whole account,
// picker entry, source draft, IPC payload or capability response.
function choice(value?: TargetChoice): TargetChoice | undefined {
  if (!value) return
  const { id, name, path } = value.target ?? {}
  if (typeof id !== 'string' || !id || typeof name !== 'string' || typeof path !== 'string' || !path.startsWith('/')) return
  const result: TargetChoice = { checked: value.checked === true, target: { id, name, path } }
  const options = value.options
  if (!options) return result
  const { autoShare, passwordMode, password, expireDays } = options
  if (!['none', 'random', 'custom'].includes(passwordMode) || !Number.isSafeInteger(expireDays) || expireDays < 0) return result
  if (passwordMode === 'custom' && (typeof password !== 'string' || !/^[a-z0-9]{4}$/.test(password))) return result
  result.options = { autoShare: autoShare === true, passwordMode, expireDays }
  if (passwordMode === 'custom') result.options.password = password
  return result
}

function preferences(value?: Preferences): Preferences {
  const accounts: AccountChoices[] = []
  for (const item of Array.isArray(value?.accounts) ? value.accounts : []) {
    if (typeof item?.id !== 'string' || typeof item.provider !== 'string') continue
    const links = choice(item.links)
    const local = choice(item.local)
    if (!links || !local) continue
    const currentDirId = typeof item.currentDirId === 'string' ? item.currentDirId : undefined
    accounts.push({ id: item.id, provider: item.provider, currentDirId, links, cross: choice(item.cross), local })
  }
  return { skipSaved: value?.skipSaved !== false, autoMerge: value?.autoMerge === true, accounts }
}

export function readTargetPreferences(): Preferences {
  try {
    return preferences(JSON.parse(localStorage.getItem(key) || 'null'))
  } catch {
    return preferences()
  }
}

export function saveTargetPreferences(value: Preferences) {
  try {
    localStorage.setItem(key, JSON.stringify(preferences(value)))
  } catch {
    // Storage may be blocked or full. The in-memory dialog still works.
  }
}
