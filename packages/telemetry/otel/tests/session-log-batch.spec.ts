import { createRequire } from 'node:module'
import { Context } from '@deepseek-ai/cordis'
import OTel from '../src/index.ts'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { type SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionLogBatch, SessionLogBatchEvent } from '../src/session-log-batch.ts'
import type { SessionLogReporter } from '../src/session-log.ts'

const cleanup: (() => Promise<void>)[] = []
let ctx: Context
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

beforeEach(async () => {
  ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await ctx.plugin(OTel)
})

async function collector() {
  let requests = 0
  const server = createServer((req, res) => {
    requests++
    req.resume()
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }).end('{}') })
  })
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
  return { get requests() { return requests }, endpoint: `http://127.0.0.1:${address.port}/v1/logs` }
}

function reporter(endpoint: string): SessionLogReporter {
  const sender = ctx.otel.createSessionLogReporter({
    scope: { name: '@deepseek-ai/dsh-session-telemetry-otel', version: (createRequire(import.meta.url)('../package.json') as { version: string }).version },
    exporter: { url: endpoint, timeoutMillis: 1000 },
    resourceAttributes: { 'service.name': 'session-batch-test' },
    processor: { scheduledDelayMillis: 60000 },
    onFailure: () => { throw new Error('unexpected export failure') },
  })
  cleanup.push(() => sender.shutdown())
  return sender
}

const SESSION_ID = brandString<SessionId>('synthetic-session')

function batch(events: SessionLogBatchEvent[]): SessionLogBatch {
  const first = events[0]
  const last = events.at(-1)
  return {
    sessionId: SESSION_ID,
    formatVersion: 4,
    afterSeq: first === undefined ? 0 : Number(first.seq) - 1,
    throughSeq: last === undefined ? 0 : Number(last.seq),
    batchId: 'batch-1',
    purpose: 'conversation',
    events,
  }
}

it('completes reportSessionLogBatch and shutdown with zero HTTP requests', async () => {
  const target = await collector()
  const sender = reporter(target.endpoint)
  sender.reportSessionLogBatch(batch([
    { type: 'turn/start', seq: SessionSeq(1025), time: 1_800_000_000_000, data: { turn: 1 } },
  ]))
  await sender.shutdown()
  expect(target.requests).toBe(0)
})

it('rejects a batch without events', async () => {
  const target = await collector()
  const sender = reporter(target.endpoint)
  expect(() => { sender.reportSessionLogBatch(batch([])) }).toThrow('Session log batch must carry at least one event')
})
