import { isScanStatus, type ScanStatus } from '#shared/utils/site-scans'

const POLL_MS = 15_000
const DEADLINE_MS = 30_000
type Failure = { statusCode?: number; data?: { outcome?: string; scan?: unknown; error?: string } }

/** The selected site's scan status. `onDone` runs when a scan that was active has ended. */
export function useSiteScans(onDone: () => void) {
  const ws = useWorkspace()
  const sessionGeneration = useState('workspace:session-generation', () => 0)
  const status = ref<ScanStatus | null>(null), busy = ref(false), error = ref('')
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let controller: AbortController | undefined

  function show(next: ScanStatus) {
    const was = status.value?.active?.id
    status.value = next
    schedule()
    if (was && next.active?.id !== was) onDone()
  }
  function schedule() {
    clearTimeout(timer)
    if (status.value?.active) timer = setTimeout(refresh, POLL_MS)
  }
  async function call(method: 'GET' | 'POST') {
    controller = new AbortController()
    const current = controller
    // A request that never answers must not end polling.
    const deadline = setTimeout(() => current.abort(), DEADLINE_MS)
    try {
      return await ws.request<unknown>(`/api/websites/${ws.selectedId.value}/scans`, { method, signal: current.signal })
    } finally { clearTimeout(deadline) }
  }
  async function refresh() {
    const gen = generation
    try {
      const result = await call('GET')
      if (gen !== generation) return
      if (!isScanStatus(result)) throw new Error('The scan status could not be read.')
      show(result)
    } catch (cause) {
      if (gen !== generation) return
      // While a scan is active, keep what is shown and ask again. A missing site ends it.
      if ((cause as Failure).statusCode === 404) status.value = null
      schedule()
    }
  }
  async function scanNow() {
    if (busy.value || !status.value || status.value.active) return
    const gen = generation
    busy.value = true; error.value = ''
    try {
      const result = await call('POST') as { scan?: unknown } | null
      if (gen !== generation) return
      if (!isScanStatus(result?.scan)) throw new Error('The scan status could not be read. Reload to check it.')
      show(result.scan)
    } catch (cause) {
      if (gen !== generation) return
      const { data } = cause as Failure
      if (data?.outcome === 'too_soon' && isScanStatus(data.scan)) show(data.scan)
      error.value = failureMessage(cause)
    } finally { if (gen === generation) busy.value = false }
  }
  function stop() {
    generation++
    clearTimeout(timer)
    controller?.abort()
  }
  watch([() => ws.user.value?.id, () => sessionGeneration.value, () => ws.selectedId.value, () => ws.selected.value?.fqdn], () => {
    stop()
    status.value = null; busy.value = false; error.value = ''
    if (ws.user.value && ws.selectedId.value) void refresh()
  }, { immediate: true, flush: 'sync' })
  onBeforeUnmount(stop)
  return { status, busy, error, scanNow }
}
