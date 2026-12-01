import { afterAll, beforeAll } from 'vitest';

/**
 * Hard offline guard.
 *
 * Every test runs with `fetch` replaced by a thrower. If a future change starts
 * calling a real API from a test, the test fails loudly instead of silently
 * depending on the network. Tests that need HTTP must inject a fake fetch.
 */

const realFetch = globalThis.fetch;

beforeAll(() => {
  globalThis.fetch = (() => {
    throw new Error(
      'Network access is disabled in tests. Inject a fake fetch implementation instead of calling the real one.',
    );
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
});
