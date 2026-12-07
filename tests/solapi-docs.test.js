import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const doc = readFileSync(resolve(root, 'docs/solapi-alimtalk.md'), 'utf8');

describe('SOLAPI activation runbook', () => {
  it('lists every server-side secret/config NAME the live gates and webhook read', () => {
    for (const name of [
      'PARENT_MESSAGE_PROVIDER', 'SOLAPI_LIVE_ENABLED', 'SOLAPI_API_KEY', 'SOLAPI_API_SECRET', 'SOLAPI_PF_ID',
      'SOLAPI_DAILY_REPORT_V1_TEMPLATE_ID', 'SOLAPI_SENDER_NUMBER', 'SOLAPI_RECIPIENT_ALLOWLIST', 'SOLAPI_REPORT_BASE_URL', 'SOLAPI_WEBHOOK_SECRET',
    ]) expect([name, doc.includes(name)]).toEqual([name, true]);
  });

  it('documents the activation sequence, manual reconciliation, unclaimed rows and the official webhook header', () => {
    for (const phrase of ['## Activation sequence', '## Rollback', 'manual_reconcile', 'unclaimed', 'X-Solapi-Signature: t=', '20261211000000_solapi_alimtalk_adapter.sql']) {
      expect([phrase, doc.includes(phrase)]).toEqual([phrase, true]);
    }
  });

  it('contains no secret values, real identifiers or phone numbers', () => {
    expect(doc).not.toMatch(/KA01(PF|TP)[A-Za-z0-9]/);
    expect(doc).not.toMatch(/\b01[016789]-?\d{3,4}-?\d{4}\b/);
    expect(doc).not.toMatch(/\b[0-9a-f]{32,}\b/i);
    expect(doc).not.toMatch(/NCS[A-Z0-9]{8,}/);
  });
});
