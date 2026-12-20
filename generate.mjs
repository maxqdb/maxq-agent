import { writeFileSync } from 'node:fs';
import { reference } from './shared/discovery.mjs';

writeFileSync(new URL('./skills/maxq/references/operations.md', import.meta.url), reference());
