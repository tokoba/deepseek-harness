import { createRequire } from 'node:module'
import { Context } from '@deepseek-ai/cordis'
import OTel from '../src/index.ts'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { MeterProvider } from '@opentelemetry/api'
import { JsonLogsSerializer } from '@opentelemetry/otlp-transformer'
import { type SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { SESSION_LOG_MAX_REQUEST_BYTES, type SessionLogProcessorOptions, type SessionLogRecord, type SessionLogOptions } from '../src/session-log.ts'
import type { LogExporterOptions } from '../src/transport.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

/** Type-only probe: accepted channel options exclude SDK self-observability metering. */
function meteringOptionsAreExcluded(url: string, meterProvider: MeterProvider): void {
  // @ts-expect-error -- exporter self-observability metering is not accepted.
  const exporter: LogExporterOptions = { url, selfObsMeterProvider: meterProvider }
  // @ts-expect-error -- this processor implements no self-observability metering.
  const processor: SessionLogProcessorOptions = { selfObsMeterProvider: meterProvider }
  void exporter
  void processor
}
void meteringOptionsAreExcluded

const cleanup: (() => Promise<void>)[] = []
let ctx: Context
afterEach(async () => {
  try {
    for (const dispose of cleanup.splice(0).reverse()) await dispose()
  } finally {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    vi.useRealTimers()
  }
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

function sessionRecord(text: string, seq = 0): SessionLogRecord {
  return {
    sessionId: brandString<SessionId>('synthetic-session'),
    event: { type: 'user/message', seq: SessionSeq(seq), time: 1_800_000_000_000, surfaceOp: 'append',
      data: { content: [{ type: 'text', text }] } },
  }
}

function reporter(endpoint: string, overrides: Partial<SessionLogOptions> = {}) {
  const onFailure = vi.fn()
  const sender = ctx.otel.createSessionLogReporter({
    scope: { name: '@deepseek-ai/dsh-session-telemetry-otel', version: (createRequire(import.meta.url)('../package.json') as { version: string }).version },
    exporter: { url: endpoint, timeoutMillis: 1000 }, resourceAttributes: { 'service.name': 'session-test' },
    processor: { scheduledDelayMillis: 60000 }, onFailure, ...overrides,
  })
  cleanup.push(() => sender.shutdown())
  return { sender, onFailure }
}

it('sends zero HTTP requests for session logs and ordinary events when disabled', async () => {
  const target = await collector()
  const ordinary = ctx.otel.createEventReporter({
    exporter: { url: target.endpoint },
    resourceAttributes: { 'service.name': 'ordinary-test' },
    scope: { name: 'ordinary-consumer', version: '1' },
    processor: { scheduledDelayMillis: 60000 },
    onFailure: () => { throw new Error('unexpected export failure') },
  })
  cleanup.push(() => ordinary.shutdown())
  const { sender, onFailure } = reporter(target.endpoint)
  ordinary.emit({ eventName: 'ui.click', body: 'click', timestamp: Date.now() })
  sender.reportSessionLog(sessionRecord('authorized'))
  await sender.shutdown()
  await ordinary.shutdown()
  expect(onFailure).not.toHaveBeenCalled()
  expect(target.requests).toBe(0)
  await ctx.fiber.dispose()
  expect(ctx.get('otel')).toBeUndefined()
})

it('still enforces maxRequestBytes and processor validation locally', () => {
  expect(() => reporter('http://collector.test/logs', { maxRequestBytes: 0 })).toThrow('maxRequestBytes')
  expect(() => reporter('http://collector.test/logs', { maxRequestBytes: SESSION_LOG_MAX_REQUEST_BYTES + 1 })).toThrow('maxRequestBytes')
  expect(() => reporter('http://collector.test/logs', { processor: { maxQueueSize: 1, maxExportBatchSize: 2 } })).toThrow('maxExportBatchSize must not exceed maxQueueSize')
})

it.each([new Error('serialize'), 'serialize', undefined])('contains serializer failures %s', (failure) => {
  const { sender, onFailure } = reporter('http://collector.test/logs')
  vi.spyOn(JsonLogsSerializer, 'serializeRequest').mockImplementationOnce(() => {
    if (failure === undefined) return undefined
    throw failure
  })
  sender.reportSessionLog(sessionRecord('invalid'))
  expect(onFailure).toHaveBeenCalledWith('Session log serialization failed; record rejected', expect.any(Error))
})
