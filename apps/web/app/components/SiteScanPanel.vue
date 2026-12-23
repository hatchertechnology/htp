<script setup lang="ts">
import { formatInstant } from '#shared/utils/local-time'
import { scanAnnouncement, scanMessage } from '#shared/utils/site-scans'

// The section owns the scan state: its empty message depends on it too.
const props = defineProps<{ scans: ReturnType<typeof useSiteScans> }>()
const { status, busy, error, now, notBefore, scanNow } = props.scans

const message = computed(() => status.value ? scanMessage(status.value, new Date(now.value)) : null)
const history = computed(() => {
  if (!status.value) return ''
  const { active, last, next_automatic_at: next, scanner_offline } = status.value
  // `last` counts only scans HTP ran; imported audits are not among them.
  const scanned = last ? `Last scan: ${formatInstant(last.finished_at)}.` : 'No scan from HTP yet.'
  if (active) return last ? scanned : ''
  if (scanner_offline) return `${scanned} The scanner is offline. Automatic scans continue when it is back.`
  if (!last) return `${scanned} The first automatic scan is due soon.`
  return `${scanned} Next automatic scan: ${next && Date.parse(next) > now.value ? `about ${formatInstant(next)}` : 'soon'}.`
})
// The visible message counts the minutes; screen readers hear only changes of state.
const said = ref('')
watch(status, (next, before) => {
  const words = scanAnnouncement(before ?? null, next)
  if (words !== null) said.value = words
}, { immediate: true, flush: 'sync' })
</script>
<template>
  <p role="status" class="sr-only">{{ said }}</p>
  <div v-if="status" class="report-panel seo-scan-panel">
    <div>
      <p v-if="message">{{ message }}</p>
      <p v-if="history" class="report-caption">{{ history }}</p>
      <p v-if="notBefore && !error" class="report-caption">You can scan again at {{ formatInstant(notBefore) }}.</p>
      <p v-if="error" role="alert" class="form-error">{{ error }}</p>
    </div>
    <button type="button" class="refresh-control" :disabled="busy || !!status.active || !!notBefore" @click="scanNow">{{ busy ? 'Requesting…' : 'Scan now' }}</button>
  </div>
</template>
