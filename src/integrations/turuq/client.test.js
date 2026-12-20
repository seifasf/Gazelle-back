import test from 'node:test';
import assert from 'node:assert/strict';
import { isTuruqConfiguredSync, cleanTuruqSecret, turuqCredentials } from './client.js';
import { config } from '../../config/index.js';

test('Turuq stays off until TURUQ_API_KEY is set (env/cache)', () => {
  const ready = Boolean(config.TURUQ_API_KEY);
  assert.equal(isTuruqConfiguredSync(), ready);
  assert.equal(Boolean(turuqCredentials().apiKey), ready);
});

test('cleans Render-pasted Turuq secrets with quotes, spaces, or Bearer prefix', () => {
  assert.equal(cleanTuruqSecret('  "abc"  '), 'abc');
  assert.equal(cleanTuruqSecret("'xyz'"), 'xyz');
  assert.equal(cleanTuruqSecret('Bearer tok_123'), 'tok_123');
});
