import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    setupFiles: ['./src/__tests__/setup.ts'],
    // Real git commits in cache tests exceed the 5s default when the full
    // workspace suite is running in parallel on a busy machine.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
