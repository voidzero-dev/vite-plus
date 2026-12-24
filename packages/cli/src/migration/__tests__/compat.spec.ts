import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { checkManualChunksCompat } from '../compat/manual-chunks.ts';
import { applyMigrationExitCode, createMigrationReport } from '../report.ts';

describe('migration warning exit status', () => {
  let originalExitCode: typeof process.exitCode;

  beforeEach(() => {
    originalExitCode = process.exitCode;
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
  });

  it('fails on object-form manualChunks only in strict mode and keeps the warning', () => {
    const report = createMigrationReport();
    checkManualChunksCompat({ manualChunks: { vendor: ['react'] } }, report);
    const warnings = [...report.warnings];

    applyMigrationExitCode(report);
    expect(process.exitCode).toBeUndefined();
    applyMigrationExitCode(report, true);
    expect(process.exitCode).toBe(1);
    expect(report.warnings).toEqual(warnings);
  });

  it('allows clean migrations, informational notes and manual follow-up in strict mode', () => {
    const report = createMigrationReport();
    checkManualChunksCompat({ manualChunks: () => undefined }, report);
    report.preservedUpstreamVitestImportFileCount = 1;
    report.manualSteps.push('Review the generated configuration.');
    applyMigrationExitCode(report, true);
    expect(process.exitCode).toBeUndefined();
  });

  it('counts pending build approvals as report warnings', () => {
    const report = createMigrationReport();
    report.pendingBuilds.push('esbuild');
    process.exitCode = 0;
    applyMigrationExitCode(report, true);
    expect(process.exitCode).toBe(1);
  });

  it('preserves an existing failure even when strict mode finds warnings', () => {
    const report = createMigrationReport();
    report.warnings.push('Dependency installation failed.');
    process.exitCode = 7;
    applyMigrationExitCode(report, true);
    expect(process.exitCode).toBe(7);
  });
});

describe('checkManualChunksCompat', () => {
  it('should warn when manualChunks is an object', () => {
    const report = createMigrationReport();
    checkManualChunksCompat({ manualChunks: { react: ['react', 'react-dom'] } }, report);
    expect(report.warnings).toHaveLength(1);
    expect(report.warnings[0]).toContain('Object-form');
    expect(report.warnings[0]).toContain('codeSplitting');
  });

  it('should not warn when manualChunks is a function', () => {
    const report = createMigrationReport();
    checkManualChunksCompat({ manualChunks: () => undefined }, report);
    expect(report.warnings).toHaveLength(0);
  });

  it('should not warn when manualChunks is not set', () => {
    const report = createMigrationReport();
    checkManualChunksCompat({}, report);
    expect(report.warnings).toHaveLength(0);
  });

  it('should not warn when output is undefined', () => {
    const report = createMigrationReport();
    checkManualChunksCompat(undefined, report);
    expect(report.warnings).toHaveLength(0);
  });

  it('should handle array of outputs', () => {
    const report = createMigrationReport();
    checkManualChunksCompat(
      [{ manualChunks: () => undefined }, { manualChunks: { vendor: ['lodash'] } }],
      report,
    );
    expect(report.warnings).toHaveLength(1);
  });

  it('should only add one warning for multiple object-form outputs', () => {
    const report = createMigrationReport();
    checkManualChunksCompat(
      [{ manualChunks: { react: ['react'] } }, { manualChunks: { lodash: ['lodash'] } }],
      report,
    );
    expect(report.warnings).toHaveLength(1);
  });
});
