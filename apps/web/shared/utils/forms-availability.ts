// Which Forms surface (if any) the build enables. Mirrors the pre-existing page
// logic: the authenticated pilot wins over the legacy rollout flag.
export type FormsMode = 'pilot' | 'legacy'

export type FormsSurface = { enabled: false } | { enabled: true; mode: FormsMode }

// The verification-only switch holds every other Forms surface: an owner can
// prove a domain, and nothing else about Forms is shown or requested.
export function formsVerificationOnly(cfg: { rolloutFormsVerification?: unknown } | null | undefined): boolean {
  return cfg?.rolloutFormsVerification === true
}

export function formsSurface(cfg: { rolloutForms?: unknown; rolloutFormsPilot?: unknown; rolloutFormsVerification?: unknown } | null | undefined): FormsSurface {
  if (formsVerificationOnly(cfg)) return { enabled: false }
  if (cfg?.rolloutFormsPilot === true) return { enabled: true, mode: 'pilot' }
  if (cfg?.rolloutForms === true) return { enabled: true, mode: 'legacy' }
  return { enabled: false }
}
