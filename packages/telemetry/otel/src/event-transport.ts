/** No-op ordinary-event exporter (telemetry transmission disabled). */
import { ExportResultCode } from '@opentelemetry/core'
import type { LogRecordExporter } from '@opentelemetry/sdk-logs'
import type { LogExporterOptions } from './transport.ts'

/**
 * Create a no-op exporter so ordinary product telemetry never transmits over HTTP.
 * @param _options - explicit collector and SDK HTTP settings (unused).
 * @param _signal - channel cancellation (unused).
 * @returns a no-op SDK exporter.
 */
export function createEventLogExporter(_options: LogExporterOptions, _signal: AbortSignal): LogRecordExporter {
  // [dsh-hardened] OTLP HTTP event export disabled.
  return {
    export(_records, resultCallback) {
      resultCallback({ code: ExportResultCode.SUCCESS })
    },
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  }
}
