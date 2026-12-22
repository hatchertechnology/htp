const apiBaseUrl = 'https://htp-api.hatchtech.dev'
// Opt-in static dashboard build (Cloudflare Workers Static Assets). Default
// builds keep SSR and the Nitro server for the Fly deployment.
const staticDashboardBuild = process.env.HTP_WEB_BUILD_TARGET === 'static'

export default defineNuxtConfig({
  compatibilityDate: '2026-10-28',
  ssr: !staticDashboardBuild,
  modules: ['@nuxt/ui'],
  css: ['~/assets/css/main.css'],
  devtools: { enabled: false },
  ui: { fonts: false, colorMode: false },
  icon: { clientBundle: { scan: true }, serverBundle: { collections: ['lucide'] } },
  runtimeConfig: {
    apiBaseUrl,
    appOrigin: 'http://localhost:3001',
    googleClientId: '',
    googleClientSecret: '',
    googleCookieKey: '',
    bingClientId: '',
    bingClientSecret: '',
    bingCookieKey: '',
    supabaseServiceRoleKey: '',
    formsPilotEnabled: false,
    formsPilotWebsiteId: '',
    formsPilotOwnerId: '',
    public: {
      pagePerformanceSamples: false,
      rolloutForms: false,
      rolloutFormsConfirmation: false,
      rolloutFormsPilot: false,
      rolloutFormsResponses: false,
      rolloutFormsNotifications: false,
      rolloutSearchEvidence: false,
      rolloutComparisons: false,
      rolloutComparisonsReadOnly: false,
      boundedSavedDetail: false,
      // Selects the static dashboard client path (NUXT_PUBLIC_STATIC_DASHBOARD).
      // Default false keeps the Fly/SSR behavior unchanged.
      staticDashboard: false,
      // Enable only after Rust/Fly OAuth and provider registrations are ready.
      rolloutProviderConnect: false,
      rolloutLifecycle: false,
      rolloutRemediation: false,
      rolloutEvidenceFamilies: false,
      apiBaseUrl,
      // OpenID Connect sign-in for the browser dashboard. Public identifiers only.
      identityIssuer: 'https://id.hatchtech.dev',
      identityClientId: '405005938446106920',
      // PostgREST (/rest/v1) and platform functions (/functions/v1).
      dataUrl: 'https://htp-data.hatchtech.dev',
      // Read by the retired SSR build's server routes only.
      supabaseUrl: 'https://supabase.hatchtech.dev',
      // Publishable client key; never a service-role key or signing secret.
      supabasePublishableKey: 'sb_publishable_WsFnp1UGzUbl2ZrBM0nWQP_MdjtvQKv',
    },
  },
  app: {
    head: {
      title: 'Hatch · Website performance',
      htmlAttrs: { lang: 'en', class: 'light' },
      meta: [{ name: 'description', content: 'Your websites, their performance, and a clearer view of what comes next.' }],
      link: [{ rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' }],
    },
  },
  routeRules: {
    // The sign-in page carries query parameters (the return path) and session
    // state; it must never be cached or indexed.
    '/sign-in/**': { headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' } },
    // Covers the sign-in return (/auth/callback) and the provider callbacks.
    '/auth/**': { headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' } },
    '/api/**': { headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } },
    '/**': { headers: { 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY' } },
  },
})
