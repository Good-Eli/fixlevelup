import { defineConfig } from 'vitest/config';

export default defineConfig({
  oxc: {
    decorator: { legacy: true, emitDecoratorMetadata: true },
    assumptions: { setPublicClassFields: true },
    typescript: { removeClassFieldsWithoutInitializer: true },
  },
  test: {
    name: 'foundation',
    environment: 'node',
    // `apps/web/tests/**/*.test.tsx` carries the SSR-rendered CRM component suites
    // (P07-STORE §4.5: the cloud witness tab renders through `react-dom/server` in the
    // ordinary `node` environment, so no jsdom/testing-library dependency is added).
    include: ['packages/storage-tooling/tests/**/*.test.ts', 'packages/tooling/tests/**/*.test.ts', 'apps/api/tests/**/*.test.ts', 'apps/web/tests/**/*.test.ts', 'apps/web/tests/**/*.test.tsx', 'apps/miniapp/tests/**/*.test.ts', 'apps/miniapp/tests/**/*.test.tsx'],
    setupFiles: ['./apps/api/tests/admission-transport-fixture.ts'],
    globals: false,
    passWithNoTests: false,
    maxWorkers: 2,
    testTimeout: 10_000,
  },
});
