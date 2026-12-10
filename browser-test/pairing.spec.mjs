import { expect, test } from '@playwright/test'

test('either paired peer can open a named channel and close it independently', async ({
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

    const cursor = { name: 'cursor', delivery: 'unreliable', message: 'cursor position' }
    const notes = { name: 'notes', message: 'first note' }
    expect(
      await Promise.all([
        inviter.evaluate(channel => window.pairing.openChannel(channel), cursor),
        guest.evaluate(channel => window.pairing.openChannel(channel), notes),
      ]),
    ).toEqual(['queued', 'queued'])
    await expect
      .poll(() => guest.evaluate(() => window.pairing.readChannel('cursor')))
      .toEqual({
        delivery: 'unreliable',
        message: 'cursor position',
        closed: false,
      })
    await expect
      .poll(() => inviter.evaluate(() => window.pairing.readChannel('notes')))
      .toEqual({
        delivery: 'reliable',
        message: 'first note',
        closed: false,
      })

    await inviter.evaluate(() => window.pairing.closeChannel('cursor'))
    await expect
      .poll(() => guest.evaluate(() => window.pairing.readChannel('cursor')))
      .toMatchObject({ closed: true })
    expect(
      await inviter.evaluate(() =>
        window.pairing.sendOnChannel({ name: 'notes', message: 'reply' }),
      ),
    ).toBe('queued')
    await expect
      .poll(() => guest.evaluate(() => window.pairing.readChannel('notes')))
      .toMatchObject({ message: 'reply', closed: false })
    expect(await inviter.evaluate(() => window.pairing.send('still paired'))).toBe('queued')
    await expect(guest.locator('#received')).toHaveJSProperty('textContent', 'still paired')
  } finally {
    await guestContext.close()
  }
})
