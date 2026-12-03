import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyScan, LINK_UUID_ROTATION_HISTORY_EXCEPTION } from './secrets.mjs';

test('unexpected repository findings expose only path, line and rule metadata', () => {
  const report = classifyScan([{
    File: '/workspace/infra/new-fixture.ts',
    StartLine: 19,
    RuleID: 'generic-api-key',
    Secret: 'synthetic-sentinel',
    Match: 'synthetic match data',
  }], {
    scope: 'repository',
    root: '/workspace',
    contentMatches: {},
  });
  assert.deepEqual(report.locations, [{
    file: 'infra/new-fixture.ts',
    line: 19,
    rule: 'generic-api-key',
  }]);
  assert.equal(JSON.stringify(report).includes('synthetic-sentinel'), false);
});

test('unexpected history findings include their commit but never secret material', () => {
  const report = classifyScan([{
    File: 'apps/api/example.ts',
    StartLine: 7,
    RuleID: 'generic-api-key',
    Commit: 'a'.repeat(40),
    Secret: 'synthetic-sentinel',
    Match: 'token = synthetic-sentinel',
  }], {
    scope: 'history',
    contentMatches: {},
  });
  assert.deepEqual(report.locations, [{
    file: 'apps/api/example.ts',
    line: 7,
    rule: 'generic-api-key',
    commit: 'a'.repeat(40),
  }]);
  assert.equal(JSON.stringify(report).includes('synthetic-sentinel'), false);
});

test('historical UUID fixture exception is limited to its exact commit and fingerprint', () => {
  const exception = LINK_UUID_ROTATION_HISTORY_EXCEPTION;
  const exactFinding = {
    File: exception.path,
    StartLine: exception.line,
    RuleID: exception.rule,
    Commit: exception.commit,
    Secret: 'synthetic-sentinel',
    Match: 'synthetic test fixture',
  };
  const copiedFinding = { ...exactFinding, Commit: 'a'.repeat(40) };
  const report = classifyScan([exactFinding, copiedFinding], {
    scope: 'history',
    exceptions: [exception],
    contentMatches: { [exception.fingerprint]: true },
  });
  assert.equal(report.raw, 2);
  assert.equal(report.approved, 1);
  assert.equal(report.findings, 1);
  assert.deepEqual(report.locations, [{
    file: exception.path,
    line: exception.line,
    rule: exception.rule,
    commit: 'a'.repeat(40),
  }]);
  assert.equal(JSON.stringify(report).includes('synthetic-sentinel'), false);
});

test('historical UUID fixture exception requires verified blob evidence', () => {
  const exception = LINK_UUID_ROTATION_HISTORY_EXCEPTION;
  const report = classifyScan([{
    File: exception.path,
    StartLine: exception.line,
    RuleID: exception.rule,
    Commit: exception.commit,
    Secret: 'synthetic-sentinel',
    Match: 'synthetic test fixture',
  }], {
    scope: 'history',
    exceptions: [exception],
    contentMatches: { [exception.fingerprint]: false },
  });
  assert.equal(report.approved, 0);
  assert.equal(report.findings, 1);
});
