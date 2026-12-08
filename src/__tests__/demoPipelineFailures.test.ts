/**
 * Regression tests for the 2026-11-23 demo failure (session 558dc746):
 * a dead CLAUDE_API_KEY 401'd the per-section call, every retry then skipped
 * the classifier and sent the demo job's empty placeholder schema to OpenAI
 * strict mode (400), and the retry counter never climbed.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';

import { findStrictSchemaViolations, InvalidStrictSchemaError } from '../utils/openaiStrictSchema.ts';
import { buildDocumentExtractionResponseFormat } from '../config/openaiPrompts.ts';
import { failureInfo, isRetryable, wrapFailure } from '../utils/retryableError.ts';

process.env.OPENAI_API_KEY ||= 'test-key-unused';
vi.mock('../database.js', () => ({ default: { query: vi.fn(), connect: vi.fn() } }));
// The classifier stage returns whatever the test puts here.
const stageResult = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('../pipeline/stages/VisualPageClassifierStage.js', () => ({
  VisualPageClassifierStage: class {
    enabled = true;
    shouldRun() { return true; }
    validate() {}
    handleError() {}
    async execute() { return stageResult.value; }
  },
}));

const { persistedClassifierSections, deriveSelectedPagesAndMeta } = await import('../services/visualClassifierWiring.js');
const { extractAndProcessPerSection } = await import('../services/perSectionExtractor.js');

const root = path.resolve(__dirname, '../..');

describe('OpenAI strict-mode schema check', () => {
  it('rejects the demo job placeholder schema that 400d in prod', () => {
    expect(findStrictSchemaViolations({})).toEqual([
      { path: '$', problem: 'root must be { "type": "object" }' },
    ]);
  });

  it('catches open objects and incomplete required at every level', () => {
    const v = findStrictSchemaViolations({
      type: 'object',
      additionalProperties: false,
      required: ['rows'],
      properties: {
        rows: {
          type: 'array',
          items: {
            type: 'object',
            properties: { depth: { type: 'number' }, unit: { anyOf: [{ type: 'object', properties: { x: { type: 'string' } } }, { type: 'null' }] } },
            required: ['depth'],
          },
        },
      },
    });
    expect(v.map((x) => `${x.path}: ${x.problem}`)).toEqual([
      '$.rows[]: "additionalProperties" must be false',
      '$.rows[]: "required" is missing: unit',
      '$.rows[].unit<anyOf 0>: "additionalProperties" must be false',
      '$.rows[].unit<anyOf 0>: "required" is missing: x',
    ]);
  });

  it('follows $defs and flags unsupported keywords', () => {
    const v = findStrictSchemaViolations({
      type: 'object', additionalProperties: false, required: ['a'],
      properties: { a: { $ref: '#/$defs/A' } },
      $defs: { A: { type: 'object', properties: { b: { allOf: [] } } } },
    });
    expect(v.map((x) => x.path)).toEqual(['$defs.A', '$defs.A', '$defs.A.b']);
  });

  it('every schema checked into data/schemas passes', () => {
    const dir = path.join(root, 'data/schemas');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const schema = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      expect(findStrictSchemaViolations(schema), f).toEqual([]);
    }
  });

  it('the extraction response_format refuses a non-strict schema, as non-retryable', () => {
    let err: unknown;
    try {
      buildDocumentExtractionResponseFormat({ schemaName: 'demo', schema: {} });
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(InvalidStrictSchemaError);
    expect(isRetryable(failureInfo(err))).toBe(false);
  });
});

describe('retryability', () => {
  it.each([
    [400, false], [401, false], [403, false], [404, false], [422, false],
    [408, true], [409, true], [429, true], [500, true], [529, true], [undefined, true],
  ])('HTTP %s retryable=%s', (status, expected) => {
    expect(isRetryable(failureInfo({ status }))).toBe(expected);
  });

  it('wrapFailure keeps the status for the worker', () => {
    const e = wrapFailure('Per-section extraction failed: 401 …', { status: 401 });
    expect(failureInfo(e)).toEqual({ status: 401, retryable: false });
  });
});

describe('retry reuses stored classifier sections', () => {
  // The prod row: classifier picked 1–12 and runFileExtraction persisted
  // that to selected_pages before the AI step failed.
  const file = {
    filename: 'log.pdf',
    selected_pages: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    detected_sections: {
      sections: [{ status: 'auto_approved', document_type_slug: 'wireline_log', extraction_pages: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] }],
    },
  };
  const cfg = { useVisualClassifier: true, usePerSectionExtraction: true };

  it('returns the stored sections instead of treating the pages as manual', async () => {
    const r = await deriveSelectedPagesAndMeta({ file, jobProcessingConfig: cfg, s3Service: null, usePerSection: true });
    expect(r.detectedSections).toBe(file.detected_sections);
    expect(r.classifierMeta).toMatchObject({ reused: true });
  });

  it('a manual selection that differs from the classifier still wins', () => {
    expect(persistedClassifierSections({ ...file, selected_pages: [2, 3] }, [2, 3], cfg, true)).toBeNull();
  });

  it('ignores sections still pending routing review', () => {
    const pending = { ...file, detected_sections: { sections: [{ ...file.detected_sections.sections[0], status: 'pending_review' }] } };
    expect(persistedClassifierSections(pending, file.selected_pages, cfg, true)).toBeNull();
  });

  it('does nothing when the classifier is off', () => {
    expect(persistedClassifierSections(file, file.selected_pages, { useVisualClassifier: false }, true)).toBeNull();
  });
});

describe('large section routed to Claude', () => {
  const saved = process.env.CLAUDE_API_KEY;
  beforeEach(() => { process.env.CLAUDE_API_KEY = 'test-key'; });
  afterEach(() => { process.env.CLAUDE_API_KEY = saved; });

  const pages = Array.from({ length: 12 }, (_, i) => ({ page_number: i + 1, text: `page ${i + 1} DEPTH 1000 GR 45` }));
  const detectedSections = {
    sections: [{ document_type_slug: 'wireline_log', extraction_pages: pages.map((p) => p.page_number), page_range: [1, 12] }],
  };
  const getActiveSchema = async () => ({
    schemaName: 'wireline_log_extraction',
    schema: { type: 'object', additionalProperties: false, required: ['well_name'], properties: { well_name: { type: 'string' } } },
    promptHints: {},
  });

  it('falls back to OpenAI when Claude 401s', async () => {
    const calls: string[] = [];
    const processingService = {
      processText: async (_t: string, _s: unknown, method: string) => {
        calls.push(method);
        return method === 'claude'
          ? { success: false, status: 401, retryable: false, error: '401 invalid x-api-key' }
          : { success: true, data: { well_name: 'E G AND I IDAHO INC #1' }, metadata: {} };
      },
    };
    const r = await extractAndProcessPerSection({ detectedSections, pages, processingService, processingMethod: 'openai', processingOptions: {}, getActiveSchema });
    expect(calls).toEqual(['claude', 'openai']);
    expect(r.anySuccess).toBe(true);
    expect(r.sectionResults[0]).toMatchObject({ status: 'success', claude_fallback: { from: 'claude', status: 401 } });
  });

  it('reports a section as non-retryable when both providers reject the request', async () => {
    const processingService = {
      processText: async () => ({ success: false, status: 400, retryable: false, error: '400 Invalid schema' }),
    };
    const r = await extractAndProcessPerSection({ detectedSections, pages, processingService, processingMethod: 'openai', processingOptions: {}, getActiveSchema });
    expect(r.sectionResults[0]).toMatchObject({ status: 'failed', status_code: 400, retryable: false });
  });
});

describe('classifier whose every call failed', () => {
  // Shape persisted for the 2026-12-07 replay: 12/12 pages carry the 401.
  const errored = (n: number) => Array.from({ length: n }, (_, i) => ({
    page_number: i + 1, document_type_slug: 'none', page_purpose: 'unknown', error: '401 Incorrect API key provided',
  }));
  const file = { id: 'f', job_id: 'j', filename: 'log.pdf', s3_key: 'k', selected_pages: null, detected_sections: null };
  const cfg = { useVisualClassifier: true, usePerSectionExtraction: true };

  it('is a classifier failure, not "no extractable content"', async () => {
    stageResult.value = { detectedSections: { status: 'skipped', sections: [], pages: errored(12) } };
    const r = await deriveSelectedPagesAndMeta({ file, jobProcessingConfig: cfg, s3Service: {}, usePerSection: true });
    expect(r.classifierFailed).toBe(true);
    expect(r.noExtractableContent).toBeUndefined();
    expect(r.classifierMeta).toMatchObject({ reason: 'all_pages_errored' });
  });

  it('a document that is genuinely all "none" is still no-content', async () => {
    const pages = errored(3).map(({ error: _e, ...p }) => p);
    stageResult.value = { detectedSections: { status: 'skipped', sections: [], pages } };
    const r = await deriveSelectedPagesAndMeta({ file, jobProcessingConfig: cfg, s3Service: {}, usePerSection: true });
    expect(r.noExtractableContent).toBe(true);
    expect(r.classifierFailed).toBeUndefined();
  });
});
