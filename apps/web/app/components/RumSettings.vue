<script setup lang="ts">
// The owner's switch for real user monitoring and the tag to put on the site.
// Reads HTP's own database only, so it works when the RUM store is down. When
// the feature is not configured on the server the route is absent and so is this.
import { rumPath, type RumSetting } from '#shared/utils/rum'

const props = defineProps<{ websiteId: string }>()
const ws = useWorkspace()
const copy = useCopy()
const setting = ref<RumSetting | null>(null)
const busy = ref(false)
const error = ref('')
let generation = 0

async function read() {
  const current = ++generation
  setting.value = null; error.value = ''
  try {
    const saved = await ws.request<RumSetting>(rumPath(props.websiteId))
    if (current === generation && typeof saved?.enabled === 'boolean') setting.value = saved
  } catch { /* not configured, or not reachable: leave the section out */ }
}
async function save(enabled: boolean) {
  const current = generation
  busy.value = true; error.value = ''
  try {
    const saved = await ws.request<RumSetting>(rumPath(props.websiteId), { method: 'PUT', body: { enabled } })
    if (current === generation) setting.value = saved
  } catch (cause) { if (current === generation) error.value = failureMessage(cause) }
  finally { busy.value = false }
}
watch(() => [ws.user.value?.id, props.websiteId], () => { void read() }, { immediate: true })
onBeforeUnmount(() => { generation++ })
</script>

<template>
  <section v-if="setting" class="surface settings-section" aria-labelledby="rum-heading">
    <h2 id="rum-heading">Real user monitoring</h2>
    <p>See how this website performs for its actual visitors: page load times, Core Web Vitals, script errors, and how many people start and submit each form. No form values, keystrokes or session recordings are collected.</p>
    <p v-if="error" role="alert" class="form-error">{{ error }}</p>
    <template v-if="setting.enabled && setting.snippet">
      <label for="rum-snippet">Add this tag to every page of the website, inside <code>&lt;head&gt;</code></label>
      <textarea id="rum-snippet" class="rum-snippet" readonly rows="2" :value="setting.snippet" @focus="($event.target as HTMLTextAreaElement).select()" />
      <p>You are responsible for telling your visitors that this site measures page performance.</p>
      <div class="settings-actions">
        <UButton type="button" @click="copy(setting.snippet, 'Tag copied')">Copy tag</UButton>
        <UButton type="button" color="neutral" variant="outline" :loading="busy" :disabled="busy" @click="save(false)">Turn off</UButton>
      </div>
      <p class="report-caption">Results appear under “Real users” on the overview a few minutes after the first visit; choose “Include today” to see them on the first day. Turning this off stops collection; the tag can stay in place.</p>
    </template>
    <template v-else>
      <p>You are responsible for telling your visitors that this site measures page performance.</p>
      <div class="settings-actions"><UButton type="button" :loading="busy" :disabled="busy" @click="save(true)">Turn on</UButton></div>
    </template>
  </section>
</template>
