/** Taking the latest build back. How it is remembered is in `undo/history.ts`. */

import { z } from 'zod';
import type { CommandRunner } from '../bridge/index.js';
import { BlockCoordinate, defineTool, type AnyToolDefinition } from './types.js';

export const buildUndoTool = (runner: CommandRunner) =>
  defineTool({
    name: 'build.undo',
    title: 'Undo the latest build',
    description: [
      'Put back what stood there before the latest build, with its states and the contents of chests. Call it again to go back further, newest first, up to 20 builds.',
      'It covers the build.* tools and plan.place.',
      'It restores the whole area the build touched, so anything placed or changed there since is lost too — say so to the person before undoing when others may have worked there.',
      'Mobs, dropped items and water that has flowed away are not put back. Nothing is kept once the world is closed.',
      'Do NOT use it to clear something that an earlier session or a person built; fill it with air instead. It cannot undo world.run_command.',
    ].join(' '),
    inputSchema: {},
    outputSchema: {
      tool: z.string().describe('Which tool made the build that was undone.'),
      blockCount: z.number().int().describe('How many blocks that build had.'),
      bounds: z
        .object({ min: z.object(BlockCoordinate.shape), max: z.object(BlockCoordinate.shape) })
        .describe('The box around what that build covered.'),
      dimension: z.string(),
      complete: z.boolean().describe('False when part of it is still as it was built. advice says what to do.'),
      piecesRestored: z.number().int().describe('Chunks put back.'),
      piecesFailed: z.number().int().describe('Chunks the game refused to put back. They can be tried again.'),
      remaining: z.number().int().describe('How many builds can still be undone.'),
      advice: z.string().nullable(),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    handler: async () => {
      if (runner.undo === undefined) throw new Error('this connection keeps no history, so there is nothing to undo');
      return runner.undo.undo();
    },
  });

export function undoTools(runner: CommandRunner): AnyToolDefinition[] {
  return [buildUndoTool(runner)] as unknown as AnyToolDefinition[];
}
