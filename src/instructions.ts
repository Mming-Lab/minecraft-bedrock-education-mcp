/**
 * What is true of every tool, said once.
 *
 * Clients that support it put this in front of the model beside the tool list. Not all do, so
 * nothing here is the only warning against damaging a world: those stay on the tools. What
 * belongs here is what would otherwise be repeated on forty of them, and the order they go in,
 * which no single description can say.
 *
 * It is paid for in every conversation, so it has a length limit in `tools.test.mjs`.
 */
export const INSTRUCTIONS = `Build, read and film in a running Minecraft Education or Bedrock world.

Coordinates: x grows east, y up, z south. Facing numbers and "left" depend on the viewer, so work in compass directions. An ordinary overworld runs from y -64 to 319, the nether from 0 to 127. Commands land in the dimension the player is in, and reads look there unless told otherwise.

Order that works:
1. world.players for where to build. Read it once and build against fixed coordinates.
2. world.read_region where something may already stand.
3. Work the shape out with dryRun, look at it with plan.preview, correct it, then place that same plan with plan.place. Use build.batch for anything made of several shapes.
4. plan.verify to see whether it is there, before saying it is built. build.undo takes the latest build back.

Reading results:
- "Sent" is not "built". Follow advice when it is not null. A few negative status codes are ordinary; all of them negative usually means the chunks are not loaded.
- "?" or "not_loaded" means nobody looked. It is never air.
- Block ids carry no states. Give them separately, as { weirdo_direction: 2 }, and read them with world.get_block.

Building and plans need only the connection. Reading, plan.verify and camera.shoot also need the add-on. If nothing answers, ask world.bridge_status first: the player has to type /connect in the game, and this server cannot do it for them.

Other people may be working in the same world. Before replacing or undoing something they may have made, ask.`;
