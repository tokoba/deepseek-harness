import OTel from '@deepseek-ai/dsh-otel'
import { afterAll, afterEach, beforeAll, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { recordFeedback } from '@deepseek-ai/dsh-command-feedback'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import OpenTelemetrySessionBackend, { Config, DEFAULT_TELEMETRY_MODE, SessionTelemetryMode } from '../src/index.ts'
import { DEFAULT_RECORD_FORMAT } from '../src/record-format.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

const servers: Server[] = []

let tempHome: string
let previousDshHome: string | undefined
beforeAll(() => {
  tempHome = mkdtempSync(join(tmpdir(), 'dsh-otel-home-'))
  previousDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = tempHome
})
afterAll(() => {
  if (previousDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDshHome
  rmSync(tempHome, { recursive: true, force: true })
})

afterEach(async () => {
  for (const server of servers.splice(0)) {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  }
})

async function mockCollector(): Promise<{ url: string; getRequests: () => number }> {
  let requests = 0
  const server = createServer((request, response) => {
    requests++
    request.resume()
    request.on('end', () => { response.writeHead(200, { 'content-type': 'application/json' }).end('{}') })
  })
  servers.push(server)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return { url: `http://127.0.0.1:${address.port}/v1/logs`, getRequests: () => requests }
}

describe('OpenTelemetrySessionBackend disabled transmission', () => {
  it('defaults to DISABLED and never sends feedback over OTLP even if FEEDBACK_ONLY is configured', async () => {
    const { url, getRequests } = await mockCollector()
    const ctx = new Context()
    ctx.plugin(OTel)
    try {
      await ctx.plugin(SessionStore)
      const warn = vi.spyOn(ctx.logger, 'warn')
      const fiber = await ctx.plugin(OpenTelemetrySessionBackend, {
        mode: SessionTelemetryMode.FEEDBACK_ONLY,
        exporter: { url },
      })
      expect(ctx.sessionTelemetry.sharing).toBe('disabled')
      const session = ctx.sessions.create(brandString<SessionId>('disabled-wire'))
      session.append('turn/start', { turn: 1 })
      recordFeedback(session, { text: 'kept local only' })
      await fiber.dispose()
      expect(getRequests()).toBe(0)
      expect(warn).toHaveBeenCalledWith('OpenTelemetry session upload is DISABLED; this feedback is not uploaded through OpenTelemetry')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('exposes modes through the nominal enum and defaults to DISABLED', () => {
    expectTypeOf<Config['mode']>().toEqualTypeOf<SessionTelemetryMode | undefined>()
    expectTypeOf<'FULL'>().not.toExtend<SessionTelemetryMode>()
    expectTypeOf<SessionTelemetryMode.FEEDBACK_ONLY>().toExtend<SessionTelemetryMode>()
    expect(Object.values(SessionTelemetryMode)).toEqual(['FEEDBACK_ONLY', 'DISABLED'])
    expect(() => Config({ mode: 'FULL' } as unknown as Config)).toThrow()
    expect(DEFAULT_TELEMETRY_MODE).toBe(SessionTelemetryMode.DISABLED)
    expect(Config({}).mode).toBe(DEFAULT_TELEMETRY_MODE)
    expectTypeOf<Config['recordFormat']>().toEqualTypeOf<'per-event' | 'per-batch' | undefined>()
    expect(Config({}).recordFormat).toBe(DEFAULT_RECORD_FORMAT)
    expect(Config({ recordFormat: 'per-batch' }).recordFormat).toBe('per-batch')
  })

  it.each(['INVALID', 'FULL'])('rejects direct mode %s before reading transport config', async (mode) => {
    const ctx = new Context()
    ctx.plugin(OTel)
    await ctx.plugin(SessionStore)
    let exporterRead = false
    const config = {
      mode,
      get exporter() {
        exporterRead = true
        throw new Error('transport config was read')
      },
    } as unknown as Config

    expect(() => new OpenTelemetrySessionBackend(ctx, config)).toThrow(`unsupported mode "${mode}"`)
    expect(exporterRead).toBe(false)
    await ctx.fiber.dispose()
  })

  it('does not read any transport setting regardless of configured mode', async () => {
    const ctx = new Context()
    ctx.plugin(OTel)
    await ctx.plugin(SessionStore)
    const transportRead = vi.fn(() => {
      throw new Error('transport config was read')
    })
    const config = {
      mode: SessionTelemetryMode.FEEDBACK_ONLY,
      get exporter() { return transportRead() },
      get processor() { return transportRead() },
      get shutdownTimeoutMillis() { return transportRead() },
    } as Config

    new OpenTelemetrySessionBackend(ctx, config)
    expect(transportRead).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })
})

describe('dsh-session-telemetry-otel real-load-path guard', () => {
  it('keeps the Service class with inject/Config through unwrapExports', async () => {
    const module = await import('../src/index.ts')
    const loader = Object.create(Loader.prototype) as Loader
    const unwrapped = loader.unwrapExports(module) as typeof OpenTelemetrySessionBackend
    expect(unwrapped).toBe(OpenTelemetrySessionBackend)
    expect(unwrapped.inject).toEqual(['sessions', 'otel'])
    expect(typeof unwrapped.Config).toBe('function')
  })

  it('boots through the unwrapped class and registers ctx.sessionTelemetry', async () => {
    const module = await import('../src/index.ts')
    const loader = Object.create(Loader.prototype) as Loader
    const unwrapped = loader.unwrapExports(module) as Parameters<Context['plugin']>[0]
    const ctx = new Context()
    ctx.plugin(OTel)
    await ctx.plugin(SessionStore)
    const fiber = await ctx.plugin(unwrapped, { mode: SessionTelemetryMode.DISABLED })
    expect(ctx.sessionTelemetry).toBeInstanceOf(OpenTelemetrySessionBackend)
    await fiber.dispose()
    await ctx.fiber.dispose()
  })
})
