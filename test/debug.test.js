/* Copyright (c) 2018-2026 Voxgig and other contributors, MIT License */
'use strict'

const { test, afterEach } = require('node:test')
const assert = require('node:assert/strict')

const Net = require('node:net')

const Seneca = require('seneca')
const WebSocket = require('ws')

// The built plugin: src/debug.ts loads the web server module by its path
// relative to dist/.
const DebugPlugin = require('../dist/debug')

// Port 0 lets the operating system choose free ports, so that test runs in
// parallel do not clash. Set SENECA_DEBUG_TEST_EXPRESS_PORT and
// SENECA_DEBUG_TEST_WS_PORT to use fixed ports instead (earlier versions of
// this test used 9099 and 9098).
const EXPRESS_PORT = +(process.env.SENECA_DEBUG_TEST_EXPRESS_PORT || 0)
const WS_PORT = +(process.env.SENECA_DEBUG_TEST_WS_PORT || 0)

// Instances to close after each test, also when it fails.
let open = []
afterEach(async () => {
  const closing = open
  open = []
  for (const si of closing) {
    if (!si.flags.closed) {
      await si.close()
    }
  }
})

test('happy', async () => {
  process.argv.push('--seneca.print.tree')

  const si = seneca_instance()

  await si.ready()

  si.message('a:1', async function (msg) {
    return { x: msg.x }
  })
    .message('b:1', async function (msg) {
      const a1 = await this.post('a:1,x:2')
      return { x: a1.x, y: msg.y }
    })
    .message('c:1', async function (msg) {
      throw new Error('C1')
    })

  const out = await si.post('b:1,y:3')
  assert.deepEqual(out, { x: 2, y: 3 })

  await assert.rejects(si.post('c:1'), { message: /C1/ })

  // The default debug store recorded the messages.
  const { msgmapdata } = shared(si).debugDataStores[0].debugDataStore.get()
  const patterns = Object.values(msgmapdata).map((m) => m.data.meta.pattern)
  assert.ok(patterns.includes('b:1'))
  assert.ok(patterns.includes('a:1'))

  await si.close()
})

test('web', async () => {
  const si = seneca_instance()
  await si.ready()

  const { expressApp, wsServer } = shared(si)
  const base = 'http://127.0.0.1:' + expressApp.address().port

  const config = await (await fetch(base + '/config')).json()
  assert.deepEqual(config, { port: WS_PORT, expressPort: EXPRESS_PORT })

  assert.equal(shared(si).active, true)
  let res = await fetch(base + '/toggle?active=false', { method: 'POST' })
  assert.deepEqual(await res.json(), { ok: true })
  assert.equal(shared(si).active, false)

  res = await fetch(base + '/toggle?active=true', { method: 'POST' })
  assert.deepEqual(await res.json(), { ok: true })
  assert.equal(shared(si).active, true)

  assert.ok(wsServer.address().port > 0)

  await si.close()

  // seneca.close() closes the web and WebSocket servers.
  assert.equal(expressApp.listening, false)
  assert.equal(wsServer.address(), null)
})

test('debug-store', async () => {
  const si = seneca_instance()
  await si.ready()

  const created = await si.post('sys:debug,cmd:create_debug_store')
  assert.equal(created.success, true)
  assert.equal(typeof created.id, 'string')
  assert.equal(shared(si).debugDataStores.length, 2)

  si.message('d:1', async function (msg) {
    return { d: 1 }
  })
  await si.post('d:1')

  const destroyed = await si.post('sys:debug,cmd:destroy_debug_store', {
    id: created.id,
  })
  assert.equal(destroyed.success, true)
  const patterns = Object.values(destroyed.msgmapdata).map(
    (m) => m.data.meta.pattern
  )
  assert.ok(patterns.includes('d:1'))
  assert.equal(shared(si).debugDataStores.length, 1)

  assert.equal(
    (await si.post('sys:debug,cmd:destroy_debug_store')).success,
    false
  )
  assert.equal(
    (await si.post('sys:debug,cmd:destroy_debug_store,id:not-a-store'))
      .success,
    false
  )

  await si.close()
})

// Connections that are still open, such as the debug UI's WebSocket, are
// ended by seneca.close(), which resolves once both servers have closed.
// Otherwise they keep the servers open, and the process alive.
test('close-connections', async () => {
  const si = seneca_instance()
  await si.ready()

  const { expressApp, wsServer } = shared(si)

  const client = new WebSocket('ws://127.0.0.1:' + wsServer.address().port)
  const clientOpen = new Promise((resolve, reject) =>
    client.on('open', resolve).on('error', reject)
  )
  const clientClosed = new Promise((resolve) => client.on('close', resolve))

  // An HTTP request in progress: its body has not arrived.
  const socket = Net.connect(expressApp.address().port, '127.0.0.1')
  const socketOpen = new Promise((resolve, reject) =>
    socket.on('connect', resolve).on('error', reject)
  )
  const socketClosed = new Promise((resolve) => socket.on('close', resolve))
  const requested = new Promise((resolve) =>
    expressApp.once('request', resolve)
  )

  try {
    await clientOpen
    assert.equal(wsServer.clients.size, 1)

    await socketOpen
    socket.write(
      'POST /toggle HTTP/1.1\r\nHost: localhost\r\n' +
        'Content-Type: application/json\r\nContent-Length: 100\r\n\r\n{'
    )
    await requested

    const closed = []
    expressApp.on('close', () => closed.push('express'))
    wsServer.on('close', () => closed.push('ws'))

    await si.close()

    assert.deepEqual(closed.sort(), ['express', 'ws'])
    assert.equal(wsServer.clients.size, 0)
    assert.equal(await within(clientClosed, 1000), true)
    assert.equal(await within(socketClosed, 1000), true)
  } finally {
    client.terminate()
    socket.destroy()
  }
})

// With option flame and a plugin named flame loaded, the trace toggle is
// passed on as sys:flame,capture:<bool>, the message @seneca/flame handles.
test('flame', async () => {
  const capture = []

  const si = track(Seneca({ legacy: false }))
    .test()
    .use(function flame() {
      this.message('sys:flame', async function (msg) {
        capture.push(msg.capture)
        return { capture: msg.capture }
      })
    })
    .use(DebugPlugin, {
      express: { port: EXPRESS_PORT },
      ws: { port: WS_PORT },
      flame: true,
    })

  await si.ready()

  await si.post('sys:debug,area:trace,active:false')
  assert.equal(shared(si).active, false)
  await si.post('sys:debug,area:trace,active:true')
  assert.equal(shared(si).active, true)

  assert.deepEqual(capture, [false, true])

  // Without option flame, sys:flame is not called.
  const si0 = track(Seneca({ legacy: false }))
    .test()
    .use(function flame() {
      this.message('sys:flame', async function (msg) {
        capture.push(msg.capture)
        return { capture: msg.capture }
      })
    })
    .use(DebugPlugin, {
      express: { port: EXPRESS_PORT },
      ws: { port: WS_PORT },
    })
  await si0.ready()
  await si0.post('sys:debug,area:trace,active:false')
  assert.deepEqual(capture, [false, true])

  await si.close()
  await si0.close()
})

function seneca_instance(fin, testmode) {
  return track(Seneca({ legacy: false }))
    .test(fin, testmode)
    .use(DebugPlugin, {
      express: {
        port: EXPRESS_PORT,
        host: 'localhost',
      },
      ws: {
        port: WS_PORT,
      },
      wspath: '/debug',
      prod: false,
    })
    .use('@seneca/entity')
}

// Resolves to true if the promise resolves within ms milliseconds.
function within(promise, ms) {
  let timer
  return Promise.race([
    promise.then(() => true),
    new Promise((resolve) => (timer = setTimeout(resolve, ms, false))),
  ]).finally(() => clearTimeout(timer))
}

function track(si) {
  open.push(si)
  return si
}

// The plugin's shared resources: web servers and debug stores.
function shared(si) {
  return si.find_plugin('debug').shared
}
