import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyScan } from './secrets.mjs';

test('unexpected repository findings expose only path, line and rule metadata', () => {
  const report = classifyScan([{
    File: '/workspace/infra/new-fixture.ts',
    StartLine: 19,
    RuleID: 'generic-api-key',
    Secret: 'DO-NOT-EMIT',
    Match: 'api_key = DO-NOT-EMIT',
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
  assert.equal(JSON.stringify(report).includes('DO-NOT-EMIT'), false);
});

test('unexpected history findings include their commit but never secret material', () => {
  const report = classifyScan([{
    File: 'apps/api/example.ts',
    StartLine: 7,
    RuleID: 'generic-api-key',
    Commit: 'a'.repeat(40),
    Secret: 'DO-NOT-EMIT',
    Match: 'token = DO-NOT-EMIT',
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
  assert.equal(JSON.stringify(report).includes('DO-NOT-EMIT'), false);
});
