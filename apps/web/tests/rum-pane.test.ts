// The two RUM components are thin; these pin the properties that matter for
// safety and for "missing, not broken" without a DOM.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const read = (name: string) => readFileSync(fileURLToPath(new URL(`../app/${name}`, import.meta.url)), 'utf8')
const template = (source: string) => source.slice(source.indexOf('<template>'), source.lastIndexOf('</template>'))

describe('RealUserMonitoring.vue', () => {
  const source = read('components/RealUserMonitoring.vue')
  it('renders nothing at all unless the summary is ready', () => {
    expect(template(source)).toMatch(/^<template>\s*<section v-if="summary"/)
  })
  it('shows visitor-supplied text as text only', () => {
    expect(source).not.toMatch(/v-html|innerHTML|v-bind:inner-html|:inner-html/i)
  })
  it('has no error, loading or retry state to show', () => {
    expect(template(source)).not.toMatch(/role="alert"|form-error|Try again|loading-spin|unavailable/i)
  })
  it('loads the detail sections only after the summary is ready, and leaves each out on its own', () => {
    expect(source).toMatch(/if \(summaryState\.kind !== 'ready'\) return/)
    for (const section of ['pages', 'forms', 'errors']) expect(template(source)).toMatch(new RegExp(`v-if="${section}[.?]`))
  })
  it('goes through loadRum for every read', () => {
    expect(source.match(/ws\.request/g)?.length).toBe(1)
    expect(source).toMatch(/loadRum</)
    expect(source).toMatch(/valid: rumShape\[part\]/)
    expect(source).toMatch(/rumPeriod\(start\.value, end\.value\)/)
  })
})

describe('RumSettings.vue', () => {
  const source = read('components/RumSettings.vue')
  it('is absent when the feature is not configured', () => {
    expect(template(source)).toMatch(/^<template>\s*<section v-if="setting"/)
  })
  it('tells the owner about their duty to visitors and shows the tag read-only', () => {
    expect(source).toContain('You are responsible for telling your visitors that this site measures page performance.')
    expect(template(source)).toMatch(/readonly/)
    expect(source).not.toMatch(/v-html/i)
  })
})

describe('where the pieces are mounted', () => {
  it('puts the pane on the overview and the switch in settings', () => {
    expect(read('pages/index.vue')).toContain('<RealUserMonitoring />')
    expect(read('pages/websites.vue')).toMatch(/<RumSettings :website-id="site\.id" \/>/)
    expect(read('pages/index.vue')).not.toContain('RumSettings')
  })
})

describe('what the pilot showed', () => {
  const read = (name: string) => readFileSync(new URL(`../app/components/${name}`, import.meta.url), 'utf8')
  it('uses real buttons for the settings actions', () => {
    const source = read('RumSettings.vue')
    expect(source.match(/<UButton/g)).toHaveLength(3)
    expect(source).not.toContain('refresh-control')
  })
  it('explains that the usual date range ends yesterday', () => {
    expect(read('RealUserMonitoring.vue')).toContain('Today’s visits show once the date range includes today.')
    expect(read('RumSettings.vue')).toContain('choose “Include today” to see them on the first day')
  })
})
