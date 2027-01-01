import type { CommandOutcome, CommandRunner } from '../bridge/index.js';

/** How many commands may be in flight. Below the 100 that was measured to be safe. */
export const MAX_IN_FLIGHT = 64;

/**
 * Runs commands with a cap on how many are in flight at once.
 *
 * Deliberately not `Promise.all` over the whole list: the count matters even where the order
 * does not. Within one call of this, order does not - see `placeGroups` for the one
 * ordering that does, which is enforced by calling this twice rather than by sequencing here.
 */
export async function runAll(
  runner: CommandRunner,
  commands: readonly string[]
): Promise<(CommandOutcome | Error)[]> {
  const results: (CommandOutcome | Error)[] = new Array(commands.length);
  let next = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next++;
      if (index >= commands.length) return;
      const commandLine = commands[index]!;
      try {
        results[index] = await runner.run(commandLine);
      } catch (error) {
        // Kept rather than thrown: one command failing to send says nothing about the other
        // sixty, and a half-built shape the caller knows about beats an exception that leaves
        // them guessing how far it got.
        results[index] = error instanceof Error ? error : new Error(String(error));
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(MAX_IN_FLIGHT, commands.length) }, () => worker())
  );
  return results;
}
