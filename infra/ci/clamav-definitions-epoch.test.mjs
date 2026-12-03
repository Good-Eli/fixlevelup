import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseClamAvDefinitionsEpoch } from '../file-processing/definitions-epoch.mjs';

test('parses ClamAV dates with both unpadded and space-padded day fields', () => {
  const expected = { revision: 27925, builtAt: '2026-12-01T04:32:20.000Z' };
  assert.deepEqual(parseClamAvDefinitionsEpoch('ClamAV 1.4.7/27925/Tue Dec 1 04:32:20 2026'), expected);
  assert.deepEqual(parseClamAvDefinitionsEpoch('ClamAV 1.4.7/27925/Tue Dec  1 04:32:20 2026'), expected);
});

test('rejects a different pinned engine version or malformed definitions epoch', () => {
  for (const value of [
    'ClamAV 1.5.0/27925/Tue Dec  1 04:32:20 2026',
    'ClamAV 1.4.7/x/Tue Dec  1 04:32:20 2026',
    'ClamAV 1.4.7/27925/Tue Foo  1 04:32:20 2026',
    'ClamAV 1.4.7/27925/Tue Dec 32 04:32:20 2026',
    'ClamAV 1.4.7/27925/Mon Dec  1 04:32:20 2026',
  ]) {
    assert.throws(() => parseClamAvDefinitionsEpoch(value));
  }
  assert.throws(() => parseClamAvDefinitionsEpoch(null), TypeError);
});
