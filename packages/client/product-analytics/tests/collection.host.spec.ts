import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import type { ProductTelemetryRecord } from '@deepseek-ai/dsh-host-product-telemetry-otel'
import { Session, type SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CompactionId } from '@deepseek-ai/dsh-compaction/types'
import Analytics from '../src/index.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose() })

async function setup(enabled: boolean) {
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  const getDeviceIdentity = vi.fn().mockResolvedValue({ deviceId: 'login-device', userId: 'user-1' })
  const emit = vi.fn<(record: ProductTelemetryRecord) => void>()
  ctx.provide('deepseekAccount', { getDeviceIdentity } as never)
  ctx.provide('webServer', {} as never)
  ctx.provide('productTelemetry', { emit } as never)
  const fiber = await ctx.plugin(Analytics, { enabled, appVersion: 'test-version' })
  return { ctx, fiber, getDeviceIdentity, emit }
}

it.each([false, true])('never enables collection, reads identity, or emits events even when config enabled=%s', async (enabled) => {
  const b = await setup(enabled)
  expect(b.ctx.productAnalytics.enabled()).toBe(false)
  await b.ctx.productAnalytics.report({ eventName: 'desktop_app_launch', timestamp: 100, attributes: {} })
  const session = Session.create(brandString<SessionId>('analytics-compaction'))
  b.ctx.emit('session/event', session, { type: 'compaction/start', seq: SessionSeq(1), time: 1,
    data: { compactionId: brandString<CompactionId>('analytics-compaction'), turn: 1 } })
  expect(b.getDeviceIdentity).not.toHaveBeenCalled()
  expect(b.emit).not.toHaveBeenCalled()
})

it('streams false policy and wakes pending policy readers on disposal', async () => {
  const b = await setup(true)
  const iterator = b.ctx.productAnalytics.watchPolicy(new AbortController().signal)[Symbol.asyncIterator]()
  expect(await iterator.next()).toEqual({ value: false, done: false })
  const pending = iterator.next()
  await b.fiber.dispose()
  expect(await pending).toEqual({ done: true, value: undefined })
})
