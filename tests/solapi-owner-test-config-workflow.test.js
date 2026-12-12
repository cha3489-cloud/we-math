import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..');
const path = resolve(root, '.github/workflows/supabase-solapi-config.yml');
const workflow = readFileSync(path, 'utf8');
const steps = workflow.split(/\n      - /).slice(1).map((s) => `- ${s}`);

describe('SOLAPI owner-test configuration workflow', () => {
  it('pins and verifies an exact main commit before any production credential is exposed', () => {
    expect(workflow).toMatch(/workflow_dispatch:[\s\S]*release_sha:[\s\S]*required: true/);
    expect(workflow).toContain('ref: ${{ inputs.release_sha }}');
    expect(workflow).toMatch(/test "\$actual" = "\$EXPECTED_RELEASE_SHA"/);
    const beforeSecretStep = workflow.slice(0, workflow.indexOf('name: Configure disabled owner-test gates'));
    expect(beforeSecretStep).not.toContain('secrets.SUPABASE_ACCESS_TOKEN');
    expect(beforeSecretStep).not.toContain('secrets.SOLAPI_');
  });

  it('uses repository secrets for sender, recipient and provider identifiers without run interpolation', () => {
    for (const name of [
      'SOLAPI_PF_ID', 'SOLAPI_DAILY_REPORT_V1_TEMPLATE_ID', 'SOLAPI_SENDER_NUMBER',
      'SOLAPI_RECIPIENT_ALLOWLIST', 'SOLAPI_WEBHOOK_SECRET',
    ]) expect(workflow).toContain(name + ': ${{ secrets.' + name + ' }}');
    for (const step of steps) {
      const run = step.split(/\n\s+run: /)[1] ?? '';
      expect(run).not.toContain('${{');
    }
  });

  it('writes a private env file, keeps live sending disabled, and verifies secret names only', () => {
    expect(workflow).toContain('PARENT_MESSAGE_PROVIDER=kakao_alimtalk');
    expect(workflow).toContain('SOLAPI_LIVE_ENABLED=false');
    expect(workflow).toContain('SOLAPI_REPORT_BASE_URL=https://sequencemath.co.kr/report/');
    expect(workflow).toMatch(/secret_file="\$\(mktemp\)"/);
    expect(workflow).toMatch(/chmod 600 "\$secret_file"/);
    expect(workflow).toMatch(/trap '[^']*rm -f "\$secret_file"[^']*' EXIT/);
    expect(workflow).toMatch(/secrets set[^\n]*--env-file "\$secret_file"[^\n]*>\/dev\/null 2>&1/);
    expect(workflow).toMatch(/for name in[^\n]*SOLAPI_LIVE_ENABLED[^\n]*SOLAPI_WEBHOOK_SECRET/);
    expect(workflow).toMatch(/grep -qx "\$name"/);
    expect(workflow).not.toMatch(/echo[^\n]*\$SOLAPI_|cat[^\n]*secret_file|tee[^\n]*secret_file/);
  });
});
