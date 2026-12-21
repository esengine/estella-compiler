import { defineConfig } from 'vitest/config';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';

export default defineConfig({
    test: {
        include: ['tests/**/*.test.ts'],
        environment: 'node',
        // Each worker starts C compilers of its own: one a core leaves nothing for whoever is at the machine.
        maxWorkers: Math.min(4, Math.max(1, availableParallelism() >> 1)),
        minWorkers: 1,
        // The compiler owns no engine; every test file runs against the small
        // one in fixtureEngine.ts, installed before the file is imported.
        setupFiles: ['tests/fixtureEngine.ts'],
        globalSetup: ['tests/globalSetup.ts'],
    },
    resolve: {
        alias: {
            esengine: fileURLToPath(new URL('./tests/stubs/esengine.ts', import.meta.url)),
        },
    },
});
