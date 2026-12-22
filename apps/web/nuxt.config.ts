const apiBaseUrl = 'https://htp-api.hatchtech.dev'
// The dashboard is a static, client-rendered app (Cloudflare Workers Static
// Assets). There is no server: every operation goes to the HTP API, the data
// API or the identity provider from the browser.

export default defineNuxtConfig({
  compatibilityDate: '2026-10-28',
  ssr: false,
  modules: ['@nuxt/ui'],
  css: ['~/assets/css/main.css'],
  devtools: { enabled: false },
  ui: { fonts: false, colorMode: false },
  icon: { clientBundle: { scan: true }, serverBundle: { collections: ['lucide'] } },
  runtimeConfig: {
    // Public values only: everything here is shipped to the browser.
    public: {
      pagePerformanceSamples: false,
      rolloutForms: false,
      rolloutFormsConfirmation: false,
      rolloutFormsPilot: false,
      rolloutFormsVerification: false,
      rolloutFormsResponses: false,
      rolloutFormsNotifications: false,
      rolloutSearchEvidence: false,
      rolloutComparisons: false,
      rolloutComparisonsReadOnly: false,
      boundedSavedDetail: false,
      // The browser calls the HTP API directly. Always true: the same-origin
      // server routes this flag used to switch away from were removed with the
      // server-rendered deployment (retired 2026-11-25).
      staticDashboard: true,
      // Enable only after the API's provider OAuth flow and registrations are ready.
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
  // Response headers for `npm run dev` only. The deployed headers are
  // scripts/static-dashboard/_headers; keep the two in step.
  routeRules: {
    // The sign-in page carries query parameters (the return path) and session
    // state; it must never be cached or indexed.
    '/sign-in/**': { headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' } },
    // Covers the sign-in return (/auth/callback).
    '/auth/**': { headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' } },
    '/**': { headers: { 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY' } },
  },
})
