import assert from 'node:assert';
import {
  accumulateStreamToolCallDelta,
  createToolCallDeltaAccumulatorState,
} from '../apiOrchestrator.js';

const KNOWN = new Set(['read_skill', 'omo_coordinate', 'write_to_file', 'read_file']);

let passed = 0;
function test(name: string, fn: () => void): void {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

test('1. Parallel calls reusing index:0 with distinct ids do NOT concatenate names', () => {
  const state = createToolCallDeltaAccumulatorState();
  accumulateStreamToolCallDelta(
    state,
    [
      { index: 0, id: 'call_1', function: { name: 'read_skill', arguments: '{"name":"frontend"}' } },
      { index: 0, id: 'call_2', function: { name: 'read_skill', arguments: '{"name":"security"}' } },
      { index: 0, id: 'call_3', function: { name: 'read_skill', arguments: '{"name":"testing"}' } },
      { index: 0, id: 'call_4', function: { name: 'omo_coordinate', arguments: '{"task":"Shop"}' } },
    ],
    0,
    KNOWN,
  );

  const calls = Array.from(state.callsBySlot.values());
  assert.strictEqual(calls.length, 4);
  assert.deepStrictEqual(
    calls.map((c) => c.function.name),
    ['read_skill', 'read_skill', 'read_skill', 'omo_coordinate'],
  );
  assert.strictEqual(calls[0].function.arguments, '{"name":"frontend"}');
  assert.strictEqual(calls[3].function.arguments, '{"task":"Shop"}');
});

test('2. Parallel calls missing index entirely stay isolated by id', () => {
  const state = createToolCallDeltaAccumulatorState();
  accumulateStreamToolCallDelta(
    state,
    [
      { id: 'g1', function: { name: 'read_skill', arguments: '{"name":"a"}' } },
      { id: 'g2', function: { name: 'omo_coordinate', arguments: '{"task":' } },
    ],
    1,
    KNOWN,
  );
  accumulateStreamToolCallDelta(
    state,
    [
      { id: 'g2', function: { arguments: '"b"}' } },
    ],
    1,
    KNOWN,
  );

  const calls = Array.from(state.callsBySlot.values());
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[0].function.name, 'read_skill');
  assert.strictEqual(calls[1].function.name, 'omo_coordinate');
  assert.strictEqual(calls[1].function.arguments, '{"task":"b"}');
});

test('3. Standard OpenAI chunked index + id initial chunk followed by id-less arg deltas', () => {
  const state = createToolCallDeltaAccumulatorState();
  accumulateStreamToolCallDelta(
    state,
    [
      { index: 0, id: 'oa_0', function: { name: 'read_file', arguments: '{"file' } },
      { index: 1, id: 'oa_1', function: { name: 'write_to_file', arguments: '{"Target' } },
    ],
    0,
    KNOWN,
  );
  accumulateStreamToolCallDelta(
    state,
    [
      { index: 0, function: { arguments: 'Path":"a.ts"}' } },
      { index: 1, function: { arguments: 'File":"b.ts"}' } },
    ],
    0,
    KNOWN,
  );

  const calls = Array.from(state.callsBySlot.values());
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[0].id, 'oa_0');
  assert.strictEqual(calls[0].function.arguments, '{"filePath":"a.ts"}');
  assert.strictEqual(calls[1].id, 'oa_1');
  assert.strictEqual(calls[1].function.arguments, '{"TargetFile":"b.ts"}');
});

test('4. ID-less partial name chunks still join cleanly into one tool call', () => {
  const state = createToolCallDeltaAccumulatorState();
  accumulateStreamToolCallDelta(
    state,
    [{ index: 0, function: { name: 'write_', arguments: '' } }],
    0,
    KNOWN,
  );
  accumulateStreamToolCallDelta(
    state,
    [{ index: 0, function: { name: 'to_file', arguments: '{"x":1}' } }],
    0,
    KNOWN,
  );

  const calls = Array.from(state.callsBySlot.values());
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].function.name, 'write_to_file');
  assert.strictEqual(calls[0].function.arguments, '{"x":1}');
});

test('5. ID-less complete known calls arriving at index:0 split instead of merging', () => {
  const state = createToolCallDeltaAccumulatorState();
  accumulateStreamToolCallDelta(
    state,
    [{ index: 0, function: { name: 'read_skill', arguments: '{"name":"ui"}' } }],
    0,
    KNOWN,
  );
  accumulateStreamToolCallDelta(
    state,
    [{ index: 0, function: { name: 'omo_coordinate', arguments: '{"task":"app"}' } }],
    0,
    KNOWN,
  );

  const calls = Array.from(state.callsBySlot.values());
  assert.strictEqual(calls.length, 2);
  assert.deepStrictEqual(calls.map((c) => c.function.name), ['read_skill', 'omo_coordinate']);
});

console.log(`test-tool-call-delta-merge: ALL ${String(passed)} tests passed.`);
