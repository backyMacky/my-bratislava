import { defineConfig } from 'vitest/config';
import { cityId } from './shared/city.ts';
// The engine's tests, and the tests of the city in use (CITY, bratislava when unset).
export default defineConfig({ define: { __CITY__: "undefined" }, test: { include: ['tests/**/*.test.ts', `cities/${cityId()}/tests/**/*.test.ts`], testTimeout: 15000 } });
