import { formatInstant } from '#shared/utils/local-time'
import { isScanStatus, type ScanStatus } from '#shared/utils/site-scans'

const POLL_MS = 15_000
const DEADLINE_MS = 30_000
type Failure = { statusCode?: number; data?: { outcome?: string; scan?: unknown; available_at?: unknown } }

/** The selected site's scan status. `onDone` runs when a scan that was active has ended. */
export function useSiteScans(onDone: () => void) {
  const ws = useWorkspace()
  const sessionGeneration = useState('workspace:session-generation', () => 0)
  const status = ref<ScanStatus | null>(null), busy = ref(false), error = ref('')
  // The clock only has to move when a new status arrives and when "Scan now" comes back.
  const now = ref(Date.now())
  const notBefore = computed(() => {
    const at = status.value?.can_request_at
    return at && Date.parse(at) > now.value ? at : null
  })
  // `generation` changes with the site or session; `latest` with every request,
  // so that only the newest answer is shown.
  let generation = 0, latest = 0
  // Whether `error` is the "too soon" refusal, which holds until its time has passed.
  let tooSoon = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let clock: ReturnType<typeof setTimeout> | undefined
  let controller: AbortController | undefined

  watch(status, value => {
    clearTimeout(clock)
    now.value = Date.now()
    const at = Date.parse(value?.can_request_at ?? '')
    // A timer can fire a moment early by the clock: count the time as reached.
    if (at > now.value) clock = setTimeout(() => { now.value = Math.max(Date.now(), at); error.value = '' }, at - now.value)
  }, { flush: 'sync' })

  function show(next: ScanStatus) {
    const was = status.value?.active?.id
    status.value = next
    // HTP leaves can_request_at out once a scan can be requested again.
    if (tooSoon ? !next.can_request_at : next.active) error.value = ''
    schedule()
    if (was && next.active?.id !== was) onDone()
  }
  function schedule() {
    clearTimeout(timer)
    if (status.value?.active) timer = setTimeout(read, POLL_MS)
  }
  async function call(method: 'GET' | 'POST') {
    controller?.abort()
    const current = controller = new AbortController()
    // A request that never answers must not end polling, nor one that is stuck
    // before it is sent: renewing the session does not know the signal.
    const deadline = setTimeout(() => current.abort(), DEADLINE_MS)
    const aborted = new Promise<never>((_resolve, reject) => {
      current.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
    try {
      return await Promise.race([ws.request<unknown>(`/api/websites/${ws.selectedId.value}/scans`, { method, signal: current.signal }), aborted])
    } catch (cause) {
      if (current.signal.aborted) throw new Error('The scan request did not answer. Try again.')
      throw cause
    } finally { clearTimeout(deadline) }
  }
  async function read() {
    const turn = ++latest
    clearTimeout(timer)
    try {
      const result = await call('GET')
      if (turn !== latest) return
      if (!isScanStatus(result)) throw new Error('The scan status could not be read.')
      show(result)
    } catch (cause) {
      if (turn !== latest) return
      // While a scan is active, keep what is shown and ask again. A missing site ends it.
      if ((cause as Failure).statusCode === 404) status.value = null
      schedule()
    }
  }
  /** Read the status again, unless a request for a scan is under way. */
  async function refresh() {
    if (!busy.value && ws.user.value && ws.selectedId.value) await read()
  }
  async function scanNow() {
    if (busy.value || !status.value || status.value.active) return
    const gen = generation, turn = ++latest
    busy.value = true; error.value = ''; tooSoon = false
    try {
      const result = await call('POST') as { scan?: unknown } | null
      if (turn !== latest) return
      if (!isScanStatus(result?.scan)) throw new Error('The scan status could not be read.')
      show(result.scan)
    } catch (cause) {
      if (turn !== latest) return
      const { data } = cause as Failure
      if (data?.outcome === 'too_soon' && isScanStatus(data.scan)) {
        show(data.scan)
        // Said here as well as below the button: the browser's clock may think the time has passed.
        const at = typeof data.available_at === 'string' ? ` You can scan again at ${formatInstant(data.available_at)}.` : ''
        error.value = `${failureMessage(cause)}${at}`
        tooSoon = true
      } else {
        error.value = failureMessage(cause)
        // The scan may exist although its answer did not arrive.
        await read()
      }
    } finally { if (gen === generation) busy.value = false }
  }
  function stop() {
    generation++; latest++
    clearTimeout(timer)
    clearTimeout(clock)
    controller?.abort()
  }
  watch([() => ws.user.value?.id, () => sessionGeneration.value, () => ws.selectedId.value, () => ws.selected.value?.fqdn], () => {
    stop()
    status.value = null; busy.value = false; error.value = ''
    if (ws.user.value && ws.selectedId.value) void read()
  }, { immediate: true, flush: 'sync' })
  onBeforeUnmount(stop)
  return { status, busy, error, now, notBefore, scanNow, refresh }
}
