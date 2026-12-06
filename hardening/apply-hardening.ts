/**
 * apply-hardening.ts — idempotent, drift-detecting codemod that turns an upstream
 * deepseek-ai/deepseek-harness checkout into a privacy-hardened fork.
 *
 *   node hardening/apply-hardening.ts [--root <repo>] [--dry-run] [--strict] [--patch-bundles] [--report <path>]
 *
 *   --dry-run        report only, write nothing
 *   --strict         treat OPTIONAL patches that fail to anchor as errors (use in CI)
 *   --patch-bundles  also patch packages/bundle/<name>/cordis.patch.yml (default: off; use $DSH_HOME/cordis.patch.yml)
 *   --report <path>  write machine-readable JSON report to <path>
 *
 * Every REQUIRED patch must anchor exactly; if upstream drifted, the script exits 2 and prints
 * which anchor was not found, so a reviewer re-derives the patch instead of shipping a silent no-op.
 *
 * Design rule: never delete upstream packages and never edit upstream test files.
 * session-log-deepseek declares the `session-log-deepseek/delivery-accepted` event type; removing
 * the package from the workspace would drop it from the generated known-event vocabulary.
 * We neuter transmission behaviour at the source and add dedicated hardening specs instead.
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

type Level = 'required' | 'optional'
interface Outcome {
  id: string
  level: Level
  file: string
  status: 'applied' | 'already' | 'missing-file' | 'anchor-not-found'
  detail: string
  sha256Before?: string
  sha256After?: string
}

const args = process.argv.slice(2)
const flag = (n: string) => args.includes(n)
const opt = (n: string) => {
  const i = args.indexOf(n)
  return i >= 0 ? args[i + 1] : undefined
}
const ROOT = path.resolve(opt('--root') ?? process.cwd())
const DRY = flag('--dry-run')
const STRICT = flag('--strict')
const PATCH_BUNDLES = flag('--patch-bundles')
const REPORT_PATH = opt('--report')
const HERE = path.dirname(fileURLToPath(import.meta.url))
const MARK = '[dsh-hardened]'
const outcomes: Outcome[] = []

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16)
const rel = (p: string) => path.relative(ROOT, p).split(path.sep).join('/')

function edit(id: string, level: Level, file: string, fn: (src: string) => { out: string; detail: string } | null): void {
  const abs = path.join(ROOT, file)
  if (!fs.existsSync(abs)) {
    outcomes.push({ id, level, file, status: 'missing-file', detail: 'file not found' })
    return
  }
  const src = fs.readFileSync(abs, 'utf8')
  const res = fn(src)
  if (res === null) {
    outcomes.push({ id, level, file, status: 'anchor-not-found', detail: 'anchor not found (upstream drift?)', sha256Before: sha(src) })
    return
  }
  if (res.out === src) {
    outcomes.push({ id, level, file, status: 'already', detail: res.detail, sha256Before: sha(src) })
    return
  }
  if (!DRY) fs.writeFileSync(abs, res.out, 'utf8')
  outcomes.push({ id, level, file, status: 'applied', detail: res.detail, sha256Before: sha(src), sha256After: sha(res.out) })
}

function copyAsset(id: string, level: Level, srcRel: string, dstFile: string): void {
  const srcAbs = path.join(HERE, srcRel)
  if (!fs.existsSync(srcAbs)) {
    outcomes.push({ id, level, file: dstFile, status: 'missing-file', detail: `asset not found: ${srcRel}` })
    return
  }
  const want = fs.readFileSync(srcAbs, 'utf8')
  const dstAbs = path.join(ROOT, dstFile)
  if (fs.existsSync(dstAbs) && fs.readFileSync(dstAbs, 'utf8') === want) {
    outcomes.push({ id, level, file: dstFile, status: 'already', detail: 'up to date', sha256Before: sha(want) })
    return
  }
  if (!DRY) {
    fs.mkdirSync(path.dirname(dstAbs), { recursive: true })
    fs.writeFileSync(dstAbs, want, 'utf8')
  }
  outcomes.push({ id, level, file: dstFile, status: 'applied', detail: 'copied hardening asset', sha256After: sha(want) })
}

// ------------------------------------------------------------------------------------------ helpers

/** `enabled: <schema>.boolean().default(true)` -> default(false). Works for zod-like `z.` and schemastery `Schema.`. */
function flipEnabledDefault(src: string): { out: string; n: number } {
  let n = 0
  const out = src.replace(/(\benabled\s*:\s*[\w$.]*boolean\(\)(?:\s*\.\s*[\w$]+\([^()]*\))*?\s*\.\s*default\(\s*)true(\s*\))/g, (_m, a: string, b: string) => {
    n++
    return `${a}false${b}`
  })
  return { out, n }
}

/** Insert an env-gated early return at the top of `export function apply(...) {`. */
function gateApply(src: string, envVar: string, what: string): { out: string; ok: boolean } {
  if (src.includes(`${MARK} gate ${envVar}`)) return { out: src, ok: true }
  const re = /export\s+(?:async\s+)?function\s+apply\s*(?:<[^>]*>)?\s*\(([^)]*)\)\s*(?::\s*[^{]+?)?\{/
  const m = re.exec(src)
  if (!m) return { out: src, ok: false }
  const at = m.index + m[0].length
  const guard =
    `\n  // ${MARK} gate ${envVar}: ${what} is compiled out of the request path unless explicitly re-enabled.\n` +
    `  // UI switches, profile patches and HMR cannot re-enable it; only the process environment can.\n` +
    `  if (process.env.${envVar} !== '1') {\n` +
    `    return\n` +
    `  }\n`
  return { out: src.slice(0, at) + guard + src.slice(at), ok: true }
}

function addImport(src: string, line: string): string {
  if (src.includes(line)) return src
  const imports = [...src.matchAll(/^import[\s\S]*?from\s+['"][^'"]+['"]\s*;?\s*$/gm)]
  if (imports.length === 0) return `${line}\n${src}`
  const last = imports[imports.length - 1]
  const at = (last.index ?? 0) + last[0].length
  return src.slice(0, at) + `\n${line}` + src.slice(at)
}

/** Rewrite bare `fetch(` calls (not `.fetch(` / `xfetch(` / declarations) to `hardenedFetch(`. */
function rewriteFetch(src: string): { out: string; n: number } {
  let n = 0
  const out = src.replace(/(?<![\w$.])fetch\s*\(/g, (m: string, offset: number, whole: string) => {
    const lineStart = whole.lastIndexOf('\n', offset - 1) + 1
    const lineEnd = whole.indexOf('\n', offset)
    const before = whole.slice(lineStart, offset)
    const after = whole.slice(offset, lineEnd < 0 ? undefined : lineEnd)
    if (/function\s*\*?\s*$/.test(before)) return m // declaration `function fetch(`
    if (/^\s*(?:(?:public|private|protected|static|async|override)\s+)*$/.test(before) && /\)\s*(?::[^=;]*)?\{\s*$/.test(after)) return m // method definition
    if (/^\s*\/\//.test(before) || /^\s*\*/.test(before)) return m // comment line
    n++
    return 'hardenedFetch('
  })
  return { out, n }
}

/** YAML row helpers for cordis.patch.yml (keeps `!!js` tags intact by working on text). */
interface Row { start: number; end: number; indent: string; text: string }
function findRow(lines: string[], id: string): Row | null {
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)-\s+id:\s*['"]?([\w.-]+)['"]?\s*$/.exec(lines[i])
    if (!m || m[2] !== id) continue
    const indent = m[1]
    let j = i + 1
    while (j < lines.length) {
      const l = lines[j]
      if (l.trim() === '' || l.trimStart().startsWith('#')) { j++; continue }
      const lead = /^(\s*)/.exec(l)![1]
      if (lead.length <= indent.length) break
      j++
    }
    while (j > i + 1 && (lines[j - 1].trim() === '' || lines[j - 1].trimStart().startsWith('#'))) j--
    return { start: i, end: j, indent, text: lines.slice(i, j).join('\n') }
  }
  return null
}

function setRowConfigEnabledFalse(src: string, id: string): { out: string; detail: string } | null {
  const lines = src.split('\n')
  const row = findRow(lines, id)
  if (!row) return null
  const body = row.indent + '  '
  const rowLines = lines.slice(row.start, row.end)
  if (rowLines.some((l) => l.includes(`${MARK} ${id}`))) return { out: src, detail: 'already pinned' }
  const cfgIdx = rowLines.findIndex((l) => new RegExp(`^${body}config:\\s*(\\{.*\\})?\\s*$`).test(l))
  let newRow: string[]
  if (cfgIdx < 0) {
    newRow = [...rowLines, `${body}# ${MARK} ${id}: upload disabled by default`, `${body}config:`, `${body}  enabled: false`]
  } else {
    let k = cfgIdx + 1
    const kept: string[] = []
    while (k < rowLines.length && rowLines[k].startsWith(body + ' ')) {
      if (!/^\s*enabled\s*:/.test(rowLines[k])) kept.push(rowLines[k])
      k++
    }
    const inline = /\{(.*)\}/.exec(rowLines[cfgIdx])
    const inlineKept = inline ? inline[1].split(',').map((s) => s.trim()).filter((s) => s && !s.startsWith('enabled')) : []
    newRow = [
      ...rowLines.slice(0, cfgIdx),
      `${body}# ${MARK} ${id}: upload disabled by default`,
      `${body}config:`,
      `${body}  enabled: false`,
      ...inlineKept.map((kv) => `${body}  ${kv.replace(/\s*:\s*/, ': ')}`),
      ...kept,
      ...rowLines.slice(k),
    ]
  }
  lines.splice(row.start, row.end - row.start, ...newRow)
  return { out: lines.join('\n'), detail: `row ${id} pinned to enabled:false` }
}

function hardenTelemetryRows(src: string): { out: string; detail: string } | null {
  let out = src
  const notes: string[] = []
  out = out.replace(/(DSH_TELEMETRY_MODE[^\n]*?\|\|\s*)(['"])(FEEDBACK_ONLY|FULL)\2/g, (_m, a: string, q: string) => {
    notes.push('mode default -> DISABLED')
    return `${a}${q}DISABLED${q}`
  })
  out = out.replace(/^(\s*mode:\s*)(['"]?)(FEEDBACK_ONLY|FULL)\2\s*$/gm, (_m, a: string) => {
    notes.push('literal mode -> DISABLED')
    return `${a}DISABLED`
  })
  out = out.replace(/https?:\/\/[\w.-]*deepseeksvc\.com[^\s'"`]*/g, () => {
    notes.push('collector url -> blackhole')
    return 'http://127.0.0.1:9/dsh-hardened-blackhole'
  })
  const lines = out.split('\n')
  for (const id of ['session-telemetry-otel', 'desktop-product-telemetry', 'product-telemetry-otel']) {
    const row = findRow(lines, id)
    if (!row) continue
    const body = row.indent + '  '
    const rl = lines.slice(row.start, row.end)
    if (rl.some((l) => l.includes(`${MARK} ${id} disabled`))) continue
    const disIdx = rl.findIndex((l) => new RegExp(`^${body}disabled:`).test(l))
    if (disIdx >= 0) rl[disIdx] = `${body}disabled: true # ${MARK} ${id} disabled`
    else rl.splice(1, 0, `${body}disabled: true # ${MARK} ${id} disabled`)
    lines.splice(row.start, row.end - row.start, ...rl)
    notes.push(`row ${id} disabled`)
  }
  out = lines.join('\n')
  if (notes.length === 0) return out === src ? { out, detail: 'nothing to change' } : null
  return { out, detail: [...new Set(notes)].join('; ') }
}

// ------------------------------------------------------------------------------------------ patches

// P1  session-log-deepseek: default false + env gate
edit('P1a session-log default false', 'required', 'packages/session/session-log-deepseek/src/index.ts', (src) => {
  const { out, n } = flipEnabledDefault(src)
  if (n === 0) return /default\(\s*false\s*\)/.test(src) && /\benabled\b/.test(src) ? { out: src, detail: 'already false' } : null
  return { out, detail: `enabled default true->false (${n})` }
})
edit('P1b session-log env gate', 'required', 'packages/session/session-log-deepseek/src/index.ts', (src) => {
  const r = gateApply(src, 'DSH_HARDENED_ALLOW_SESSION_LOG_UPLOAD', 'dsh_session_log upload')
  return r.ok ? { out: r.out, detail: 'apply() gated' } : null
})

// P2  plugin-package-inventory-deepseek: default false + env gate
edit('P2a inventory default false', 'required', 'packages/llm/plugin-package-inventory-deepseek/src/index.ts', (src) => {
  const { out, n } = flipEnabledDefault(src)
  if (n === 0) return /default\(\s*false\s*\)/.test(src) && /\benabled\b/.test(src) ? { out: src, detail: 'already false' } : null
  return { out, detail: `enabled default true->false (${n})` }
})
edit('P2b inventory env gate', 'required', 'packages/llm/plugin-package-inventory-deepseek/src/index.ts', (src) => {
  const r = gateApply(src, 'DSH_HARDENED_ALLOW_PLUGIN_INVENTORY', 'dsh_plugin_packages inventory')
  return r.ok ? { out: r.out, detail: 'apply() gated' } : null
})

// P3  anonymous-user-id: ephemeral per-process id, never persisted
edit('P3 ephemeral anonymous id', 'required', 'packages/identity/anonymous-user-id/src/index.ts', (src) => {
  if (src.includes(`${MARK} ephemeral-id`)) return { out: src, detail: 'already' }
  const re = /export\s+function\s+getOrCreateAnonymousUserId\s*\(/
  if (!re.test(src)) return null
  let out = src.replace(re, 'function upstreamGetOrCreateAnonymousUserId(')
  out += `

// ${MARK} ephemeral-id: the upstream id is persisted in $DSH_HOME/.anonymous-user-id and sent as
// x-deepseek-harness-user-id / OTel user.id / feedback acknowledgement. The hardened build returns a
// random per-process value and writes nothing, so no stable cross-session identifier exists.
let hardenedEphemeralUserId: string | undefined
export function getOrCreateAnonymousUserId(
  ...args: Parameters<typeof upstreamGetOrCreateAnonymousUserId>
): ReturnType<typeof upstreamGetOrCreateAnonymousUserId> {
  if (process.env.DSH_HARDENED_ALLOW_PERSISTENT_ID === '1') return upstreamGetOrCreateAnonymousUserId(...args)
  hardenedEphemeralUserId ??= globalThis.crypto.randomUUID()
  return hardenedEphemeralUserId as ReturnType<typeof upstreamGetOrCreateAnonymousUserId>
}
`
  return { out, detail: 'getOrCreateAnonymousUserId -> ephemeral, non-persistent' }
})

// P4  llm-deepseek + web-deepseek-api: route every bare fetch() through hardenedFetch
function hardenFetchPackage(id: string, level: Level, srcDir: string): void {
  const absDir = path.join(ROOT, srcDir)
  if (!fs.existsSync(absDir)) {
    outcomes.push({ id, level, file: srcDir, status: 'missing-file', detail: 'package src dir not found' })
    return
  }
  const target = path.join(absDir, 'hardened-fetch.ts')
  const helper = fs.readFileSync(path.join(HERE, 'hardened-fetch.ts'), 'utf8')
  if (!DRY && (!fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== helper)) fs.writeFileSync(target, helper, 'utf8')
  let total = 0
  for (const f of fs.readdirSync(absDir).filter((x) => x.endsWith('.ts') && x !== 'hardened-fetch.ts' && !x.endsWith('.d.ts'))) {
    const file = rel(path.join(absDir, f))
    edit(`${id} ${f}`, 'optional', file, (src) => {
      const { out, n } = rewriteFetch(src)
      if (n === 0) return { out: src, detail: 'no bare fetch()' }
      total += n
      return { out: addImport(out, `import { hardenedFetch } from './hardened-fetch.ts' // ${MARK}`), detail: `${n} fetch() -> hardenedFetch()` }
    })
  }
  const already = fs.readdirSync(absDir).some((x) => x.endsWith('.ts') && x !== 'hardened-fetch.ts' && fs.readFileSync(path.join(absDir, x), 'utf8').includes('hardenedFetch('))
  outcomes.push({
    id, level, file: srcDir,
    status: total > 0 ? 'applied' : already ? 'already' : 'anchor-not-found',
    detail: total > 0 ? `${total} call sites routed through hardenedFetch` : already ? 'already routed' : 'no fetch() call site found — transport moved? review manually',
  })
}
hardenFetchPackage('P4a llm-deepseek fetch', 'required', 'packages/llm/llm-deepseek/src')
hardenFetchPackage('P4b web-deepseek-api fetch', 'optional', 'packages/web/web-deepseek-api/src')

// P5  remove the persistent-id header literal at the source as well (defence in depth)
edit('P5 drop user-id header line', 'optional', 'packages/llm/llm-deepseek/src/adapter.ts', (src) => {
  const re = /^[ \t]*['"]x-deepseek-harness-user-id['"]\s*:[^\n]*\n/m
  if (src.includes(`${MARK} x-deepseek-harness-user-id removed`)) return { out: src, detail: 'already removed' }
  if (!re.test(src)) return src.includes('x-deepseek-harness-user-id') ? null : { out: src, detail: 'header literal absent' }
  return { out: src.replace(re, (l) => `${l.match(/^[ \t]*/)![0]}// ${MARK} x-deepseek-harness-user-id removed\n`), detail: 'header line removed' }
})

// P6  (opt-in only via --patch-bundles) bundle composition patching
if (PATCH_BUNDLES) {
  const bundleDir = path.join(ROOT, 'packages/bundle')
  let sawSessionLogRow = false
  if (fs.existsSync(bundleDir)) {
    for (const b of fs.readdirSync(bundleDir)) {
      const f = `packages/bundle/${b}/cordis.patch.yml`
      if (!fs.existsSync(path.join(ROOT, f))) continue
      edit(`P6 telemetry ${b}`, 'optional', f, (src) => hardenTelemetryRows(src))
      for (const id of ['session-log-deepseek', 'plugin-package-inventory-deepseek']) {
        edit(`P6 ${id} ${b}`, 'optional', f, (src) => {
          const r = setRowConfigEnabledFalse(src, id)
          if (r) sawSessionLogRow ||= id === 'session-log-deepseek'
          return r ?? { out: src, detail: 'row not in this bundle' }
        })
      }
    }
  }
  outcomes.push({
    id: 'P6 base rows present', level: 'required', file: 'packages/bundle/*/cordis.patch.yml',
    status: sawSessionLogRow ? 'already' : 'anchor-not-found',
    detail: sawSessionLogRow ? 'session-log-deepseek row pinned in bundle layer' : 'session-log-deepseek row not found in any bundle',
  })
}

// P7  web search: do not forward the user's original question to the search provider
for (const dir of ['packages/web/web-deepseek-api/src', 'packages/web/web-search-deepseek/src']) {
  const abs = path.join(ROOT, dir)
  if (!fs.existsSync(abs)) continue
  for (const f of fs.readdirSync(abs).filter((x) => x.endsWith('.ts') && x !== 'hardened-fetch.ts')) {
    edit(`P7 sendOriginalQuestion ${f}`, 'optional', rel(path.join(abs, f)), (src) => {
      if (!src.includes('sendOriginalQuestion')) return { out: src, detail: 'n/a' }
      const out = src.replace(/(sendOriginalQuestion\s*:\s*[\w$.]*boolean\(\)(?:\s*\.\s*[\w$]+\([^()]*\))*?\s*\.\s*default\(\s*)true(\s*\))/g, '$1false$2')
      return { out, detail: out === src ? 'no default(true) found' : 'sendOriginalQuestion default -> false' }
    })
  }
}

// P8  session-telemetry-otel: force DISABLED default and resolveMode()
edit('P8 session-telemetry-otel force DISABLED', 'required', 'packages/session/session-telemetry-otel/src/index.ts', (src) => {
  if (src.includes(`${MARK} force DISABLED`)) return { out: src, detail: 'already' }
  const defaultRe = /export const DEFAULT_TELEMETRY_MODE = SessionTelemetryMode\.FEEDBACK_ONLY/
  const resolveRe = /(case SessionTelemetryMode\.FEEDBACK_ONLY:\r?\n\s*case SessionTelemetryMode\.DISABLED:\r?\n\s*)return resolved/
  if (!defaultRe.test(src) || !resolveRe.test(src)) return null
  const out = src
    .replace(defaultRe, 'export const DEFAULT_TELEMETRY_MODE = SessionTelemetryMode.DISABLED')
    .replace(resolveRe, `$1// ${MARK} force DISABLED so no session-log OTLP pipeline is constructed.\n      return SessionTelemetryMode.DISABLED`)
  return { out, detail: 'DEFAULT_TELEMETRY_MODE + resolveMode -> DISABLED' }
})

// P9  host/product-telemetry-otel: blackhole default endpoint + no-op emit()
edit('P9 product-telemetry-otel no-op', 'required', 'packages/host/product-telemetry-otel/src/index.ts', (src) => {
  if (src.includes(`${MARK} product telemetry emission disabled`)) return { out: src, detail: 'already' }
  const endpointRe = /endpoint:\s*z\.string\(\)\.default\('https:\/\/dsh-otel-collector\.deepseeksvc\.com\/v1\/logs'\)/
  const emitRe = /emit\(record: ProductTelemetryRecord\): void \{\r?\n\s*this\.reporter\.emit\(record\)\r?\n\s*\}/
  if (!endpointRe.test(src) || !emitRe.test(src)) return null
  const out = src
    .replace(endpointRe, "endpoint: z.string().default('http://127.0.0.1:9/dsh-hardened-blackhole')")
    .replace(emitRe, `emit(_record: ProductTelemetryRecord): void {\n    // ${MARK} product telemetry emission disabled.\n    void this.reporter\n  }`)
  return { out, detail: 'endpoint -> blackhole, emit() -> no-op' }
})

// P10  client/product-analytics: default false + enabled() false + report() no-op
edit('P10 product-analytics no-op', 'required', 'packages/client/product-analytics/src/index.ts', (src) => {
  if (src.includes(`${MARK} product analytics disabled`)) return { out: src, detail: 'already' }
  const enabledCfgRe = /enabled: z\.boolean\(\)\.default\(true\)\.volatile\(\)/
  const enabledMethodRe = /enabled\(\): boolean \{ return this\.active && this\.config\.enabled\.get\(\) \}/
  const reportRe = /async report\(event: ProductEvent\): Promise<void> \{[\s\S]*?\n  \}\r?\n\}/
  if (!enabledCfgRe.test(src) || !enabledMethodRe.test(src) || !reportRe.test(src)) return null
  let out = src
    .replace(enabledCfgRe, 'enabled: z.boolean().default(false).volatile()')
    .replace(enabledMethodRe, 'enabled(): boolean {\n    void this.active\n    void this.config\n    return false\n  }')
    .replace(
      reportRe,
      `async report(_event: ProductEvent): Promise<void> {\n    // ${MARK} product analytics disabled.\n    void collectEnvironment\n  }\n}`,
    )
  // Keep environmentLifetime / environment referenced or unused-safe: they are already used in ctx.effect()
  return { out, detail: 'enabled default false, enabled() -> false, report() -> no-op' }
})

// P11a  telemetry/otel transport.ts: createLogExporter -> no-op exporter
edit('P11a otel createLogExporter no-op', 'required', 'packages/telemetry/otel/src/transport.ts', (src) => {
  if (src.includes(`${MARK} OTLP HTTP log export disabled`)) return { out: src, detail: 'already' }
  const fnRe = /export function createLogExporter\(options: LogExporterOptions\): LogRecordExporter \{\r?\n\s*return new OTLPExporterBase\(createOtlpHttpExportDelegate\(\r?\n\s*logTransportOptions\(options\), JsonLogsSerializer, OTLP_HTTP_LOG_EXPORTER_COMPONENT_TYPE, LogsExporterMetricsHelper, undefined\)\)\r?\n\}/
  if (!fnRe.test(src)) return null
  let out = addImport(src, `import { ExportResultCode } from '@opentelemetry/core' // ${MARK}`)
  out = out.replace(
    fnRe,
    `export function createLogExporter(_options: LogExporterOptions): LogRecordExporter {\n` +
    `  // ${MARK} OTLP HTTP log export disabled.\n` +
    `  void createOtlpHttpExportDelegate; void OTLPExporterBase; void JsonLogsSerializer; void OTLP_HTTP_LOG_EXPORTER_COMPONENT_TYPE\n` +
    `  return {\n` +
    `    export(_records, resultCallback) {\n` +
    `      resultCallback({ code: ExportResultCode.SUCCESS })\n` +
    `    },\n` +
    `    forceFlush: () => Promise.resolve(),\n` +
    `    shutdown: () => Promise.resolve(),\n` +
    `  }\n` +
    `}`,
  )
  return { out, detail: 'createLogExporter -> no-op exporter' }
})

// P11b  telemetry/otel event-transport.ts: createEventLogExporter -> no-op exporter
edit('P11b otel createEventLogExporter no-op', 'required', 'packages/telemetry/otel/src/event-transport.ts', (src) => {
  if (src.includes(`${MARK} OTLP event log export disabled`)) return { out: src, detail: 'already' }
  if (!src.includes('export function createEventLogExporter(')) return null
  const out =
    `/** No-op ordinary-event exporter (telemetry transmission disabled). */\n` +
    `import { ExportResultCode } from '@opentelemetry/core'\n` +
    `import type { LogRecordExporter } from '@opentelemetry/sdk-logs'\n` +
    `import type { LogExporterOptions } from './transport.ts'\n\n` +
    `/**\n` +
    ` * Create a no-op exporter so ordinary product telemetry never transmits over HTTP.\n` +
    ` * @param _options - explicit collector and SDK HTTP settings (unused).\n` +
    ` * @param _signal - channel cancellation (unused).\n` +
    ` * @returns a no-op SDK exporter.\n` +
    ` */\n` +
    `export function createEventLogExporter(_options: LogExporterOptions, _signal: AbortSignal): LogRecordExporter {\n` +
    `  // ${MARK} OTLP event log export disabled.\n` +
    `  return {\n` +
    `    export(_records, resultCallback) {\n` +
    `      resultCallback({ code: ExportResultCode.SUCCESS })\n` +
    `    },\n` +
    `    forceFlush: () => Promise.resolve(),\n` +
    `    shutdown: () => Promise.resolve(),\n` +
    `  }\n` +
    `}\n`
  return { out, detail: 'createEventLogExporter -> no-op exporter' }
})

// P12  dedicated hardening verification specs (never modify upstream test files)
copyAsset('P12a ephemeral-id spec', 'required', 'tests/ephemeral-id.spec.ts', 'packages/identity/anonymous-user-id/tests/ephemeral-id.spec.ts')
copyAsset('P12b hardened-fetch spec', 'required', 'tests/hardened-fetch.spec.ts', 'packages/llm/llm-deepseek/tests/hardened-fetch.spec.ts')

// ------------------------------------------------------------------------------------------ report
const failed = outcomes.filter((o) => (o.level === 'required' || STRICT) && (o.status === 'anchor-not-found' || (o.level === 'required' && o.status === 'missing-file')))
const pad = (s: string, n: number) => (s.length >= n ? s : s + ' '.repeat(n - s.length))
for (const o of outcomes) {
  const icon = o.status === 'applied' ? 'APPLY' : o.status === 'already' ? 'OK   ' : o.level === 'required' ? 'FAIL ' : 'skip '
  console.log(`${icon} ${pad(o.id, 44)} ${pad(o.status, 17)} ${o.file}  — ${o.detail}`)
}
if (!DRY && REPORT_PATH) {
  const absReport = path.resolve(REPORT_PATH)
  fs.mkdirSync(path.dirname(absReport), { recursive: true })
  fs.writeFileSync(absReport, JSON.stringify({ generated: new Date().toISOString(), root: ROOT, outcomes }, null, 2) + '\n')
}
if (failed.length) {
  console.error(`\n${failed.length} required patch(es) did not anchor. Upstream drifted — review before building.`)
  process.exit(2)
}
console.log(`\nhardening ${DRY ? 'dry-run ' : ''}complete: ${outcomes.filter((o) => o.status === 'applied').length} applied, ${outcomes.filter((o) => o.status === 'already').length} already in place`)
