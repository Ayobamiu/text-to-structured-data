/**
 * Final outcome of a demo upload, recorded by the worker: flip the session to
 * 'failed' or 'completed' and alert the operator once.
 *
 * Session status used to be set only when the visitor's browser polled
 * GET /demo/sessions/:id. If they had left — or the worker spent 19 minutes
 * retrying — the session never moved and nobody was told (2026-11-23,
 * session 558dc746). An expired session can't be polled at all, so a
 * successful re-run stayed 'failed'. The worker now calls these the moment a
 * file finishes either way. Both transitions are atomic, so the poll path and
 * the worker never double-send.
 *
 * The status poll calls these same functions (source 'poll'). It used to
 * claim the transition itself and send its own alert without writing a
 * demo_events row, so whenever the browser won the race the funnel log
 * lost the outcome (2026-12-16, session 767ef372).
 */
import { markDemoSessionFailed, markDemoSessionCompleted, recordDemoEvent } from '../database/demoSessions.js';
import { notifyDemoEvent, formatDemoSessionEmail } from './demoNotify.js';
import { assessDemoResult } from './demoResultQuality.ts';

export interface DemoFailureDetail {
  reason: string;
  attempts?: number;
  retryable?: boolean;
  statusCode?: number;
  /** Which path saw the outcome first. Default 'worker'. */
  source?: 'worker' | 'poll';
}

/** No-op for non-demo files. Never throws: alerting must not break the worker. */
export async function handleDemoFileFailure(fileId: string, detail: DemoFailureDetail): Promise<boolean> {
  try {
    const session = await markDemoSessionFailed({ fileId });
    if (!session) return false;

    await recordDemoEvent({
      sessionId: session.id,
      ipAddress: session.ip_address,
      event: 'session_failed',
      detail: {
        source: detail.source ?? 'worker',
        attempts: detail.attempts ?? null,
        retryable: detail.retryable ?? null,
        status_code: detail.statusCode ?? null,
        reason: String(detail.reason || '').slice(0, 500),
      },
    });

    const result = await notifyDemoEvent(
      `Extraction failed · ${session.filename || 'file'}${session.lead_email ? ` · ${session.lead_email}` : ''}`,
      formatDemoSessionEmail(session, {
        status: 'failed',
        note:
          `${detail.reason}\n` +
          `Attempts: ${detail.attempts ?? '—'}${detail.retryable === false ? ' (not retryable — stopped early)' : ''}\n` +
          `The visitor was shown the "we'll run it by hand" offer.`,
      })
    );
    if (!result?.sent) {
      console.error(
        `❌ Demo failure alert for session ${session.id} was NOT emailed: ${result?.error || 'unknown'}`
      );
    }
    return true;
  } catch (err) {
    console.error(`❌ handleDemoFileFailure(${fileId}) failed: ${(err as Error).message}`);
    return false;
  }
}

/** Records in a stored result: v2 envelope `{ slug: [record, ...] }`, or a v1 flat object. */
function resultRecords(result: unknown): Array<{ slug: string | null; data: unknown }> {
  if (!result || typeof result !== 'object') return [];
  const entries = Object.entries(result as Record<string, unknown>);
  const isEnvelope = entries.length > 0 && entries.every(([, v]) => Array.isArray(v));
  if (!isEnvelope) return [{ slug: null, data: result }];
  return entries.flatMap(([slug, list]) => (list as unknown[]).map((data) => ({ slug, data })));
}

export interface DemoCompletionDetail {
  result: unknown;
  /** Why it finished without extraction, e.g. 'no_extractable_pages'. */
  skippedReason?: string;
  /** Which path saw the outcome first. Default 'worker'. */
  source?: 'worker' | 'poll';
}

/** No-op for non-demo files. Never throws: alerting must not break the worker. */
export async function handleDemoFileCompleted(fileId: string, detail: DemoCompletionDetail): Promise<boolean> {
  try {
    const session = await markDemoSessionCompleted({ fileId });
    if (!session) return false;

    const records = resultRecords(detail.result);
    const { quality, filledFields } = assessDemoResult(records);
    const types = [...new Set(records.map((r) => r.slug).filter(Boolean))].join(', ');

    await recordDemoEvent({
      sessionId: session.id,
      ipAddress: session.ip_address,
      event: 'session_completed',
      detail: {
        source: detail.source ?? 'worker',
        quality,
        filled_fields: filledFields,
        records: records.length,
        ...(detail.skippedReason ? { skipped_reason: detail.skippedReason } : {}),
      },
    });

    const result = await notifyDemoEvent(
      `Extraction complete${quality !== 'ok' ? ` (${quality})` : ''}${session.lead_email ? ` · ${session.lead_email}` : ''}`,
      formatDemoSessionEmail(session, {
        status: 'completed',
        documentType: session.document_type || types || undefined,
        note:
          `${records.length} record(s), ${filledFields} filled field(s), quality: ${quality}` +
          (detail.skippedReason ? ` — ${detail.skippedReason}` : '') +
          `\n${session.lead_email ? `Lead: ${session.lead_email}` : 'No email yet'}`,
      })
    );
    if (!result?.sent) {
      console.error(
        `❌ Demo completion alert for session ${session.id} was NOT emailed: ${result?.error || 'unknown'}`
      );
    }
    return true;
  } catch (err) {
    console.error(`❌ handleDemoFileCompleted(${fileId}) failed: ${(err as Error).message}`);
    return false;
  }
}
