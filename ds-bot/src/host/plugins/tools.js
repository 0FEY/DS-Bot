// Bot-facing plugin management tools (`list_plugins` and `manage_plugin`).
// Routes all Bot plugin operations (both Model Bots and Local-Agent Bots over LoopbackMcp)
// through DS Bot's unified plugin runtime with mandatory human-only approval on mutations.
import { defineTool } from '@deepseek-ai/dsh-tools'

const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] }
const SLOT_RE = /^[a-z][a-z0-9-]{0,31}$/

function normalizeQuery(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function matchesQuery(item, query) {
  if (!query) return true
  const fields = [
    item.id,
    item.name,
    item.packageName,
    item.description,
    item.category,
    item.slot,
    ...(Array.isArray(item.tags) ? item.tags : []),
  ]
  return fields.some(field => typeof field === 'string' && field.toLowerCase().includes(query))
}

function resolvePluginItem(plugins, rawTarget) {
  const target = String(rawTarget ?? '').trim()
  if (!target) return null
  const exact = plugins.find(p => p.id === target)
  if (exact) return exact
  const byDsh = plugins.find(p => p.id === `dsh:${target}`)
  if (byDsh) return byDsh
  const byMcp = plugins.find(p => p.id === `mcp:${target}`)
  if (byMcp) return byMcp
  const byPkg = plugins.find(p => p.packageName === target)
  if (byPkg) return byPkg
  const lower = target.toLowerCase()
  const ciMatches = plugins.filter(p =>
    p.id.toLowerCase() === lower
    || p.id.toLowerCase() === `dsh:${lower}`
    || p.id.toLowerCase() === `mcp:${lower}`
    || (typeof p.packageName === 'string' && p.packageName.toLowerCase() === lower),
  )
  return ciMatches.length === 1 ? ciMatches[0] : null
}

function resolveBotTarget(rt, rawBot, selfBot) {
  if (rawBot === undefined || rawBot === null || String(rawBot).trim() === '') return selfBot
  const query = String(rawBot).trim()
  const byId = rt.botOf(query)
  if (byId) return byId
  const bots = Object.values(rt.state?.bots ?? {})
  const exactName = bots.find(b => b?.name === query)
  if (exactName) return exactName
  const lower = query.toLowerCase()
  const ci = bots.filter(b => typeof b?.name === 'string' && b.name.toLowerCase() === lower)
  return ci.length === 1 ? ci[0] : null
}

function formatPluginLine(item, botId, { includeDescription = false } = {}) {
  const tags = [`kind=${item.kind}`]
  if (item.slot) tags.push(`slot=${item.slot}`)
  if (item.version) tags.push(`v${item.version}`)
  const states = []
  states.push(item.installed ? 'installed' : 'not installed')
  if (item.installed) {
    if (item.active) states.push('active')
    else if (item.enabled) states.push('enabled')
    else states.push('disabled')
  }
  if (item.status && item.status !== 'ready' && item.status !== 'inactive') {
    states.push(`status=${item.status}`)
  }
  if (item.builtin) states.push('builtin')
  else if (item.installed && item.removable) states.push('removable')
  if (item.installed && item.updatable) states.push('updatable')
  if (item.packageName && item.id !== `dsh:${item.packageName}`) states.push(`package=${item.packageName}`)
  if (botId && Array.isArray(item.offFor) && item.offFor.includes(botId)) states.push('off for you')
  if (item.restartReason) states.push(`restart=${item.restartReason}`)
  const extras = []
  if (item.error) extras.push(`error: ${item.error}`)
  if (includeDescription && item.description) extras.push(item.description)
  const suffix = extras.length > 0 ? ` — ${extras.join(' | ')}` : ''
  return `- ${item.id} (${item.name}) [${tags.join(', ')}]: ${states.join(', ')}${suffix}`
}

function formatActionApproval(bot, details) {
  const name = bot.name
  switch (details.action) {
    case 'install': {
      const label = details.item ? `${details.item.name} (${details.item.id})` : details.spec
      const builds = details.approvedBuilds?.length ? ` with build scripts allowed for ${details.approvedBuilds.join(', ')}` : ''
      const buildsZh = details.approvedBuilds?.length ? `（并允许 ${details.approvedBuilds.join('、')} 的安装脚本）` : ''
      return {
        en: `Allow ${name} to install plugin ${label}${builds}? Installed plugins can execute code in DS Bot for the whole team.`,
        zh: `允许 ${name} 安装插件 ${label}${buildsZh}吗？安装后的插件会在 DS Bot 中运行代码，并影响团队所有 Bot。`,
      }
    }
    case 'remove': {
      const label = `${details.item.name} (${details.item.id})`
      return {
        en: `Allow ${name} to uninstall plugin ${label}? This removes it from DS Bot for the whole team.`,
        zh: `允许 ${name} 卸载插件 ${label} 吗？这会为团队所有 Bot 移除该插件。`,
      }
    }
    case 'enable': {
      const label = `${details.item.name} (${details.item.id})`
      return {
        en: `Allow ${name} to enable plugin ${label} for the team?`,
        zh: `允许 ${name} 为团队启用插件 ${label} 吗？`,
      }
    }
    case 'disable': {
      const label = `${details.item.name} (${details.item.id})`
      return {
        en: `Allow ${name} to disable plugin ${label} for the team?`,
        zh: `允许 ${name} 为团队停用插件 ${label} 吗？`,
      }
    }
    case 'update': {
      const label = `${details.item.name} (${details.item.id})`
      const ver = details.version ? ` to version ${details.version}` : ''
      const verZh = details.version ? `到版本 ${details.version}` : ''
      return {
        en: `Allow ${name} to update plugin ${label}${ver}? Updated plugin code runs in DS Bot for the whole team.`,
        zh: `允许 ${name} 更新插件 ${label}${verZh} 吗？更新后的插件代码会在 DS Bot 中运行并影响团队所有 Bot。`,
      }
    }
    case 'set_slot': {
      const label = `${details.item.name} (${details.item.id})`
      return {
        en: `Allow ${name} to switch the "${details.slot}" plugin slot to ${label} for the whole team?`,
        zh: `允许 ${name} 将全团队的「${details.slot}」插件槽位切换为 ${label} 吗？`,
      }
    }
    case 'approve_consent': {
      const label = `${details.item.name} (${details.item.id})`
      return {
        en: `Allow ${name} to approve the current version of plugin ${label} so it can run in DS Bot?`,
        zh: `允许 ${name} 批准插件 ${label} 的当前版本并允许其在 DS Bot 中运行吗？`,
      }
    }
    case 'set_bot_enabled': {
      const label = `${details.item.name} (${details.item.id})`
      const verbEn = details.enabled ? 'enable' : 'disable'
      const verbZh = details.enabled ? '启用' : '停用'
      return {
        en: `Allow ${name} to ${verbEn} plugin ${label} for ${details.targetBot.name}?`,
        zh: `允许 ${name} 为 ${details.targetBot.name} ${verbZh}插件 ${label} 吗？`,
      }
    }
    default:
      return {
        en: `Allow ${name} to change plugin settings?`,
        zh: `允许 ${name} 修改插件设置吗？`,
      }
  }
}

export function registerPluginTools(rt, api) {
  const { ctx } = rt

  async function requestPluginApproval(exec, bot, details) {
    const approval = ctx.get?.('approval')
    if (approval === undefined || exec.agent?.session === undefined) {
      throw new Error('This plugin change needs the user\'s approval, and there is no way to ask here, so nothing changed. The user can make this change in Settings → Plugins.')
    }
    const displayReason = formatActionApproval(bot, details)
    let outcome
    try {
      outcome = await (rt.requestActionApproval ?? (request => approval.request(request)))({
        agent: exec.agent,
        toolName: exec.name,
        ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
        reason: displayReason.en,
        displayReason,
        ...(exec.signal ? { signal: exec.signal } : {}),
      }, {
        kind: 'plugin',
        persistent: true,
        action: details.action,
        target: details.item?.id ?? details.spec ?? '',
        ...(details.slot ? { slot: details.slot } : {}),
        ...(details.version ? { version: details.version } : {}),
        ...(details.approvedBuilds?.length ? { approvedBuilds: details.approvedBuilds } : {}),
        ...(details.targetBot ? { botId: details.targetBot.id } : {}),
        ...(typeof details.enabled === 'boolean' ? { enabled: details.enabled } : {}),
      })
    } catch {
      throw new Error('The approval service was unavailable, so nothing changed.')
    }
    if (outcome === 'allowed-once') return
    if (outcome === 'rejected') {
      throw new Error('The user did not approve this plugin change, so nothing changed.')
    }
    if (outcome === 'cancelled') {
      throw new Error('The approval was cancelled, so nothing changed.')
    }
    throw new Error('The plugin change needed the user\'s approval, and no one could answer, so nothing changed. The user can make this change in Settings → Plugins.')
  }

  rt.teamTools.push(defineTool({
    name: 'list_plugins',
    description: 'List installed or catalog DS Bot plugins and active slots (such as browser).',
    parameters: {
      filter: { type: 'string', enum: ['installed', 'catalog', 'all'], description: 'installed (default), catalog, or all' },
      query: { type: 'string', description: 'Optional substring filter' },
      refresh: { type: 'boolean', description: 'Refresh remote catalog' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      const bot = rt.botOf(self)
      if (!bot) return 'Only Bots on the team can use list_plugins.'
      const view = await api.buildPluginsView({ refreshCatalog: args.refresh === true, signal: exec.signal })
      const filter = args.filter === 'catalog' || args.filter === 'all' ? args.filter : 'installed'
      const query = normalizeQuery(args.query)
      const matched = view.plugins.filter((item) => {
        if (filter === 'installed' && !item.installed) return false
        if (filter === 'catalog' && item.installed) return false
        return matchesQuery(item, query)
      })
      const browser = view.slots?.browser
      const header = [
        `Plugin manager: ${view.managerAvailable ? 'available' : 'unavailable (DSH bundle install/remove/update disabled)'}`,
        ...(browser ? [
          `Browser slot: active=${browser.active}${browser.desired && browser.desired !== browser.active ? `, desired=${browser.desired}` : ''}${browser.status && browser.status !== 'ready' ? ` (${browser.status}${browser.error ? `: ${browser.error}` : ''})` : ''}`,
        ] : []),
      ]
      if (matched.length === 0) {
        return [...header, `No plugins matched (filter=${filter}${query ? `, query=${JSON.stringify(query)}` : ''}).`].join('\n')
      }
      const includeDescription = filter !== 'installed' || query !== ''
      return [
        ...header,
        `Plugins (${filter}, ${matched.length}):`,
        ...matched.map(item => formatPluginLine(item, bot.id, { includeDescription })),
      ].join('\n')
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'manage_plugin',
    description: 'Install, remove, enable, disable, update, switch slot, approve consent, or per-Bot toggle a DS Bot plugin (asks user approval).',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['install', 'remove', 'enable', 'disable', 'update', 'set_slot', 'approve_consent', 'set_bot_enabled'],
      },
      id: { type: 'string', description: 'Plugin id from list_plugins or package name' },
      spec: { type: 'string', description: 'Package spec for install (npm, github:owner/repo#commit, or local path)' },
      slot: { type: 'string', description: 'Slot name (e.g. "browser")' },
      version: { type: 'string', description: 'Optional target version for update' },
      approvedBuilds: { type: 'array', items: { type: 'string' }, description: 'Build-script packages approved by the user' },
      bot: { type: 'string', description: 'Target Bot name for set_bot_enabled (Main Bot only for others)' },
      enabled: { type: 'boolean', description: 'Enabled state for set_bot_enabled' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const agentId = exec.agent?.id
      const self = rt.selfOf(agentId)
      const bot = rt.botOf(self)
      if (!bot) return 'Only Bots on the team can use manage_plugin.'
      if (rt.taskOwners?.has(agentId)) {
        return 'Background tasks cannot install, remove, or change plugins. Report back to your own chat so it can ask the user.'
      }
      const readOnly = rt.readOnly?.()
      if (readOnly !== undefined) return `Cannot manage plugins right now. ${readOnly}`

      const action = String(args.action ?? '').trim()
      const rawId = typeof args.id === 'string' ? args.id.trim() : ''
      const rawSpec = typeof args.spec === 'string' ? args.spec.trim() : ''
      const rawSlot = typeof args.slot === 'string' ? args.slot.trim().toLowerCase() : ''
      const version = typeof args.version === 'string' ? args.version.trim() : ''
      const approvedBuilds = Array.isArray(args.approvedBuilds)
        ? [...new Set(args.approvedBuilds.map(item => String(item ?? '').trim()).filter(Boolean))]
        : []

      const view = await api.buildPluginsView({ signal: exec.signal })
      const item = rawId ? resolvePluginItem(view.plugins, rawId) : null

      if (action === 'install') {
        if (!item && !rawSpec) {
          return rawId
            ? `Plugin "${rawId}" was not found in the catalog. Call list_plugins(filter="all") or pass a package spec (npm package, github:owner/repo#commit, or local path).`
            : 'Provide a catalog plugin id or a package spec (npm package, github:owner/repo#commit, or local path) to install.'
        }
        if (rawSlot && !SLOT_RE.test(rawSlot)) return `Invalid plugin slot "${rawSlot}".`
        if (item?.builtin) return `${item.name} (${item.id}) is built in and already available.`
        if (item?.kind === 'mcp') {
          if (item.installed && item.enabled) return `${item.name} (${item.id}) is already installed and enabled.`
          if (item.status === 'killed') return `${item.name} (${item.id}) is disabled by the kill list and cannot be installed.`
        } else {
          if (item?.installed && !rawSpec) {
            return `${item.name} (${item.id}) is already installed. Use enable, update, or remove first.`
          }
          const installSpec = rawSpec || item?.installSpec || item?.packageName || ''
          if (!installSpec) return 'Provide a package spec to install.'
          if (!api.canInstallBundles()) {
            return `Plugin installation is unavailable in this environment. The user can install manually via: dsh plugin add ${installSpec}`
          }
          try {
            await api.assertInstallAllowed({ id: item?.id ?? (rawId || undefined), spec: installSpec })
          } catch (error) {
            return error.message
          }
        }
        const installSpec = rawSpec || item?.installSpec || item?.packageName || ''
        try {
          await requestPluginApproval(exec, bot, {
            action,
            item,
            spec: installSpec,
            ...(rawSlot ? { slot: rawSlot } : {}),
            ...(approvedBuilds.length > 0 ? { approvedBuilds } : {}),
          })
        } catch (error) {
          return error.message
        }
        const customMeta = (!item && rawSlot) ? { slot: rawSlot } : undefined
        try {
          const out = await api.installPlugin({
            ...(item ? { id: item.id } : rawId ? { id: rawId } : {}),
            ...(rawSpec ? { spec: rawSpec } : {}),
            ...(approvedBuilds.length > 0 ? { approvedBuilds } : {}),
            ...(customMeta ? { customMeta } : {}),
          })
          const result = out?.result
          const nextView = out?.view
          const targetId = result?.bundle ? `dsh:${result.bundle}` : (item?.id ?? (result?.target || rawId))
          const after = nextView?.plugins ? resolvePluginItem(nextView.plugins, targetId) : null
          const label = after ? `${after.name} (${after.id})` : (item ? `${item.name} (${item.id})` : installSpec)
          const notes = [`Installed ${label}.`]
          if (result?.application === 'restart-required' || after?.status === 'restart-required') {
            const reason = result?.restartReason || after?.restartReason
            notes.push(`Restart DS Bot to finish loading it${reason ? ` (${reason})` : ''}.`)
          } else if (after?.status === 'consent-required') {
            notes.push(`Installed disabled and requires consent approval before running${after.error ? ` (${after.error})` : ''}. Call manage_plugin(action="approve_consent", id=${JSON.stringify(after.id)}) or approve it in Settings → Plugins.`)
          } else if (after?.status === 'error' || after?.status === 'killed' || after?.status === 'unverifiable') {
            notes.push(`Status: ${after.status}${after.error ? ` (${after.error})` : ''}.`)
          } else if (after?.slot) {
            notes.push(`Active ${after.slot} slot: ${nextView?.slots?.[after.slot]?.active ?? after.id}.`)
          } else {
            notes.push('It is ready to use.')
          }
          return notes.join(' ')
        } catch (error) {
          if (Array.isArray(error?.details?.pendingBuilds) && error.details.pendingBuilds.length > 0) {
            return `Installation paused: these packages need build-script approval: ${error.details.pendingBuilds.join(', ')}. Ask the user whether to allow their install scripts, then retry manage_plugin(action="install") with approvedBuilds: ${JSON.stringify(error.details.pendingBuilds)}.`
          }
          return error?.message || 'Plugin installation failed.'
        }
      }

      if (action === 'remove') {
        if (!rawId) return 'Provide the plugin id to remove. Call list_plugins to see installed plugins.'
        if (!item || (!item.installed && !item.custom)) {
          return `Plugin "${rawId}" is not installed. Call list_plugins to see installed plugins.`
        }
        if (item.builtin) {
          return `${item.name} (${item.id}) is a built-in plugin and cannot be removed.${item.slot ? ` Use action "set_slot" to switch the "${item.slot}" slot instead.` : ''}`
        }
        if (!item.removable) {
          return `${item.name} (${item.id}) cannot be removed from this host profile.${item.enabled ? ' Use action "disable" to turn it off instead.' : ''}`
        }
        if (item.kind === 'dsh' && item.installed && !api.canRemoveBundles()) {
          return 'Plugin removal is unavailable in this environment.'
        }
        try {
          await requestPluginApproval(exec, bot, { action, item })
        } catch (error) {
          return error.message
        }
        try {
          const nextView = await api.removePlugin(item.id)
          const remaining = nextView?.plugins ? resolvePluginItem(nextView.plugins, item.id) : null
          const pending = (item.packageName ? api.pendingRestartFor?.(item.packageName) : null)
            ?? (remaining?.status === 'restart-required' ? { reason: remaining.restartReason } : null)
          const notes = [`Removed ${item.name} (${item.id}).`]
          if (item.slot && nextView?.slots?.[item.slot]?.active) {
            notes.push(`The "${item.slot}" slot is now ${nextView.slots[item.slot].active}.`)
          }
          if (pending) {
            notes.push(`Restart DS Bot to finish unloading it${pending.reason ? ` (${pending.reason})` : ''}; its tools are hidden until restart.`)
          } else {
            notes.push('The removal is active now.')
          }
          return notes.join(' ')
        } catch (error) {
          return error?.message || 'Could not remove plugin.'
        }
      }

      if (action === 'enable' || action === 'disable') {
        if (!rawId) return `Provide the plugin id to ${action}. Call list_plugins to see installed plugins.`
        if (!item || !item.installed) {
          return `Plugin "${rawId}" is not installed. Call list_plugins to see installed plugins.`
        }
        const enabling = action === 'enable'
        if (enabling && item.status === 'killed') {
          return `${item.name} (${item.id}) is disabled by the kill list and cannot be enabled.`
        }
        if (enabling && item.status === 'consent-required') {
          return `${item.name} (${item.id}) changed since last approval. Call manage_plugin(action="approve_consent", id=${JSON.stringify(item.id)}) to approve and enable it.`
        }
        if (item.kind === 'dsh' && !item.slot && !api.canToggleBundles()) {
          return 'Plugin toggling is unavailable in this environment.'
        }
        try {
          await requestPluginApproval(exec, bot, { action, item })
        } catch (error) {
          return error.message
        }
        try {
          const nextView = await api.togglePlugin(item.id, enabling)
          const after = nextView?.plugins ? resolvePluginItem(nextView.plugins, item.id) : null
          const notes = [`${enabling ? 'Enabled' : 'Disabled'} ${item.name} (${item.id}).`]
          if (after?.status === 'restart-required') {
            notes.push(`Restart DS Bot to finish applying this change${after.restartReason ? ` (${after.restartReason})` : ''}.`)
          } else if (item.slot && nextView?.slots?.[item.slot]?.active) {
            notes.push(`Active "${item.slot}" slot: ${nextView.slots[item.slot].active}.`)
          }
          return notes.join(' ')
        } catch (error) {
          return error?.message || `Could not ${action} plugin.`
        }
      }

      if (action === 'update') {
        if (!rawId) return 'Provide the plugin id to update. Call list_plugins to see installed plugins.'
        if (!item || !item.installed) {
          return `Plugin "${rawId}" is not installed. Call list_plugins to see installed plugins.`
        }
        if (item.kind !== 'dsh' || !item.packageName) {
          return `${item.name} (${item.id}) is a ${item.kind} plugin and does not support package updates.`
        }
        if (!api.canUpdateBundles()) {
          return 'Plugin updates are unavailable in this environment.'
        }
        try {
          await requestPluginApproval(exec, bot, { action, item, ...(version ? { version } : {}) })
        } catch (error) {
          return error.message
        }
        try {
          const out = await api.updatePlugin(item.id, version || undefined)
          const after = out?.view?.plugins ? resolvePluginItem(out.view.plugins, item.id) : null
          const notes = [`Updated ${item.name} (${item.id})${after?.version ? ` to v${after.version}` : ''}.`]
          if (out?.result?.result?.application === 'restart-required' || after?.status === 'restart-required') {
            const reason = out?.result?.result?.restartReason || after?.restartReason
            notes.push(`Restart DS Bot to finish applying the update${reason ? ` (${reason})` : ''}.`)
          } else if (after?.status === 'consent-required') {
            notes.push(`The updated plugin needs explicit consent approval before running${after.error ? ` (${after.error})` : ''}.`)
          }
          return notes.join(' ')
        } catch (error) {
          return error?.message || 'Plugin update failed.'
        }
      }

      if (action === 'set_slot') {
        if (!rawSlot || !SLOT_RE.test(rawSlot)) {
          return 'Provide a valid slot name (for example "browser").'
        }
        if (!rawId) return `Provide the plugin id for the "${rawSlot}" slot.`
        if (!item) return `Plugin "${rawId}" was not found. Call list_plugins(filter="all") to see available plugins.`
        if (item.slot !== rawSlot) {
          return `${item.name} (${item.id}) does not belong to the "${rawSlot}" slot${item.slot ? ` (its slot is "${item.slot}")` : ''}.`
        }
        if (!item.installed) {
          return `${item.name} (${item.id}) is not installed yet. Call manage_plugin(action="install", id=${JSON.stringify(item.id)}) first.`
        }
        try {
          await requestPluginApproval(exec, bot, { action, item, slot: rawSlot })
        } catch (error) {
          return error.message
        }
        try {
          const nextView = await api.setSlot(rawSlot, item.id)
          const slotInfo = nextView?.slots?.[rawSlot]
          const notes = [`Switched the "${rawSlot}" slot to ${item.name} (${item.id}).`]
          if (slotInfo?.status === 'restart-required') {
            notes.push(`Restart DS Bot to finish applying this change${slotInfo.restartReason ? ` (${slotInfo.restartReason})` : ''}.`)
          } else if (slotInfo?.status && slotInfo.status !== 'ready') {
            notes.push(`Slot status: ${slotInfo.status}${slotInfo.error ? ` (${slotInfo.error})` : ''}.`)
          }
          return notes.join(' ')
        } catch (error) {
          return error?.message || `Could not switch the "${rawSlot}" slot.`
        }
      }

      if (action === 'approve_consent') {
        if (!rawId) return 'Provide the plugin id to approve.'
        if (!item || !item.installed) {
          return `Plugin "${rawId}" is not installed.`
        }
        if (item.status === 'killed') {
          return `${item.name} (${item.id}) is disabled by the kill list and cannot be approved.`
        }
        if (item.status === 'unverifiable') {
          return `${item.name} (${item.id}) could not be verified safely${item.error ? ` (${item.error})` : ''}. Remove and reinstall it instead.`
        }
        try {
          await requestPluginApproval(exec, bot, { action, item })
        } catch (error) {
          return error.message
        }
        try {
          const out = await api.grantPluginConsent(item.id)
          const after = out?.view?.plugins ? resolvePluginItem(out.view.plugins, item.id) : null
          const notes = [`Approved ${item.name} (${item.id}).`]
          if (after?.status === 'restart-required') {
            notes.push(`Restart DS Bot to finish activating it${after.restartReason ? ` (${after.restartReason})` : ''}.`)
          } else if (after?.status && after.status !== 'ready' && after.status !== 'inactive') {
            notes.push(`Current status: ${after.status}${after.error ? ` (${after.error})` : ''}.`)
          }
          return notes.join(' ')
        } catch (error) {
          return error?.message || 'Could not approve plugin.'
        }
      }

      if (action === 'set_bot_enabled') {
        if (!rawId) return 'Provide the plugin id to toggle.'
        if (typeof args.enabled !== 'boolean') return 'Provide enabled: true or false for set_bot_enabled.'
        if (!item || !item.installed) {
          return `Plugin "${rawId}" is not installed.`
        }
        if (item.slot) {
          return `${item.name} (${item.id}) belongs to the "${item.slot}" slot, which applies to the whole team. Use action "set_slot" instead.`
        }
        const targetBot = resolveBotTarget(rt, args.bot, bot)
        if (!targetBot) return `No Bot named "${args.bot}" was found. Call list_bots to see exact Bot names.`
        if (targetBot.id !== bot.id && !rt.isMain(self)) {
          return 'Only a Main Bot can change plugin settings for another Bot.'
        }
        try {
          await requestPluginApproval(exec, bot, { action, item, targetBot, enabled: args.enabled })
        } catch (error) {
          return error.message
        }
        try {
          await api.setBotPluginEnabled(item.id, targetBot.id, args.enabled)
          return `${args.enabled ? 'Enabled' : 'Disabled'} ${item.name} (${item.id}) for ${targetBot.name}.`
        } catch (error) {
          return error?.message || 'Could not update per-Bot plugin setting.'
        }
      }

      return `Unknown plugin action "${action}".`
    },
  }))
}
