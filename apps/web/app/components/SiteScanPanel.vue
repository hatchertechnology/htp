<script setup lang="ts">
import { formatInstant } from '#shared/utils/local-time'
import { scanMessage } from '#shared/utils/site-scans'

const props = defineProps<{ onDone: () => void }>()
const { status, busy, error, scanNow } = useSiteScans(() => props.onDone())

// The clock only has to move when a new status arrives and when "Scan now" comes back.
const now = ref(Date.now())
let timer: ReturnType<typeof setTimeout> | undefined
watch(status, value => {
  clearTimeout(timer)
  now.value = Date.now()
  const wait = Date.parse(value?.can_request_at ?? '') - now.value
  if (wait > 0) timer = setTimeout(() => { now.value = Date.now(); error.value = '' }, wait)
})
onBeforeUnmount(() => clearTimeout(timer))

const message = computed(() => status.value ? scanMessage(status.value, new Date(now.value)) : null)
const notBefore = computed(() => {
  const at = status.value?.can_request_at
  return at && Date.parse(at) > now.value ? at : null
})
const history = computed(() => {
  if (!status.value) return ''
  const { active, last, next_automatic_at: next } = status.value
  const scanned = last ? `Last scan: ${formatInstant(last.finished_at)}.` : 'Not scanned yet.'
  if (active) return last ? scanned : ''
  if (!last) return `${scanned} The first automatic scan is due soon.`
  return `${scanned} Next automatic scan: ${next && Date.parse(next) > now.value ? `about ${formatInstant(next)}` : 'soon'}.`
})
</script>
<template>
  <div v-if="status" class="report-panel seo-scan-panel">
    <div>
      <p role="status">{{ message }}</p>
      <p v-if="history" class="report-caption">{{ history }}</p>
      <p v-if="notBefore" class="report-caption">You can scan again at {{ formatInstant(notBefore) }}.</p>
      <p v-if="error" role="alert" class="form-error">{{ error }}</p>
    </div>
    <button type="button" class="refresh-control" :disabled="busy || !!status.active || !!notBefore" @click="scanNow">{{ busy ? 'Requesting…' : 'Scan now' }}</button>
  </div>
</template>
