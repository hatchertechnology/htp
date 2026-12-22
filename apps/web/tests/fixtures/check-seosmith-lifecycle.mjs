import { chromium } from 'playwright'
import { launchOptions } from './identity-session.mjs'
const browser=await chromium.launch(launchOptions())
try {
 const page=await browser.newPage(), errors=[]
 page.on('pageerror',error=>errors.push(error.message))
 await page.goto(`http://127.0.0.1:${process.env.BING_FIXTURE_PORT || 4177}/tests/fixtures/seosmith-lifecycle.html`)
 await page.getByRole('button',{name:'Compare findings with baseline'}).click()
 await page.getByText(/1 resolved/).waitFor()
 await page.getByText('Finding lifecycle and rule coverage').click()
 await page.getByRole('button',{name:'Read history'}).click()
 await page.getByText('Saved history · missing title').waitFor()
 await page.getByText('Observed failures in loaded rows:',{exact:false}).waitFor()
 await page.getByRole('region',{name:'Finding history'}).getByRole('cell',{name:'Imported report'}).waitFor()
 await page.getByText('URLs checked in this run',{exact:false}).click()
 await page.getByRole('button',{name:'Read URL history'}).click()
 await page.getByRole('heading',{name:'URL history · https://example.com/'}).waitFor()
 await page.getByRole('cell',{name:'02 · Imported report'}).waitFor()
 await page.goto(`http://127.0.0.1:${process.env.BING_FIXTURE_PORT || 4177}/tests/fixtures/seosmith-lifecycle.html?single=1`)
 await page.getByRole('button',{name:'Read finding history'}).click()
 await page.getByText('Saved history · missing title').waitFor()
 await page.goto(`http://127.0.0.1:${process.env.BING_FIXTURE_PORT || 4177}/tests/fixtures/seosmith-lifecycle.html?gap=1`)
 await page.getByLabel('Comparison baseline').selectOption('01')
 await page.getByRole('button',{name:'Compare findings with baseline'}).click()
 await page.getByText('These reports do not have compatible comparison evidence.').waitFor()
 if (await page.getByText(/resolved ·.*persistent findings/).count()) throw new Error('Incompatible v2 fell back to legacy finding totals')
 if (errors.length) throw new Error(errors.join('\n'))
 console.log('Lifecycle comparison and finding/URL history fixture passed; no page errors.')
} finally { await browser.close() }
