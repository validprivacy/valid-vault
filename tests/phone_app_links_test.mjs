import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { REPO_ROOT, EXTENSION_ROOT, PASSWORD, startServer, launchBrowser, newExtensionContext, openPage, fillDialog } from './harness.mjs'
import { newPhone, setUpWithPassword, addLogin, phoneTab } from './phone_harness.mjs'

const BANK_APP = 'com.example.bank'
const BANK_CERT = 'aa11bb22cc33'
const BANK_PAGE = 'verified.examplebank.com'
const BANK_SITE = 'examplebank.com'
const OTHER_SITE = 'othersite.com'

let phoneServer
let extensionServer
let browser
let vaultPage

function pageRequest(overrides = {}) {
  return Object.assign({ mode: 'fill', domain: '', packageName: BANK_APP, appLabel: 'Example Bank', webDomain: BANK_PAGE, isBrowser: false, appCert: BANK_CERT, hasUsername: true, hasPassword: true, hasOtp: false, browserReply: false, emailField: false }, overrides)
}

async function bankPhone() {
  const phone = await newPhone(browser, phoneServer.url, { noBiometrics: true })
  await setUpWithPassword(phone)
  await addLogin(phone, BANK_SITE, 'dana', 'bank-pw-1!')
  await addLogin(phone, OTHER_SITE, 'omar', 'other-pw-2!')
  await phone.context.addInitScript(() => {
    window.__completed = null
    window.__closed = false
    window.Capacitor.Plugins.AutofillBridge = {
      getRequest: async () => JSON.parse(localStorage.getItem('__req') || '{"mode":""}'),
      complete: async (values) => { window.__completed = values },
      close: async () => { window.__closed = true }
    }
  })
  return phone
}

async function openRequest(phone, request) {
  await phone.page.evaluate((r) => localStorage.setItem('__req', JSON.stringify(r)), request)
  await phone.page.reload()
  await fillDialog(phone.page, [PASSWORD])
}

async function waitForPicker(page) {
  await page.waitForFunction(() => document.querySelectorAll('#fill-list .fill-item').length > 0, null, { timeout: 15000 })
  return { title: await page.textContent('#fill-title'), note: await page.textContent('#fill-sub') }
}

async function pickSite(page, site) {
  await page.locator('#fill-list .fill-item', { hasText: site }).first().click()
}

async function completed(page) {
  await page.waitForFunction(() => window.__completed !== null, null, { timeout: 15000 })
  return page.evaluate(() => window.__completed)
}

async function backToApp(phone) {
  await phone.page.evaluate(() => localStorage.removeItem('__req'))
  await phone.page.reload()
  await phone.page.waitForFunction(() => document.getElementById('view-loading').classList.contains('hidden'))
  await phone.page.fill('#input-unlock-password', PASSWORD)
  await phone.page.click('#btn-unlock-pw')
  await phone.page.waitForSelector('#view-app:not(.hidden)')
}

before(async () => {
  phoneServer = await startServer(REPO_ROOT)
  extensionServer = await startServer(EXTENSION_ROOT)
  browser = await launchBrowser()
  const context = await newExtensionContext(browser)
  vaultPage = await openPage(context, extensionServer.url + '/popup.html')
  await vaultPage.evaluate(() => {
    window.__freshVault = async () => {
      const store = await import('/store.js')
      await store.clearVaultData()
      const { generateMasterKey, masterKeyToCryptoKey } = await import('/crypto.js')
      const key = await masterKeyToCryptoKey(await generateMasterKey())
      const passwords = await import('/passwords.js')
      await passwords.ensureVault(key)
      await passwords.saveCredential('examplebank.com', 'dana', 'bank-pw-1!', key, [], 'username')
      return key
    }
  })
})

after(async () => {
  await browser.close()
  await phoneServer.close()
  await extensionServer.close()
})

test('a login page shown inside a banking app asks once, then fills from the link without asking again', async () => {
  const phone = await bankPhone()
  const { page } = phone
  await openRequest(phone, pageRequest())
  const picker = await waitForPicker(page)
  assert.match(picker.title, /Which site is Example Bank for\?/)
  assert.match(picker.note, /remembers your choice for this page in this app/)
  await pickSite(page, BANK_SITE)
  assert.deepEqual(await completed(page), { username: 'dana', password: 'bank-pw-1!', otp: '' })
  await openRequest(phone, pageRequest())
  assert.deepEqual(await completed(page), { username: 'dana', password: 'bank-pw-1!', otp: '' })
  assert.equal(await page.locator('#fill-list .fill-item').count(), 0)
  assert.deepEqual(page.errors, [])
  await phone.context.close()
})

test('the same app showing a page from another address asks again, and both pages then fill', async () => {
  const phone = await bankPhone()
  const { page } = phone
  await openRequest(phone, pageRequest())
  await waitForPicker(page)
  await pickSite(page, BANK_SITE)
  await completed(page)
  await openRequest(phone, pageRequest({ webDomain: 'login.lookalike-bank.com' }))
  const picker = await waitForPicker(page)
  assert.match(picker.note, /reported as login\.lookalike-bank\.com/)
  await page.evaluate(() => { window.__completed = null })
  await pickSite(page, BANK_SITE)
  await completed(page)
  await openRequest(phone, pageRequest({ webDomain: 'login.lookalike-bank.com' }))
  assert.equal((await completed(page)).username, 'dana')
  await openRequest(phone, pageRequest())
  assert.equal((await completed(page)).username, 'dana')
  await phone.context.close()
})

test('an app signed by a different key gets the warning and no automatic fill', async () => {
  const phone = await bankPhone()
  const { page } = phone
  await openRequest(phone, pageRequest())
  await waitForPicker(page)
  await pickSite(page, BANK_SITE)
  await completed(page)
  await openRequest(phone, pageRequest({ appCert: 'ff99ee88dd77' }))
  const picker = await waitForPicker(page)
  assert.match(picker.note, /not signed the way it was when you linked it/)
  assert.equal(await page.evaluate(() => window.__completed), null)
  await phone.context.close()
})

test('a page inside an app that Android did not identify is filled this time only', async () => {
  const phone = await bankPhone()
  const { page } = phone
  await openRequest(phone, pageRequest({ appCert: '' }))
  const picker = await waitForPicker(page)
  assert.match(picker.note, /Nothing is remembered/)
  await pickSite(page, BANK_SITE)
  await completed(page)
  await openRequest(phone, pageRequest({ appCert: '' }))
  await waitForPicker(page)
  assert.equal(await page.evaluate(() => window.__completed), null)
  await phone.context.close()
})

test('a native app screen of a linked app still fills, and the link lists its web pages in Settings', async () => {
  const phone = await bankPhone()
  const { page } = phone
  await openRequest(phone, pageRequest({ webDomain: '' }))
  const picker = await waitForPicker(page)
  assert.match(picker.note, /remembers your choice for this app/)
  await pickSite(page, BANK_SITE)
  await completed(page)
  await openRequest(phone, pageRequest())
  await waitForPicker(page)
  await page.evaluate(() => { window.__completed = null })
  await pickSite(page, BANK_SITE)
  await completed(page)
  await openRequest(phone, pageRequest({ webDomain: '' }))
  assert.equal((await completed(page)).username, 'dana')
  await openRequest(phone, pageRequest())
  assert.equal((await completed(page)).username, 'dana')
  await backToApp(phone)
  await phoneTab(page, 'settings')
  await page.waitForFunction(() => /com\.example\.bank/.test(document.getElementById('app-links-list').textContent), null, { timeout: 15000 })
  const listed = await page.textContent('#app-links-list')
  assert.match(listed, /com\.example\.bank\s+\u2192\s+examplebank\.com/)
  assert.match(listed, /Also fills its web pages on verified\.examplebank\.com/)
  assert.deepEqual(page.errors, [])
  await phone.context.close()
})

test('saving a login from a page inside an app remembers the site for that page', async () => {
  const phone = await bankPhone()
  const { page } = phone
  await openRequest(phone, pageRequest({ mode: 'save', username: 'dana', password: 'bank-pw-new!', expired: false }))
  await waitForPicker(page)
  await pickSite(page, BANK_SITE)
  await page.locator('#fill-actions button', { hasText: 'Update' }).click()
  await page.waitForFunction(() => /Encrypted in Valid Vault/.test((document.getElementById('msg-fill') || {}).textContent || ''), null, { timeout: 15000 })
  await openRequest(phone, pageRequest())
  assert.deepEqual(await completed(page), { username: 'dana', password: 'bank-pw-new!', otp: '' })
  await phone.context.close()
})

test('an app link keeps each web page once, keeps them when the same site is linked again, and drops them for a new signer', async () => {
  const result = await vaultPage.evaluate(async () => {
    const key = await window.__freshVault()
    const passwords = await import('/passwords.js')
    const pages = async () => (await passwords.listAppLinkPages(key))['com.example.bank'] || []
    await passwords.setAppLink('com.example.bank', 'examplebank.com', key, 'aa11', 'Verified.ExampleBank.com')
    await passwords.setAppLink('com.example.bank', 'examplebank.com', key, 'aa11', 'verified.examplebank.com')
    const once = await pages()
    await passwords.setAppLink('com.example.bank', 'examplebank.com', key, 'aa11')
    await passwords.setAppLink('com.example.bank', 'examplebank.com', key, 'aa11', 'secure.examplebank.com')
    const both = await pages()
    await passwords.setAppLink('com.example.bank', 'examplebank.com', key, 'bb22')
    const newSigner = await pages()
    let noCert = ''
    try { await passwords.setAppLink('com.example.bank', 'examplebank.com', key, '', 'verified.examplebank.com') } catch (e) { noCert = e.message }
    let badPage = ''
    try { await passwords.setAppLink('com.example.bank', 'examplebank.com', key, 'aa11', 'not a host') } catch (e) { badPage = e.message }
    for (let i = 0; i < 20; i++) await passwords.setAppLink('com.example.bank', 'examplebank.com', key, 'cc33', 'p' + i + '.examplebank.com')
    const capped = await pages()
    return { once, both, newSigner, noCert, badPage, capped: [capped.length, capped[0], capped[capped.length - 1]], links: await passwords.listAppLinks(key) }
  })
  assert.deepEqual(result.once, ['verified.examplebank.com'])
  assert.deepEqual(result.both, ['verified.examplebank.com', 'secure.examplebank.com'])
  assert.deepEqual(result.newSigner, [])
  assert.equal(result.noCert, 'Invalid app link')
  assert.equal(result.badPage, 'Invalid app link')
  assert.deepEqual(result.capped, [16, 'p4.examplebank.com', 'p19.examplebank.com'])
  assert.deepEqual(result.links, { 'com.example.bank': 'examplebank.com' })
})

test('a vault with malformed app link pages is refused, and links from older versions still read', async () => {
  const result = await vaultPage.evaluate(async () => {
    const key = await window.__freshVault()
    const passwords = await import('/passwords.js')
    const base = await passwords.readVaultTree(key)
    const withLink = (link) => Object.assign(JSON.parse(JSON.stringify(base)), { appLinks: { 'com.example.bank': Object.assign({ id: 'com.example.bank', site: 'examplebank.com', updatedAt: 1 }, link) } })
    const outcome = async (link) => {
      await passwords.writeVaultTree(withLink(link), key)
      try { await passwords.readVaultTree(key); return 'read' } catch (e) { return 'refused' }
    }
    const many = Array.from({ length: 17 }, (_, i) => 'p' + i + '.examplebank.com')
    return {
      older: await outcome({ cert: 'aa11' }),
      olderNoCert: await outcome({}),
      good: await outcome({ cert: 'aa11', webDomains: ['verified.examplebank.com'] }),
      notList: await outcome({ cert: 'aa11', webDomains: 'verified.examplebank.com' }),
      empty: await outcome({ cert: 'aa11', webDomains: [] }),
      noCert: await outcome({ webDomains: ['verified.examplebank.com'] }),
      badHost: await outcome({ cert: 'aa11', webDomains: ['https://verified.examplebank.com/'] }),
      repeated: await outcome({ cert: 'aa11', webDomains: ['a.examplebank.com', 'a.examplebank.com'] }),
      tooMany: await outcome({ cert: 'aa11', webDomains: many })
    }
  })
  assert.deepEqual(result, { older: 'read', olderNoCert: 'read', good: 'read', notList: 'refused', empty: 'refused', noCert: 'refused', badHost: 'refused', repeated: 'refused', tooMany: 'refused' })
})

test('syncing keeps the newer app link with its web pages on both sides', async () => {
  const result = await vaultPage.evaluate(async () => {
    const passwords = await import('/passwords.js')
    const meta = { version: 2, createdAt: 1, lastAccess: 1 }
    const phone = { meta, credentials: {}, appLinks: { 'com.example.bank': { id: 'com.example.bank', site: 'examplebank.com', cert: 'aa11', webDomains: ['verified.examplebank.com'], updatedAt: 2000 } } }
    const laptop = { meta, credentials: {}, appLinks: { 'com.example.bank': { id: 'com.example.bank', site: 'examplebank.com', cert: 'aa11', updatedAt: 1000 } } }
    return [passwords.mergeVaults(phone, laptop).appLinks['com.example.bank'].webDomains, passwords.mergeVaults(laptop, phone).appLinks['com.example.bank'].webDomains]
  })
  assert.deepEqual(result, [['verified.examplebank.com'], ['verified.examplebank.com']])
})
