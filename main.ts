// Countertide entrypoint: hand control straight to the strategy module.
// Kept intentionally thin so every trading decision lives in one place.
// No logic here by design — audit strategy.ts for the full behaviour.
import { main as runCountertide } from './strategy.ts';

await runCountertide();
