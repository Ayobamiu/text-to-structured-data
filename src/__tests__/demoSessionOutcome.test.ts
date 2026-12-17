import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => ({
  completed: vi.fn(),
  failed: vi.fn(),
  event: vi.fn(),
  notify: vi.fn(async (_subject: string, _body: string) => ({ sent: true })),
}));
vi.mock('../database/demoSessions.js', () => ({
  markDemoSessionCompleted: db.completed,
  markDemoSessionFailed: db.failed,
  recordDemoEvent: db.event,
}));
vi.mock('../services/demoNotify.js', () => ({
  notifyDemoEvent: db.notify,
  formatDemoSessionEmail: (_s: unknown, extra: { note?: string }) => extra.note || '',
}));

const { handleDemoFileCompleted, handleDemoFileFailure } = await import('../services/demoSessionOutcome.ts');

const SESSION = { id: 's1', filename: 'log.pdf', ip_address: '1.2.3.4', lead_email: null, document_type: null };

beforeEach(() => {
  vi.clearAllMocks();
});

describe('worker-side demo completion', () => {
  it('marks the session completed and alerts once, with result quality', async () => {
    db.completed.mockResolvedValueOnce(SESSION);
    const envelope = { wireline_log: [{ well_identification: { well_name: 'INEL # 1', state: 'IDAHO', county: 'BUTTE' }, curves: [{ curve_name: 'Gamma Ray' }, { curve_name: 'Caliper 1' }, { curve_name: 'Tension' }] }] };
    expect(await handleDemoFileCompleted('f1', { result: envelope })).toBe(true);
    expect(db.completed).toHaveBeenCalledWith({ fileId: 'f1' });
    expect(db.event).toHaveBeenCalledWith(expect.objectContaining({
      event: 'session_completed',
      detail: expect.objectContaining({ source: 'worker', quality: 'ok', records: 1 }),
    }));
    const [subject, body] = db.notify.mock.calls[0];
    expect(subject).toBe('Extraction complete');
    expect(body).toContain('quality: ok');
  });

  it('records which path won the claim, so a poll-side win still logs the outcome', async () => {
    db.completed.mockResolvedValueOnce(SESSION);
    await handleDemoFileCompleted('f1', { result: {}, source: 'poll' });
    expect(db.event).toHaveBeenCalledWith(expect.objectContaining({
      event: 'session_completed',
      detail: expect.objectContaining({ source: 'poll' }),
    }));
  });

  it('says so in the subject when the result is empty', async () => {
    db.completed.mockResolvedValueOnce(SESSION);
    await handleDemoFileCompleted('f1', { result: null, skippedReason: 'no_extractable_pages' });
    expect(db.notify.mock.calls[0][0]).toBe('Extraction complete (empty)');
  });

  it('sends nothing when the poll path already claimed the alert', async () => {
    db.completed.mockResolvedValueOnce(null);
    expect(await handleDemoFileCompleted('f1', { result: {} })).toBe(false);
    expect(db.event).not.toHaveBeenCalled();
    expect(db.notify).not.toHaveBeenCalled();
  });

  it('is a no-op for files that are not demo uploads, and never throws', async () => {
    db.completed.mockRejectedValueOnce(new Error('db down'));
    await expect(handleDemoFileCompleted('f1', { result: {} })).resolves.toBe(false);
  });
});

describe('worker-side demo failure', () => {
  it('alerts once with the attempt count', async () => {
    db.failed.mockResolvedValueOnce(SESSION);
    await handleDemoFileFailure('f1', { reason: '401 invalid x-api-key', attempts: 1, retryable: false, statusCode: 401 });
    expect(db.notify.mock.calls[0][0]).toBe('Extraction failed · log.pdf');
    expect(db.notify.mock.calls[0][1]).toContain('not retryable');
  });

  it('logs a poll-side failure with its source', async () => {
    db.failed.mockResolvedValueOnce(SESSION);
    await handleDemoFileFailure('f1', { reason: 'boom', source: 'poll' });
    expect(db.event).toHaveBeenCalledWith(expect.objectContaining({
      event: 'session_failed',
      detail: expect.objectContaining({ source: 'poll', reason: 'boom' }),
    }));
  });

  it('sends nothing when the session was already failed', async () => {
    db.failed.mockResolvedValueOnce(null);
    await handleDemoFileFailure('f1', { reason: 'x' });
    expect(db.notify).not.toHaveBeenCalled();
  });
});
