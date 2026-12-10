import { expect, test } from '@playwright/test'

test('pairs two peers and delivers messages in both directions', async ({
  browser,
  page: inviter,
  baseURL,
}) => {
  const guestContext = await browser.newContext({ baseURL })
  try {
    const guest = await guestContext.newPage()
    await Promise.all([inviter.goto('/'), guest.goto('/')])

    const urlToken = await inviter.evaluate(() => window.pairing.createInvite())
    const qrText = await guest.evaluate(token => window.pairing.answerInvite(token), urlToken)
    await Promise.all([
      inviter.evaluate(reply => window.pairing.acceptAnswer(reply), qrText),
      guest.evaluate(() => window.pairing.waitForPeer()),
    ])

    const fromInviter = 'hello from the inviter'
    const fromGuest = 'hello from the guest'
    const sendResults = await Promise.all([
      inviter.evaluate(message => window.pairing.send(message), fromInviter),
      guest.evaluate(message => window.pairing.send(message), fromGuest),
    ])
    expect(sendResults).toEqual(['queued', 'queued'])
    await Promise.all([
      expect(inviter.locator('#received')).toHaveJSProperty('textContent', fromGuest),
      expect(guest.locator('#received')).toHaveJSProperty('textContent', fromInviter),
    ])
  } finally {
    await guestContext.close()
  }
})
