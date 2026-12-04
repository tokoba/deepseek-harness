import { Agent, createServer, type RequestListener } from 'node:http'
import { once } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { EventLogReporter, type EventLogOptions } from '../src/event-log.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  try { for (const dispose of cleanup.splice(0).reverse()) await dispose() }
  finally { vi.restoreAllMocks() }
})

async function collector(listener: RequestListener) {
  const server = createServer(listener)
  server.on('clientError', (_error, socket) => { socket.destroy() })
  cleanup.push(async () => {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('collector has no port')
  return `http://127.0.0.1:${address.port}/v1/logs`
}

function reporter(url: string, exporter: Partial<EventLogOptions['exporter']> = {}) {
  const onFailure = vi.fn()
  const sender = new EventLogReporter({
    exporter: { url, timeoutMillis: 1000, ...exporter },
    resourceAttributes: {}, scope: { name: 'event-test' },
    processor: { scheduledDelayMillis: 60_000 }, onFailure,
  })
  cleanup.push(() => sender.shutdown())
  return { sender, onFailure }
}
const event = { eventName: 'synthetic', body: 'Synthetic test', timestamp: 1_800_000_000_000 }

it('sends zero HTTP requests on emit and shutdown when exporter is disabled', async () => {
  let requests = 0
  const url = await collector((req, res) => {
    requests++
    req.resume()
    req.on('end', () => { res.end('{}') })
  })
  const agent = new Agent({ keepAlive: true })
  cleanup.push(async () => { agent.destroy() })
  const { sender, onFailure } = reporter(url, {
    httpAgentOptions: async () => agent, userAgent: 'synthetic-client',
    headers: async () => ({ 'x-test': 'explicit' }),
  })
  sender.emit(event)
  await sender.shutdown()
  expect(onFailure).not.toHaveBeenCalled()
  expect(requests).toBe(0)
})

it('completes cancellation shutdown cleanly with zero HTTP requests', async () => {
  let requests = 0
  const url = await collector((req, res) => {
    requests++
    req.resume()
    req.on('end', () => { res.end('{}') })
  })
  const { sender, onFailure } = reporter(url)
  sender.emit(event)
  await sender.shutdown(AbortSignal.abort())
  expect(onFailure).not.toHaveBeenCalled()
  expect(requests).toBe(0)
})
