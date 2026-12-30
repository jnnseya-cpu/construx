import { writeFileSync } from 'node:fs';
import { renderInventory } from '../domain/firesafety/inventory.ts';

/**
 * Regenerate `docs/fire-safety/integration-inventory.md` from the action
 * registry. Run after classifying a new event type; the inventory test fails
 * until the document matches the code.
 */
const target = new URL('../../../docs/fire-safety/integration-inventory.md', import.meta.url);
writeFileSync(target, renderInventory());
process.stdout.write(`Wrote ${target.pathname}\n`);
