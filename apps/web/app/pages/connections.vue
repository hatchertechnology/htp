<script setup lang="ts">
import { businessProfileEnabled } from '#shared/utils/features'
useHead({ title: 'Hatch · Connections' })
const workspace = useWorkspace()
const { user, google, connectionReady } = workspace
const route = useRoute()
const busy = ref(false)
const error = ref('')
const outcome = computed(() => ({
  invalid_state: 'The connection request expired. Try connecting again.',
  denied: 'Google access was not approved. You can try again.',
  missing_scope: 'No supported Google access was granted. Connect again and allow the services you want to use.',
  failed: 'Google could not complete the connection. Try again.',
  connected: 'Google connected.',
  stale_consent: 'The Google connection changed while you were authorizing it. Start a new connection request.',
}[String(route.query.google)] || ''))
async function connect() {
  busy.value = true; error.value = ''
  try { window.location.assign(await workspace.connectProvider('google')) }
  catch (cause) { error.value = failureMessage(cause); busy.value = false }
}
async function disconnect() {
  busy.value = true; error.value = ''
  try { await workspace.disconnectProvider('google') }
  catch (cause) { error.value = failureMessage(cause) }
  finally { busy.value = false }
}
</script>
<template>
  <div class="page-heading"><h1>Connections</h1><p>The services behind your website reports.</p></div>
  <div class="connections-layout">
    <section class="connection-settings surface" aria-labelledby="google-heading">
      <div class="settings-title"><UIcon name="i-lucide-chart-no-axes-combined" /><h2 id="google-heading">Google services</h2></div>
      <p>Connect the Google account that has access to your websites. Review Search Console performance, inspect URLs, and read Google Analytics reports in one workspace.</p>
      <div class="connection-state"><span :class="['connection-dot', {connected: google.connected && !google.reauthorizationRequired}]" />{{ !user ? 'Sign in first' : !connectionReady ? 'Checking connection…' : google.reauthorizationRequired ? 'Reconnect to resume updates' : google.connected ? 'Connected for background updates' : 'Not connected' }}</div>
      <p v-if="route.query.google === 'connected'" class="form-notice" role="status">Google connected. Connection status and available services are checked below.</p>
      <p v-if="outcome || error" class="form-error" role="alert">{{ error || outcome }}</p>
      <p v-if="!workspace.providerConnectAvailable" class="form-notice">New provider connections are not available yet. Existing connections and saved reports remain available.</p>
      <p v-if="!google.configured" class="form-notice">Google connections are not configured yet. Contact the workspace administrator.</p>
      <UButton v-if="!google.connected" icon="i-lucide-link" :loading="busy" :disabled="!workspace.providerConnectAvailable || !user || !connectionReady || !google.configured" @click="connect">Connect Google</UButton>
      <template v-else><UButton v-if="google.reauthorizationRequired || !google.analytics || !google.search || (businessProfileEnabled && !google.business)" :loading="busy" :disabled="!workspace.providerConnectAvailable" @click="connect">{{ google.reauthorizationRequired ? 'Reconnect Google' : 'Extend Google access' }}</UButton> <UButton color="neutral" variant="outline" :loading="busy" @click="disconnect">Disconnect Google</UButton></template>
      <dl v-if="google.connected" class="service-access"><div><dt>Google Analytics</dt><dd>{{ google.analytics ? 'Authorized · read-only' : 'Reconnect to authorize' }}</dd></div><div><dt>Search Console &amp; URL Inspection</dt><dd>{{ google.search ? 'Authorized · read-only' : 'Reconnect to authorize' }}</dd></div><div v-if="businessProfileEnabled"><dt>Business Profile</dt><dd>{{ google.business ? 'Authorized · reporting and profile observations' : 'Reconnect to authorize' }}</dd></div></dl>
      <div class="connection-notes"><p>Analytics and Search Console use read-only access.<span v-if="businessProfileEnabled"> Business Profile requires Google’s business.manage permission; Hatch only reads profile data and metrics.</span> Reports<span v-if="businessProfileEnabled"> and profile observations</span> refresh hourly; PageSpeed and CrUX refresh daily, including while you are signed out.</p><p>Enable the Google Analytics Data API and Google Search Console API in your OAuth project. The URL Inspection API is part of Search Console. Your Google account must have access to each property.<span v-if="businessProfileEnabled"> Business Profile also requires approved API access and the Account Management, Business Information, and Performance APIs.</span> An administrator configures PageSpeed and CrUX API keys for background collection.</p><p>Your Google connection is stored encrypted for your account. Disconnecting stops updates on all devices; saved reports remain. You may need to reconnect while the Google app is in testing.</p><p>Google access is currently available to approved test users.</p></div>
      <NuxtLink to="/websites" class="settings-link">Link a GA4 property to a website <UIcon name="i-lucide-arrow-right" /></NuxtLink>
    </section><BingConnection />
    <section class="connection-settings surface" aria-labelledby="agents-heading">
      <div class="settings-title"><UIcon name="i-lucide-bot" /><h2 id="agents-heading">Authorized apps</h2></div>
      <p>Agents are authorised, and can be revoked, in your account page at <a href="https://id.hatchtech.dev" rel="noopener">https://id.hatchtech.dev</a>.</p>
    </section>
  </div>
</template>
