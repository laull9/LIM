import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { chromium } from 'playwright-core'

const origin = process.argv[2]
const dev = process.argv.includes('--dev')
const password = 'lim-demo-pass'
const button = (root, name) => root.getByRole('button', { name, exact: true })
const dialog = (page) => page.getByRole('dialog')
const auth = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('lim.account.v1')))

function observePage(page, issues) {
  page.setDefaultTimeout(12_000)
  page.on('pageerror', (error) => issues.push(error.message))
  if (dev) {
    page.on('request', (request) => {
      const url = new URL(request.url())
      const module = ['script', 'stylesheet'].includes(request.resourceType())
      const source = url.pathname.startsWith('/src/') || url.pathname.startsWith('/node_modules/.vite/deps/')
      if (url.origin === origin && (url.pathname === '/@vite/lazy' || (module && source))) {
        issues.push('开发页面请求了即时编译：' + url.pathname)
      }
    })
  }
}

async function rpc(method, params, token) {
  const response = await fetch(origin + '/rpc', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    body: JSON.stringify({ jsonrpc: '2.0', id: crypto.randomUUID(), method, params }),
  })
  const body = await response.json()
  assert.ok(body.result, JSON.stringify(body.error))
  return body.result
}

async function until(description, read) {
  const deadline = Date.now() + 12_000
  while (Date.now() < deadline) {
    const value = await read()
    if (value) return value
    await pause(100)
  }
  assert.fail(description)
}

async function login(page, identifier) {
  await page.goto(origin)
  await button(page, '用密码登录').click()
  await page.getByLabel('用户名或邮箱', { exact: true }).fill(identifier)
  await page.getByLabel('密码', { exact: true }).fill(password)
  await button(page, '进入会话').click()
  await page.getByRole('link', { name: /我的笔记/ }).waitFor()
}

async function accountMenu(page, action) {
  await button(page, '账号与设备').click()
  await page.getByRole('menuitem', { name: action, exact: true }).click()
}

async function pick(page, query) {
  await page.getByLabel('按用户名或昵称找人').fill(query)
  await dialog(page).getByRole('button', { name: new RegExp('@' + query) }).click()
}

async function visibleMessage(page, seq) {
  return page.evaluate((seq) => {
    const item = document.querySelector(`[data-read-seq="${seq}"]`)
    if (!item) return false
    const row = item.getBoundingClientRect()
    const view = item.closest('[data-virtuoso-scroller]').getBoundingClientRect()
    return row.top >= view.top - 2 && row.bottom <= view.bottom + 2
  }, seq)
}

async function verifyVoiceDecoder(page) {
  await page.getByRole('link', { name: /我的笔记/ }).click()
  await page.getByRole('heading', { name: '我的笔记', exact: true }).waitFor()
  await button(page, '录制语音消息').click()
  await page.getByLabel('剩余录音时间').filter({ hasText: /^0:5[0-8]$/ }).waitFor()
  await button(page, '停止录音').click()
  await button(page, '发送语音').click()
  await page.evaluate(() => {
    const native = HTMLMediaElement.prototype.canPlayType
    HTMLMediaElement.prototype.canPlayType = function (mime) {
      if (/^audio\/(ogg|webm)/i.test(mime)) {
        window.testVoiceMime = mime
        HTMLMediaElement.prototype.canPlayType = native
        return ''
      }
      return native.call(this, mime)
    }
  })
  await button(page, '播放语音').click()
  await button(page, '暂停语音').waitFor()
  assert.match(await page.evaluate(() => window.testVoiceMime), /^audio\/(ogg|webm)/i)
}

async function verifyEnrollment(browser, primary, issues, signInNewDevice = (page) => login(page, 'reader@example.test')) {
  await button(primary, '私聊').click()
  await pick(primary, 'bob')
  await button(dialog(primary), '开始私聊').click()
  await primary.getByRole('heading', { name: '鲍勃', exact: true }).waitFor()
  const url = primary.url()
  const device = await browser.newPage()
  observePage(device, issues)
  await signInNewDevice(device)
  await button(device, '授权本机接收加密消息').click()
  await button(device, '生成申请码').click()
  const code = await device.getByLabel('设备手动码').innerText()
  const qr = await device.getByAltText('用于设备授权的二维码').getAttribute('src')

  await accountMenu(primary, '账号与设备')
  await button(primary, '加密授权').click()
  await primary.evaluate((src) => {
    navigator.mediaDevices.getUserMedia = async () => {
      const image = new Image()
      image.src = src
      await image.decode()
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 400
      const context = canvas.getContext('2d')
      const draw = () => {
        context.fillStyle = 'white'
        context.fillRect(0, 0, 400, 400)
        context.drawImage(image, 40, 40, 320, 320)
      }
      draw()
      const stream = canvas.captureStream(8)
      const [track] = stream.getVideoTracks()
      window.testCameraTrack = track
      const timer = setInterval(() => track.readyState === 'ended' ? clearInterval(timer) : draw(), 120)
      return stream
    }
  }, qr)
  await button(primary, '扫码填入').click()
  await primary.waitForFunction((code) => document.querySelector('#device-authorization-code').value === code, code)
  await primary.waitForFunction(() => window.testCameraTrack?.readyState === 'ended')
  await button(primary, '签发授权码').click()
  await device.getByLabel('2. 填入登记设备签发的授权码').fill(await primary.getByLabel('设备手动码').innerText())
  await button(device, '导入授权码').click()
  await device.getByText('本机已获授权', { exact: true }).waitFor()
  await device.getByRole('status').getByText(/授权已导入/).waitFor()
  await button(primary, '同步会话授权').click()
  await primary.getByText(/已发出加入邀请/).waitFor()
  await button(dialog(primary), '关闭').click()
  await device.goto(url)
  const message = '设备授权后的加密消息'
  await primary.getByLabel('消息正文').fill(message)
  await button(primary, '发送').click()
  await device.locator('[data-read-seq]').getByText(message, { exact: true }).waitFor()
  await device.close()
}

async function virtualAuthenticator(page) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2', transport: 'internal', hasResidentKey: true,
      hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
    },
  })
  return { cdp, authenticatorId }
}

async function verifyPasskey(browser, issues) {
  const url = new URL(origin)
  url.hostname = 'localhost'
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  observePage(page, issues)
  await page.addInitScript(() => {
    const create = navigator.credentials.create.bind(navigator.credentials)
    let cancel = true
    navigator.credentials.create = (options) => {
      if (cancel) {
        cancel = false
        return Promise.reject(new DOMException('Canceled', 'NotAllowedError'))
      }
      return create(options)
    }
    let allowClipboard = true
    navigator.clipboard.readText = async () => {
      if (!allowClipboard) throw new DOMException('Permission denied', 'NotAllowedError')
      allowClipboard = false
      return 'f'.repeat(64)
    }
  })
  const { cdp, authenticatorId } = await virtualAuthenticator(page)
  await page.goto(url.href)
  const signup = button(page, '用设备解锁创建账号')
  await signup.waitFor()
  const card = page.locator('[aria-labelledby="connect-title"]')
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport)
    const bounds = await card.boundingBox()
    for (const title of ['用密码登录', '用密码创建账号', '连接受控设备']) {
      const trigger = button(page, title)
      await trigger.click()
      const panel = page.getByRole('dialog', { name: title })
      await panel.waitFor()
      assert.deepEqual(await card.boundingBox(), bounds)
      await button(panel, '关闭').click()
      await panel.waitFor({ state: 'hidden' })
      assert.deepEqual(await card.boundingBox(), bounds)
    }
  }
  await button(page, '连接受控设备').click()
  const devicePanel = page.getByRole('dialog', { name: '连接受控设备' })
  const identify = () => page.waitForRequest((request) => request.url().endsWith('/rpc')
    && request.postDataJSON()?.method === 'session.info')
  const readAttempt = identify()
  await button(devicePanel, '从剪贴板连接').click()
  assert.equal((await readAttempt).headers().authorization, 'Bearer ' + 'f'.repeat(64))
  await devicePanel.getByRole('alert').waitFor()
  await button(devicePanel, '从剪贴板连接').click()
  await devicePanel.getByRole('alert').getByText(/浏览器无法读取剪贴板/).waitFor()
  const pasteAttempt = identify()
  await devicePanel.getByLabel('粘贴管理员令牌').evaluate((field) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', 'f'.repeat(64))
    field.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  })
  assert.equal((await pasteAttempt).headers().authorization, 'Bearer ' + 'f'.repeat(64))
  await devicePanel.getByRole('alert').waitFor()
  await button(devicePanel, '关闭').click()

  const bounds = await card.boundingBox()
  await signup.click()
  await page.getByRole('alert').getByText(/设备验证未完成/).waitFor()
  assert.deepEqual(await card.boundingBox(), bounds)
  for (const label of ['用户名', '登录邮箱（选填）', '密码']) {
    assert.equal(await page.getByLabel(label, { exact: true }).count(), 0)
  }
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await signup.click()
  await page.getByRole('link', { name: /我的笔记/ }).waitFor()
  const registered = await auth(page)
  assert.match(registered.username, /^lim_[0-9a-f]{20}$/)

  async function passkeyLogin(device) {
    await button(device, '用设备解锁登录').click()
    await device.getByRole('link', { name: /我的笔记/ }).waitFor()
    const identity = await auth(device)
    assert.equal(identity.account, registered.account)
    return identity
  }
  await accountMenu(page, '退出登录')
  assert.equal((await passkeyLogin(page)).device, registered.device)

  const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId })
  assert.equal(credentials.length, 1)
  await page.setViewportSize({ width: 1280, height: 800 })
  await verifyEnrollment(browser, page, issues, async (device) => {
    const authenticator = await virtualAuthenticator(device)
    await authenticator.cdp.send('WebAuthn.addCredential', {
      authenticatorId: authenticator.authenticatorId, credential: credentials[0],
    })
    await device.goto(url.href)
    assert.notEqual((await passkeyLogin(device)).device, registered.device)
  })
  await page.close()
}

const browser = await chromium.launch({
  executablePath: process.env.LIM_CHROMIUM_EXECUTABLE,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
})
try {
  const desktop = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } })
  const issues = []
  for (const page of [desktop, mobile]) observePage(page, issues)
  await desktop.route('**/rpc', (route) => {
    const request = route.request().postDataJSON()
    return request.method === 'auth.providers'
      ? route.fulfill({ json: { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } } })
      : route.continue()
  })
  await desktop.goto(origin)
  await button(desktop, '用密码登录').click()
  await desktop.getByLabel('用户名', { exact: true }).fill('reader@example.test')
  await desktop.getByLabel('密码', { exact: true }).fill(password)
  await button(desktop, '进入会话').click()
  await desktop.getByRole('alert').getByText(/此服务使用用户名登录/).waitFor()
  assert.equal(await button(desktop, '使用 GitHub 登录').count(), 0)
  await desktop.unroute('**/rpc')
  await desktop.goto(origin)
  await button(desktop, '用密码创建账号').click()
  await desktop.getByLabel('用户名', { exact: true }).fill('reviewer')
  await desktop.getByLabel('登录邮箱（选填）').fill('reader@example.test')
  await desktop.getByLabel('密码', { exact: true }).fill(password)
  await button(desktop, '创建并进入').click()
  await desktop.getByRole('link', { name: /我的笔记/ }).waitFor()
  assert.equal(await desktop.getByText('我的笔记', { exact: true }).count(), 1)
  const owner = await auth(desktop)
  await accountMenu(desktop, '退出登录')
  await login(desktop, 'READER@EXAMPLE.TEST')
  assert.equal((await auth(desktop)).device, owner.device)
  await login(mobile, 'bob')

  await button(desktop, '加好友').click()
  await pick(desktop, 'bob')
  await desktop.getByLabel('验证附言（选填）').fill('协作测试')
  await button(desktop, '发送申请').click()
  await mobile.getByRole('button', { name: /^联系人/ }).click()
  await mobile.getByRole('button', { name: /^好友申请/ }).click()
  assert.ok(await button(mobile, '加好友').isVisible())
  await button(mobile, '同意 reviewer 的申请').click()
  await button(mobile, '返回通讯录').click()
  assert.ok(await button(mobile, '创建群聊').isVisible())
  assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await button(mobile, '我的群聊').click()
  await button(mobile, '创建群聊').click()
  await dialog(mobile).getByLabel('群名称').waitFor()
  await button(dialog(mobile), '关闭').click()
  await button(desktop, '创建群聊').click()
  await desktop.getByLabel('群名称').fill('协作群')
  await pick(desktop, 'alice')
  assert.ok(await button(dialog(desktop), '创建群聊').isDisabled())
  await pick(desktop, 'bob')
  await dialog(desktop).getByRole('radio', { name: /宿主可读/ }).check()
  await button(dialog(desktop), '创建群聊').click()
  await desktop.getByRole('heading', { name: '协作群' }).waitFor()

  const conversation_id = new URL(desktop.url()).pathname.split('/').at(-1)
  const room = { generation: owner.generation, conversation_id }
  const reader = await rpc('account.login', {
    generation: room.generation, username: 'bob', password,
    device_id: crypto.randomUUID(), device_name: '另一台阅读设备',
  })
  assert.equal(reader.account, (await auth(mobile)).account)
  const sender = (await auth(desktop)).access_token
  for (let number = 1; number <= 115; number++) {
    await rpc('message.send', { ...room, client_message_id: crypto.randomUUID(), content_type: 'text/plain',
      text: '阅读定位 ' + number }, sender)
  }
  await rpc('conversation.read', { ...room, through: '30' }, reader.access_token)
  const readPosition = async () => {
    const result = await rpc('conversation.list', { generation: room.generation }, reader.access_token)
    return Number(result.conversations.find((entry) => entry.conversation_id === conversation_id).read_seq)
  }
  await mobile.reload()
  const group = mobile.getByRole('link', { name: /协作群/ })
  await group.getByLabel('85 条未读消息').waitFor()
  await group.click()
  await until('首条未读 #31 应在可视区', () => visibleMessage(mobile, 31))
  await until('阅读游标应停在已显示的消息', async () => {
    const seq = await readPosition()
    return seq >= 31 && seq < 60
  })
  await button(mobile, '返回会话列表').click()
  await button(mobile, '查记录').click()
  await mobile.locator('#history-query').fill('阅读定位 93')
  await dialog(mobile).getByRole('button', { name: /阅读定位 93/ }).click()
  await until('搜索应定位到原消息 #93', () => visibleMessage(mobile, 93))
  assert.ok(await readPosition() < 60)
  await button(mobile, '返回阅读位置').click()
  console.log('已验证阅读起点和搜索定位，开始断网与重连测试。')
  await mobile.context().setOffline(true)
  await button(mobile, '回到最新').click()
  await until('回到最新应完整显示 #115', () => visibleMessage(mobile, 115))
  assert.ok(await readPosition() < 115)
  await mobile.context().setOffline(false)
  await until('重连应向账号同步阅读位置', async () => await readPosition() === 115)
  console.log('离线阅读进度已同步到另一台设备。')

  await verifyVoiceDecoder(desktop)
  await verifyEnrollment(browser, desktop, issues)
  await accountMenu(desktop, '账号与设备')
  await button(desktop, '登录方式').click()
  await button(desktop, '绑定 GitHub').click()
  await desktop.getByRole('heading', { name: 'GitHub 已绑定' }).waitFor()
  await button(desktop, '返回会话').click()
  await accountMenu(desktop, '退出登录')
  await button(desktop, '使用 GitHub 登录').click()
  await desktop.getByRole('link', { name: /我的笔记/ }).waitFor()
  const linked = await auth(desktop)
  assert.equal(linked.account, owner.account)
  assert.equal(linked.device, owner.device)
  await accountMenu(desktop, '账号与设备')
  await button(desktop, '登录方式').click()
  await button(desktop, '解除绑定').click()
  await desktop.getByText('GitHub 绑定已解除。').waitFor()
  await button(dialog(desktop), '关闭').click()
  await accountMenu(desktop, '退出登录')
  await button(desktop, '使用 GitHub 登录').click()
  await desktop.getByLabel('用户名', { exact: true }).fill('reviewer')
  await button(desktop, '创建账号并进入').click()
  await desktop.getByRole('alert').getByText(/用户名已被使用/).waitFor()
  await desktop.getByLabel('用户名', { exact: true }).fill('github_reviewer')
  await button(desktop, '创建账号并进入').click()
  await desktop.getByRole('link', { name: /我的笔记/ }).waitFor()
  assert.notEqual((await auth(desktop)).account, owner.account)
  await verifyPasskey(browser, issues)
  assert.deepEqual(issues, [])
  console.log('设备解锁、登录卡片尺寸、管理员令牌粘贴、邮箱与 GitHub、移动端好友申请和建群、离线阅读、语音解码和 MLS 新设备扫码授权均通过。')
} finally {
  await browser.close()
}
