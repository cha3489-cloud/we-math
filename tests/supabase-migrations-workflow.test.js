import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

const packageJson = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const packageLock = JSON.parse(fs.readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
const workflow = fs.readFileSync(new URL('../.github/workflows/supabase-migrations.yml', import.meta.url), 'utf8');

describe('Supabase migration workflow CLI', () => {
  it('checks out and verifies the reviewed release SHA before tests or database access', () => {
    expect(workflow).toMatch(/release_sha:[\s\S]*required: true/);
    expect(workflow).toContain('ref: ${{ inputs.release_sha }}');
    const verify = workflow.indexOf('- name: Verify reviewed release SHA');
    const tests = workflow.indexOf('- name: Run test suite before touching the database');
    const link = workflow.indexOf('- name: Link project through the IPv4 pooler');
    expect(verify).toBeGreaterThan(-1);
    expect(tests).toBeGreaterThan(verify);
    expect(link).toBeGreaterThan(tests);
    expect(workflow).toContain('test "$actual" = "$EXPECTED_RELEASE_SHA"');
  });

  it('keeps production database secrets out of checkout, install, and test steps', () => {
    const beforeSteps = workflow.slice(0, workflow.indexOf('    steps:'));
    expect(beforeSteps).not.toContain('secrets.SUPABASE_ACCESS_TOKEN');
    expect(beforeSteps).not.toContain('secrets.SUPABASE_DB_PASSWORD');

    for (const name of ['Check required secrets', 'Link project through the IPv4 pooler', 'Show pending migrations (dry run)', 'Apply migrations']) {
      const start = workflow.indexOf(`- name: ${name}`);
      const next = workflow.indexOf('\n      - name:', start + 1);
      const step = workflow.slice(start, next === -1 ? workflow.length : next);
      expect(step).toContain('SUPABASE_ACCESS_TOKEN: ${{ secrets.SUPABASE_ACCESS_TOKEN }}');
      expect(step).toContain('SUPABASE_DB_PASSWORD: ${{ secrets.SUPABASE_DB_PASSWORD }}');
    }
  });

  it('uses an exact local Supabase CLI v2 pin for both migration commands', () => {
    expect(packageJson.devDependencies?.supabase).toBe('2.122.1');
    expect(packageLock.packages?.['node_modules/supabase']?.version).toBe('2.122.1');
    expect(workflow.match(/npx supabase db push/g) || []).toHaveLength(2);
    expect(workflow).not.toMatch(/npx supabase@(?:latest|3(?:[.\s]|$))/);
  });

  it('links through the IPv4 pooler before using the linked project', () => {
    expect(workflow.match(/npx supabase link/g) || []).toHaveLength(1);
    expect(workflow).toMatch(/npx supabase link[\s\S]*--project-ref "\$SUPABASE_PROJECT_REF"[\s\S]*--password "\$SUPABASE_DB_PASSWORD"/);
    expect(workflow.match(/npx supabase db push \\\n\s+--linked/g) || []).toHaveLength(2);
    expect(workflow.match(/npx supabase db push[\s\S]{0,180}--include-all/g) || []).toHaveLength(2);
    expect(workflow).not.toMatch(/npx supabase db push[\s\S]{0,160}--project-ref/);
    expect(workflow).not.toContain('--skip-pooler');

    const secretCheckIndex = workflow.indexOf('- name: Check required secrets');
    const linkIndex = workflow.indexOf('- name: Link project through the IPv4 pooler');
    const dryRunIndex = workflow.indexOf('- name: Show pending migrations (dry run)');
    const applyIndex = workflow.indexOf('- name: Apply migrations');
    expect(secretCheckIndex).toBeGreaterThan(-1);
    expect(linkIndex).toBeGreaterThan(secretCheckIndex);
    expect(dryRunIndex).toBeGreaterThan(linkIndex);
    expect(applyIndex).toBeGreaterThan(dryRunIndex);
    expect(workflow).not.toContain('if [ "${{ inputs.confirm }}" != "APPLY" ]');
    expect(workflow).toContain('APPLY_CONFIRM: ${{ inputs.confirm }}');
    expect(workflow).toContain('if [ "$APPLY_CONFIRM" != "APPLY" ]');
    expect(workflow).not.toContain('if [ "${{ inputs.mode }}" = "dry-run" ]');
    expect(workflow).toContain('RUN_MODE: ${{ inputs.mode }}');
    expect(workflow).toContain('if [ "$RUN_MODE" = "dry-run" ]');
    expect(workflow).toContain("if: ${{ inputs.mode == 'apply' }}");
  });
});
