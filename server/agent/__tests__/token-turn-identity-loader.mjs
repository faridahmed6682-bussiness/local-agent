// Test-only module loader hook for test-token-turn-identity.ts.
//
// Redirects ONLY the import of ./useGoogleAuth performed by
// src/lib/gemini.ts to the controllable stub
// (token-turn-identity-token-stub.ts), so the client half of the test
// can exercise chatWithAI signed-in AND signed-out in one process.
// Every other resolution (including the test file's own direct import
// of the real useGoogleAuth) passes through untouched.
//
// Registered via `register('./token-turn-identity-loader.mjs',
// import.meta.url)` before the dynamic import of gemini.ts. Not a
// test file itself (no `test-` prefix) so the suite runner never
// executes it standalone.

export async function resolve(specifier, context, nextResolve) {
  const result = await nextResolve(specifier, context);
  if (
    typeof context.parentURL === 'string' &&
    context.parentURL.endsWith('/src/lib/gemini.ts') &&
    result.url.endsWith('/src/lib/useGoogleAuth.ts')
  ) {
    return {
      url: new URL('./token-turn-identity-token-stub.ts', import.meta.url).href,
      shortCircuit: true,
    };
  }
  return result;
}
