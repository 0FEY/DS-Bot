// Built-in provider presets, popular-grid ordering, and official API key links for
// Settings → Models → Providers. Presets supply defaults for providers that DSH's
// llm-pi-ai catalog does not ship natively, written as standard declared routes so DSH
// itself is never patched and configured users keep working even if a preset changes.

export const BUILTIN_PROVIDER_PRESETS = Object.freeze({
  modelgo: Object.freeze({
    id: 'modelgo',
    name: 'ModelGo',
    api: 'openai-completions',
    baseURL: 'https://api.modelgo.ai/v1',
    keyUrl: 'https://modelgo.ai/?utm_source=dsbot&utm_medium=sponsorship&utm_content=app&campaign_id=dsbot&ad_group_id=app',
    sponsored: true,
  }),
})

// Frequently used direct providers and multi-model gateways; every entry stays optional
// and is only shown in the Popular grid while not yet configured.
export const POPULAR_PROVIDER_IDS = Object.freeze([
  'openai',
  'openrouter',
  'deepseek',
  'google',
  'opencode-go',
  'modelgo',
])

const POPULAR_RANK = new Map(POPULAR_PROVIDER_IDS.map((id, index) => [id, index]))

export const PROVIDER_KEY_URLS = Object.freeze({
  'deepseek-official': 'https://platform.deepseek.com/api_keys',
  deepseek: 'https://platform.deepseek.com/api_keys',
  openai: 'https://platform.openai.com/api-keys',
  anthropic: 'https://console.anthropic.com/settings/keys',
  google: 'https://aistudio.google.com/apikey',
  xai: 'https://console.x.ai',
  openrouter: 'https://openrouter.ai/keys',
  opencode: 'https://opencode.ai/console',
  'opencode-go': 'https://opencode.ai/console',
  modelgo: BUILTIN_PROVIDER_PRESETS.modelgo.keyUrl,
})

export function presetOf(provider) {
  if (typeof provider !== 'string' || !Object.hasOwn(BUILTIN_PROVIDER_PRESETS, provider)) return undefined
  return BUILTIN_PROVIDER_PRESETS[provider]
}

export function builtinPresets() {
  return Object.values(BUILTIN_PROVIDER_PRESETS)
}

export function popularRankOf(provider) {
  return POPULAR_RANK.has(provider) ? POPULAR_RANK.get(provider) : undefined
}

export function providerMeta(provider) {
  const preset = presetOf(provider)
  const keyUrl = typeof provider === 'string' && Object.hasOwn(PROVIDER_KEY_URLS, provider) ? PROVIDER_KEY_URLS[provider] : undefined
  const popular = popularRankOf(provider)
  return {
    ...(keyUrl ? { keyUrl } : {}),
    ...(preset?.sponsored ? { sponsored: true } : {}),
    ...(popular !== undefined ? { popular } : {}),
  }
}
