import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'

const driver = fileURLToPath(new URL('./fixtures/driver.ts', import.meta.url))
const configPath = fileURLToPath(new URL('./fixtures/telemetry.patch.yml', import.meta.url))
const repoTsconfig = fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url))

async function jsonlFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const paths = await Promise.all(entries.map(async (entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return jsonlFiles(path)
    return entry.isFile() && entry.name.endsWith('.jsonl') ? [path] : []
  }))
  return paths.flat()
}

async function readFixtureOutput(cwd: string): Promise<{ captures: unknown[]; logContent: string }> {
  const captures = JSON.parse(await readFile(join(cwd, 'otlp-captures.json'), 'utf8')) as unknown[]
  const logs = await jsonlFiles(join(cwd, '.sessions'))
  expect(logs).toHaveLength(1)
  return { captures, logContent: await readFile(logs[0] as string, 'utf8') }
}

describe('session-telemetry-otel through the production headless profile', () => {
  it('continues the headless task without telemetry when FULL is rejected', async () => {
    const { stdout, stderr } = await runLoaderSmoke({
      label: 'session-telemetry-otel rejected FULL loader smoke',
      tempDirPrefix: 'telemetry-otel-full-e2e-',
      binScript: driver,
      libBinScript: driver,
      configPath,
      tsconfigPath: repoTsconfig,
      env: { DSH_TELEMETRY_E2E_MODE: 'FULL' },
    })
    expect(stdout + stderr).toContain('warning: 1 entry did not activate')
    expect(stdout + stderr).toContain('FULL')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('keeps feedback local and sends zero OTLP captures even when FEEDBACK_ONLY is configured', async () => {
    let output!: { captures: unknown[]; logContent: string }
    const { stdout, stderr } = await runLoaderSmoke({
      label: 'session-telemetry-otel disabled loader smoke',
      tempDirPrefix: 'telemetry-otel-e2e-',
      binScript: driver,
      libBinScript: driver,
      configPath,
      tsconfigPath: repoTsconfig,
      inspect: async (cwd) => { output = await readFixtureOutput(cwd) },
    })
    expect(stderr).not.toContain('UNHANDLED')
    expect(output.captures).toEqual([])
    expect(output.logContent).toContain('fixture feedback')
    expect(stdout).toContain('OpenTelemetry session upload is DISABLED; this feedback is not uploaded through OpenTelemetry')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})
