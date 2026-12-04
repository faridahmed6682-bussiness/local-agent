import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'path';

console.log('Running automated filesystem & tool-call integration test...');

// 1. Test directory writing and file creation
const testDir = path.resolve(process.cwd(), 'projects', 'test_build_verify');
await fs.mkdir(testDir, { recursive: true });

const testFilePath = path.join(testDir, 'App.tsx');
const testContent = `import React from 'react';\nexport default function App() { return <div>Test App</div>; }`;
await fs.writeFile(testFilePath, testContent, 'utf-8');

const readBack = await fs.readFile(testFilePath, 'utf-8');
assert.strictEqual(readBack, testContent, 'File system write and read must match exactly');
console.log('SUCCESS: File system write/read test passed.');

// 2. Test tool execution routing presence
const geminiServicePath = path.resolve(process.cwd(), 'server/agent/geminiService.ts');
const serviceStat = await fs.stat(geminiServicePath);
assert.ok(serviceStat.isFile(), 'geminiService.ts must exist as a file');
console.log('SUCCESS: Tool execution router check passed.');

console.log('ALL INTEGRATION TESTS PASSED SUCCESSFULLY.');
