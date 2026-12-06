import { useCallback, useEffect, useState } from 'react'
import { ActivityIndicator, Linking, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useTeam } from '../team/context.tsx'
import {
  beginCloudSignIn,
  DEFAULT_CLOUD_AUTH_ISSUER,
  fetchCloudAuthProviders,
  fetchRelayAuthInfo,
  loadCloudSession,
  onCloudAuthChange,
  signOutCloudAuth,
  type CloudAuthProviderId,
  type StoredCloudSession,
} from '../team/cloud-auth.ts'
import { errorText } from '../team/link.ts'
import { t } from '../ui/i18n.ts'
import { radius, type as typeScale, useTheme } from '../ui/tokens.ts'
import { SettingsBack, SettingsRow, SettingsScreen, SettingsSection } from './settings-primitives.tsx'

const PROVIDER_LABELS: Record<CloudAuthProviderId, string> = {
  google: 'Google',
  github: 'GitHub',
  zhihu: 'Zhihu',
}

export function Account({ navigation }: { navigation?: any }) {
  const { p } = useTheme()
  const { computer, authError, error: linkError } = useTeam()
  const [session, setSession] = useState<StoredCloudSession | null>(null)
  const [issuer, setIssuer] = useState<string>(DEFAULT_CLOUD_AUTH_ISSUER)
  const [providers, setProviders] = useState<{ id: CloudAuthProviderId; label: string }[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    const reload = () => {
      void loadCloudSession().then(next => { if (active) setSession(next) })
    }
    reload()
    const off = onCloudAuthChange(reload)
    return () => { active = false; off() }
  }, [])

  useEffect(() => {
    let active = true
    const discover = async () => {
      let targetIssuer = DEFAULT_CLOUD_AUTH_ISSUER
      if (computer?.server && computer.server !== 'demo') {
        const info = await fetchRelayAuthInfo(computer.server)
        if (info.authIssuer) targetIssuer = info.authIssuer
      }
      if (!active) return
      setIssuer(targetIssuer)
      const discovered = await fetchCloudAuthProviders(targetIssuer)
      if (!active) return
      setProviders(discovered.providers)
    }
    void discover()
    return () => { active = false }
  }, [computer?.server])

  const startSignIn = useCallback(async (provider: CloudAuthProviderId) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const isWeb = Platform.OS === 'web'
      const webRedirectUri = isWeb && typeof window !== 'undefined'
        ? `${window.location.origin}${window.location.pathname}`
        : undefined
      const url = await beginCloudSignIn({
        provider,
        issuer,
        isWeb,
        webRedirectUri,
      })
      if (isWeb && typeof window !== 'undefined') window.location.assign(url)
      else await Linking.openURL(url)
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }, [busy, issuer])

  const handleSignOut = useCallback(async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await signOutCloudAuth()
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }, [busy])

  const providerSummary = Array.isArray(session?.user?.providers) && session.user.providers.length > 0
    ? session.user.providers
      .map(id => t(PROVIDER_LABELS[id as CloudAuthProviderId] ?? id))
      .join(', ')
    : undefined

  return (
    <SettingsScreen>
      <SettingsBack title={t('DS Bot')} onBack={() => navigation?.goBack()} />
      <ScrollView contentContainerStyle={{ paddingBottom: 40 }}>
        {session ? (
          <SettingsSection label={t('Account')}>
            <SettingsRow
              label={session.user?.displayName || session.user?.email || t('Signed in')}
              value={session.user?.displayName && session.user?.email ? session.user.email : providerSummary}
            />
            {session.user?.displayName && session.user?.email && providerSummary ? (
              <SettingsRow label={t('Signed in')} value={providerSummary} />
            ) : null}
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={() => void handleSignOut()}
              style={({ pressed }) => [styles.actionRow, pressed ? { backgroundColor: p.hover } : null, busy ? { opacity: 0.5 } : null]}
            >
              <Text style={[typeScale.settingsRow, { color: p.danger }]}>{t('Sign out')}</Text>
            </Pressable>
          </SettingsSection>
        ) : (
          <SettingsSection label={t('Sign in')}>
            {providers === null ? (
              <View style={styles.loadingRow}>
                <ActivityIndicator size="small" color={p.ink3} />
                <Text style={[typeScale.small, { color: p.ink3 }]}>{t('Loading…')}</Text>
              </View>
            ) : providers.length === 0 ? (
              <View style={styles.loadingRow}>
                <Text style={[typeScale.small, { color: p.ink2 }]}>{t('No sign-in methods are configured on this server.')}</Text>
              </View>
            ) : (
              <View style={styles.providersWrap}>
                {providers.map(entry => (
                  <Pressable
                    key={entry.id}
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={() => void startSignIn(entry.id)}
                    style={({ pressed }) => [
                      styles.providerBtn,
                      { backgroundColor: pressed ? p.line : p.hover, opacity: busy ? 0.5 : 1 },
                    ]}
                  >
                    <Text style={[typeScale.settingsRow, { color: p.ink, fontWeight: '500' }]}>
                      {t(PROVIDER_LABELS[entry.id] ?? entry.label)}
                    </Text>
                  </Pressable>
                ))}
              </View>
            )}
          </SettingsSection>
        )}
        {(error || (authError && linkError)) ? (
          <Text style={[typeScale.small, { color: p.danger, paddingHorizontal: 18, marginTop: 12 }]} accessibilityRole="alert">
            {error ?? linkError}
          </Text>
        ) : null}
      </ScrollView>
    </SettingsScreen>
  )
}

const styles = StyleSheet.create({
  actionRow: { paddingHorizontal: 16, paddingVertical: 12, minHeight: 50, justifyContent: 'center' },
  loadingRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16, paddingVertical: 14 },
  providersWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, padding: 14 },
  providerBtn: { minHeight: 40, borderRadius: radius.pill, paddingHorizontal: 16, alignItems: 'center', justifyContent: 'center' },
})
