<script setup lang="ts">
import { beginBody, confirmBody, isVerifiedResult, ownerPath, ownerUrl, parseChallenge } from '#shared/utils/forms-owner-client'
// Verification only: the API's owner routes for eligibility, one DNS challenge
// and its confirmation. No Forms data is read. Nothing is retried.
const props = defineProps<{ websiteId: string; fqdn: string }>()
const apiBaseUrl = useRuntimeConfig().public.apiBaseUrl
const auth = useAuth()
async function ownerCall<T>(path: string, body?: Record<string, unknown>): Promise<T> {
  const token = await auth.accessToken()
  if (!token) throw new Error('Your session has ended.')
  return $fetch<T>(ownerUrl(path, apiBaseUrl), { ...(body ? { method: 'POST', body } : {}), headers: { Authorization: `Bearer ${token}` }, retry: 0 })
}
const eligible = ref(false), expanded = ref(false), busy = ref(false), error = ref(''), notice = ref('')
const creationUncertain = ref(false)
const completed = ref(false), verificationUncertain = ref(false)
const challenge = ref<{ host_id: string; txt_name: string; txt_value: string; expires: number } | null>(null)
let generation = 0
function markerKey(owner: string, site: string) { return `forms-verification-pending:${owner}:${site}:${props.fqdn}` }
watch(() => [auth.user.value?.id, auth.user.value?.is_anonymous, props.websiteId, props.fqdn] as const, async ([owner, anonymous, websiteId]) => {
  const current = ++generation
  eligible.value = false; expanded.value = false; challenge.value = null; creationUncertain.value = false; completed.value = false; verificationUncertain.value = false; busy.value = false; error.value = ''; notice.value = ''
  if (!owner || anonymous !== false) return
  try {
    const marker = localStorage.getItem(markerKey(owner, websiteId))
    completed.value = marker === 'verified'; creationUncertain.value = marker !== null && marker !== 'verified'
    const result = await ownerCall<{ eligible?: unknown }>(ownerPath.eligibility(websiteId))
    if (generation === current) eligible.value = result.eligible === true
  } catch { /* Visibility fails closed. */ }
}, { immediate: true })
async function begin() {
  if (!eligible.value || busy.value || challenge.value || creationUncertain.value) return
  const current = generation, started = Date.now(), owner = auth.user.value?.id
  if (!owner) return
  try { localStorage.setItem(markerKey(owner, props.websiteId), 'pending') } catch { creationUncertain.value = true; error.value = 'Could not safely start verification. Please contact support.'; return }
  busy.value = true; error.value = ''; notice.value = ''
  try {
    const data = parseChallenge(await ownerCall(ownerPath.begin(props.websiteId), beginBody(props.fqdn)))
    if (!data) throw new Error('Could not create a DNS challenge. Please try again later.')
    if (current === generation) challenge.value = { ...data, expires: started + 24 * 60 * 60 * 1000 }
  } catch { if (current === generation) { creationUncertain.value = true; error.value = 'The challenge request may have succeeded, but its value was not received. Do not create another challenge until this is resolved with support.' } }
  finally { if (current === generation) busy.value = false }
}
async function verify() {
  const item = challenge.value
  if (!eligible.value || busy.value || !item || verificationUncertain.value) return
  if (Date.now() >= item.expires) { error.value = 'This challenge may have expired. Contact support before requesting a replacement.'; challenge.value = null; creationUncertain.value = true; return }
  const current = generation
  busy.value = true; error.value = ''; notice.value = ''
  try {
    if (!isVerifiedResult(await ownerCall(ownerPath.confirm(item.host_id), confirmBody(item.txt_value)), item.host_id)) throw new Error('verification failed')
    if (current === generation) { localStorage.setItem(markerKey(auth.user.value!.id, props.websiteId), 'verified'); challenge.value = null; completed.value = true; notice.value = 'Domain verified.' }
  } catch { if (current === generation) { verificationUncertain.value = true; error.value = 'Verification may have completed. Contact support to check its status before trying again.' } }
  finally { if (current === generation) busy.value = false }
}
</script>

<template>
  <section v-if="eligible" class="verification" :aria-label="`Domain verification for ${fqdn}`">
    <UButton color="neutral" variant="ghost" @click="expanded = !expanded">{{ expanded ? 'Close domain verification' : 'Verify domain' }}</UButton>
    <div v-show="expanded" class="verification-content">
      <h3>Verify {{ fqdn }}</h3>
      <p v-if="completed && !notice" role="status">Domain verified in this browser.</p>
      <p v-if="creationUncertain && !error" role="alert">A previous challenge may still be active. Contact support before requesting a replacement.</p><p v-if="error" role="alert">{{ error }}</p><p v-if="notice" role="status">{{ notice }}</p>
      <template v-if="!challenge && !creationUncertain && !completed"><p>Create a DNS challenge for this exact domain. An active challenge or verified domain cannot be replaced.</p><UButton :loading="busy" :disabled="busy" @click="begin">Create DNS challenge</UButton></template>
      <div v-else-if="challenge"><p>Add this TXT record to your DNS, then verify it. Keep this page open while publishing; the challenge expires after 24 hours.</p><p>Name: <code>{{ challenge.txt_name }}</code></p><p>Value: <code>{{ challenge.txt_value }}</code></p><UButton :loading="busy" :disabled="busy || verificationUncertain" @click="verify">Verify DNS record</UButton></div>
    </div>
  </section>
</template>
<style scoped>
.verification { padding: 0; }
.verification-content { padding: 8px 12px 16px; }
.verification-content h3 { font-weight: 700; }
.verification-content p { margin: 8px 0; }
.verification-content code { overflow-wrap: anywhere; user-select: all; }
</style>
