import { defineConfig } from '@playwright/test'

const port = 43187
const baseURL = `http://127.0.0.1:${port}`

export default defineConfig({
  testDir: './browser-test',
  timeout: 60_000,
  use: {
    browserName: 'chromium',
    baseURL,
    // Keep host candidates usable on test runners without working multicast DNS.
    launchOptions: { args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] },
  },
  webServer: {
    command: `node browser-test/server.mjs ${port}`,
    url: baseURL,
  },
})
