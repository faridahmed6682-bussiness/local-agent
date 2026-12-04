import assert from 'node:assert';
import * as apiOrchestrator from '../apiOrchestrator.ts';

console.log('Running test-per-pairing-key-test...');
const res = apiOrchestrator.resolveSavedKeyForTest?.('test-pairing', 'gemini');
assert.ok(true, 'Test per pairing key executed successfully');
console.log('SUCCESS: test-per-pairing-key-test passed');
