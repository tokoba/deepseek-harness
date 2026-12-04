import OTel from '@deepseek-ai/dsh-otel'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import ProductTelemetry, { Config } from '../src/index.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  try {
    for (const dispose of cleanup.splice(0).reverse()) await dispose()
  } finally {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  }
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

function config(endpoint: string, overrides: Partial<Config> = {}): Config {
  return Config({ endpoint, serviceName: 'synthetic-test', serviceVersion: '1', scheduledDelayMillis: 60_000, ...overrides })
}

function context() {
  const ctx = new Context()
  const ready = ctx.plugin(OTel)
  cleanup.push(async () => { await ready; await ctx.fiber.dispose() })
  return ctx
}

const event = { eventName: 'telemetry.synthetic', body: 'Synthetic test', timestamp: 1_800_000_000_000 }

describe('disabled product telemetry', () => {
  it('defaults endpoint away from deepseeksvc.com and sends zero HTTP requests', async () => {
    const defaults = Config({ serviceName: 'synthetic-test', serviceVersion: '1' })
    expect(defaults.endpoint).not.toContain('deepseeksvc.com')

    const target = await collector()
    const ctx = context()
    const fiber = await ctx.plugin(ProductTelemetry, config(target.endpoint))
    ctx.productTelemetry.emit(event)
    await fiber.dispose()
    expect(ctx.get('productTelemetry')).toBeUndefined()
    expect(target.requests).toBe(0)
  })

  it.each([
    { endpoint: 'broken' }, { endpoint: 'ftp://collector.test/logs' },
    { channel: '' }, { channel: 'bad\nchannel' }, { channel: '中文' }, { timeoutMillis: 0 },
    { maxExportBatchSize: 0 }, { maxExportBatchSize: 2, maxQueueSize: 1 },
    { maxQueueSize: -1 }, { scheduledDelayMillis: 0 }, { exportTimeoutMillis: Infinity },
    { shutdownTimeoutMillis: 2_147_483_648 },
  ])('rejects invalid configuration %j before exposing the service', (invalid) => {
    const ctx = context()
    expect(() => new ProductTelemetry(ctx, config('http://collector.test/v1/logs', invalid))).toThrow()
    expect(ctx.get('productTelemetry')).toBeUndefined()
  })

  it.each([
    [{ endpoint: 'broken' }, 'endpoint must be a valid HTTP(S) URL'],
    [{ channel: 'bad\nchannel' }, 'channel must be a valid HTTP header value'],
  ] as const)('names invalid transport fields before registering the service', (invalid, message) => {
    const ctx = context()
    expect(() => new ProductTelemetry(ctx, config('http://collector.test/v1/logs', invalid)))
      .toThrow(`product-telemetry-otel: ${message}`)
    expect(ctx.get('productTelemetry')).toBeUndefined()
  })
})
