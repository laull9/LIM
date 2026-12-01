import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { chromium } from 'playwright-core'
import { build } from 'vite'

const web = fileURLToPath(new URL('..', import.meta.url))
const exec = promisify(execFile)
const args = process.argv.slice(2)
if (args[0] === '--build' && args.length === 2) {
  await build({ root: web, configFile: false, publicDir: false, build: {
    outDir: resolve(args[1]), emptyOutDir: false,
    lib: { entry: { mls: 'src/chat/mls.ts', storage: 'src/chat/storage.ts' }, formats: ['es'] },
    rolldownOptions: { output: { entryFileNames: '[name].js' } },
  } })
} else {
  assert(args.length, 'Pass --build OUTPUT to build the current source, or one or more built directories to compare.')
  for (const [pool, match, legacy] of [[8, 'first', false], [8, 'last', false], [64, 'last', false], [64, 'last', true]]) {
    for (const directory of args) await measure(resolve(directory), { pool, match, legacy })
  }
}

// The browser runs the production MLS client and IndexedDB. Only the delivery service is in memory.
async function prepare({ pool, match, legacy }) {
  const { MlsClient } = await import('/mls.js')
  const { db, roomKey, trustScope } = await import('/storage.js')
  const signal = new AbortController().signal
  const generation = crypto.randomUUID()
  const room = crypto.randomUUID()
  const members = Array.from({ length: 8 }, () => ({
    generation, account: crypto.randomUUID(), device: crypto.randomUUID(),
  }))
  const [sender, receiver] = members
  const directories = new Map()
  const packages = new Map()
  let delivery
  let selected

  function client(actor) {
    const device = actor.device
    return new MlsClient({
      accountIdentity: async (_, account) => directories.get(account) ?? { account_id: account, devices: [] },
      registerIdentity: async (_, record) => directories.set(actor.account, {
        account_id: actor.account, identity_pub_base64: record.identity_pub_base64,
        devices: [{ ...record, device_id: device, revoked: false }],
      }),
      uploadKeyPackages: async (_, rows) => {
        const saved = packages.get(actor.account) ?? []
        saved.push(...rows.map((row) => ({ ...row, account_id: actor.account, device_id: device })))
        packages.set(actor.account, saved)
        // Other invitations may have claimed public packages while their private keys await Welcomes.
        return { uploaded: rows.length, available: rows.length }
      },
      claimKeyPackages: async (_, accounts) => ({ packages: accounts.map((account) => {
        const entries = packages.get(account)
        const pkg = entries.at(account === receiver.account && match === 'last' ? -1 : 0)
        if (account === receiver.account) selected = pkg.id
        return pkg
      }) }),
      createConversation: async (_, request) => {
        delivery = { ...request.welcomes.find((entry) => entry.device_id === receiver.device),
          group_instance_id: request.group_instance_id, epoch: '0', join_seq: '0' }
        return { conversation_id: room, profile: 'mls', group_instance_id: request.group_instance_id,
          epoch: '0', last_seq: '0', members: members.map(({ account }) => ({ account })) }
      },
      welcomes: async () => ({ welcomes: [delivery] }),
    }, actor)
  }

  await Promise.all(members.slice(2).map((member) => client(member).initialize(signal)))
  let recipient
  for (let i = 0; i < pool; i += 8) {
    recipient = client(receiver)
    await recipient.initialize(signal)
  }
  const group = await client(sender).create(members.slice(1).map(({ account }) => account), 'Welcome', signal)
  const original = await db.mlsIdentities.get(trustScope(receiver))
  const keys = Object.keys(original.packages)
  if (keys.length !== pool || keys.at(match === 'last' ? -1 : 0) !== selected) throw Error('Wrong KeyPackage fixture')
  if (legacy) {
    for (const pkg of Object.values(original.packages)) delete pkg.keyPackageRef
  }
  const scope = roomKey(receiver, room)
  globalThis.resetJoin = () => db.transaction('rw', db.mlsGroups, db.mlsTitles, db.mlsIdentities, async () => {
    await db.mlsGroups.delete(scope)
    await db.mlsTitles.delete(scope)
    await db.mlsIdentities.put(original)
  })
  globalThis.runJoin = async () => {
    const joined = await recipient.ensureGroup(group, signal)
    if (joined.title !== 'Welcome' || joined.groupInstanceId !== group.group_instance_id) throw Error('Wrong group')
  }
  globalThis.checkJoin = async () => {
    const stored = await db.mlsIdentities.get(original.key)
    if (stored.packages[selected] || Object.keys(stored.packages).length !== pool - 1) throw Error('Wrong key consumed')
  }
}

async function rendererRss(session) {
  const { processInfo } = await session.send('SystemInfo.getProcessInfo')
  const pids = processInfo.filter((entry) => entry.type === 'renderer').map((entry) => entry.id)
  assert(pids.length)
  const { stdout } = await exec('ps', ['-o', 'rss=', '-p', pids.join(',')])
  return stdout.trim().split(/\s+/).reduce((total, size) => total + Number(size), 0) / 1024
}

async function measure(directory, scenario) {
  const browser = await chromium.launch({ executablePath: process.env.LIM_CHROMIUM_EXECUTABLE,
    args: ['--enable-precise-memory-info'] })
  try {
    const page = await browser.newPage()
    await page.route('http://127.0.0.1/**', async (route) => {
      const path = new URL(route.request().url()).pathname
      if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<title>MLS benchmark</title>' })
      await route.fulfill({ contentType: 'text/javascript', body: await readFile(join(directory, basename(path))) })
    })
    await page.goto('http://127.0.0.1/')
    await page.evaluate(prepare, scenario)
    const cdp = await page.context().newCDPSession(page)
    const processes = await browser.newBrowserCDPSession()
    const samples = []
    for (let i = 0; i < 9; i++) {
      await page.evaluate(() => globalThis.resetJoin())
      await cdp.send('HeapProfiler.collectGarbage')
      const sample = await page.evaluate(async () => {
        const initial = performance.memory.usedJSHeapSize
        let peak = initial
        const sampleHeap = () => { peak = Math.max(peak, performance.memory.usedJSHeapSize) }
        const timer = setInterval(sampleHeap, 1)
        try {
          const start = performance.now()
          await globalThis.runJoin()
          const elapsed = performance.now() - start
          sampleHeap()
          return { ms: elapsed, heapMiB: (peak - initial) / 2 ** 20 }
        } finally {
          clearInterval(timer)
        }
      })
      if (process.platform === 'darwin' || process.platform === 'linux') sample.rssMiB = await rendererRss(processes)
      await page.evaluate(() => globalThis.checkJoin())
      if (i >= 2) samples.push(sample)
    }
    const median = (field) => Number(samples.map((s) => s[field]).sort((a, b) => a - b)[3].toFixed(2))
    console.log(JSON.stringify({ bundle: basename(directory), chromium: browser.version(), ...scenario,
      samples: samples.length, median_ms: median('ms'), median_peak_heap_delta_MiB: median('heapMiB'),
      median_post_join_renderer_RSS_MiB: samples[0].rssMiB === undefined ? undefined : median('rssMiB') }))
  } finally {
    await browser.close()
  }
}
