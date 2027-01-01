# minecraft-bedrock-education-mcp

[日本語版 README はこちら / Japanese README here](README_ja.md)

<a href="https://glama.ai/mcp/servers/Mming-Lab/minecraft-bedrock-education-mcp">
  <img width="380" height="200" src="https://glama.ai/mcp/servers/@Mming-Lab/minecraft-bedrock-mcp-server/badge" alt="Minecraft Bedrock Education MCP server" />
</a>

An MCP server that lets a model build in Minecraft Education — draw the thing before placing
it, put all of it down in one call, and read back what actually landed.

| The plan, drawn first (`plan.preview`) | The same plan, placed |
|---|---|
| <img src="assets/lighthouse-plan.png" alt="Front view of the plan: a lighthouse, a cottage and a tree on a floating island" width="400"> | <img src="assets/lighthouse-built.jpg" alt="The same lighthouse standing in the game: a red and white tower, a wooden cottage and a tree" width="400"> |

5,579 blocks, worked out and placed from a single `build.batch`.

> **v2 — rewritten.** The previous version is tagged [`legacy/v1.0.0`](../../releases/tag/legacy/v1.0.0) and still builds and runs.

## What it needs

- **Minecraft Education 1.26 or later**, on **the same machine** as this server. The game
  connects to the server, not the other way round, and the tools that read the world go
  through an add-on running inside it.
- **Node 22 or later.**
- Windows, if you want the paths below to match. The server itself has no platform requirement.

Bedrock Edition works for building. Reading needs the add-on, which needs the Script API.

## Setting it up

Three steps, in this order. The middle one is the one people skip.

### 1. Install the add-on

1. Download [`mcp-bridge.mcpack`](https://github.com/Mming-Lab/minecraft-bedrock-education-mcp/releases/latest/download/mcp-bridge.mcpack) and **double-click it**. It goes into Minecraft
   Education, and **the game shows nothing to say so.**
2. In the world's settings, under behavior packs, activate **MCP Bridge** from the available ones.

**To move to a newer version**, open the new file the same way. **Worlds stay on the version they
had.** In each one, remove the old **MCP Bridge** from the active packs and activate the one with
the new number. With both active, **both run.** `world.bridge_status` reports which version is
answering.

<details>
<summary>Copying it in by hand, for working on the add-on itself</summary>

Copy `addon/` into the game's pack folder as `mcp-bridge`:

```
%LOCALAPPDATA%\Packages\Microsoft.MinecraftEducationEdition_8wekyb3d8bbwe\LocalState\games\com.mojang\development_behavior_packs\
```

That folder is **only read when the game launches**. Close Minecraft Education completely and open
it again afterwards; reloading the world is not enough, and the game gives no sign of it.

</details>

The add-on is needed for reading the world **and for filming**. Building needs nothing but a
connection.

### 2. Build the server, then point an MCP client at it

```bash
npm install
npm run build
```

That writes `dist/index.js`, which is what the client spawns:

```json
{
  "mcpServers": {
    "minecraft": {
      "command": "node",
      "args": ["path/to/dist/index.js"]
    }
  }
}
```

| Flag | Variable | Default | |
|---|---|---|---|
| `--port N` | `MINECRAFT_MCP_PORT` | 19131 | What `/connect` dials |
| `--host H` | `MINECRAFT_MCP_HOST` | this machine only | Set to `0.0.0.0` to let a game on another machine connect |
| `--no-encryption` | `MINECRAFT_MCP_NO_ENCRYPTION` | off | **See below** |

**Encryption has to match the game, and a mismatch is silent.** If the game is set to refuse
encrypted sessions, `/connect` appears to work and then nothing ever answers — which looks
exactly like a `/connect` nobody typed. If your connection goes quiet, try the other setting
before looking anywhere else.

### 3. Connect from inside the game

```
/connect localhost:19131
```

Nothing is connected until this happens, and the server cannot do it for you.

**Several copies on the same port share one connection.** Claude Desktop on Windows may start
the same configured server twice, and Cherry Studio or Claude Code may be pointed at the same
port too. The first copy holds the port and the rest relay to it, so `/connect` is always one
port, typed once. If the copy holding the port exits, another takes over - but the game's
connection went with it, so run `/connect` again. Copies on different ports stay independent.

**On Windows this fails silently until the package is exempted.** Education Edition is a
packaged app, and packaged apps cannot reach `localhost`. Without the exemption `/connect`
reports nothing useful and the server never sees a connection — which looks exactly like the
encryption mismatch above. From an **elevated** prompt, once per machine, then restart the game:

```
CheckNetIsolation.exe LoopbackExempt -a -n=Microsoft.MinecraftEducationEdition_8wekyb3d8bbwe
```

`CheckNetIsolation LoopbackExempt -s` lists what is currently exempted.

That is all the setup there is — the tools carry their own instructions, and the model reads
them from there.

## As a Claude Code plugin

The repository is also a Claude Code plugin: the same server, plus three skills that say which
tools to use in which order — **build** (decide where, read the site, work the shape out with
`dryRun`, look at it, place it once, read it back), **film** (find the shot, shoot one take,
check `camera.status` afterwards, give the view back) and **redstone** (place parts with facings
measured in the game, then switch the input and read back whether the circuit worked). This replaces step 2 above; steps 1 and 3
still apply, and so does the loopback exemption.

```
/plugin marketplace add Mming-Lab/minecraft-bedrock-education-mcp
/plugin install minecraft-bedrock-education@mming-lab
```

The first session after installing builds the server (`npm ci` and `npm run build`, about a
minute). If the `minecraft` server shows as failed in `/mcp` during that first start, reconnect it
there once the build has finished. The plugin starts the server on port 19131 **with encryption
off**; if your game needs it on, use the manual setup in step 2 instead.

The skills run as `/minecraft-bedrock-education:build`, `:film` and `:redstone`, and are also picked
up on their own when you ask for something to be built, filmed or wired up.

## Undoing and checking

**`build.undo` takes back the latest build**, and again the one before it, up to 20. What stood
there before comes back with its facings and the contents of its chests, and no add-on is needed.
Three things to know:

- It restores the whole area the build touched, so **anything placed there since is lost too**.
- It only remembers while the world is open, and never anything done with `world.run_command`.
- The player has to be in the dimension that was built in.

**`plan.verify` compares a build with its plan** and says what is missing or different, and where.
It compares block names, not facings, and `matches` is `null` when part of it was not looked at.

Reading tools look in the dimension the player is in unless `dimension` names another.

## Filming

`camera.shoot` takes a list of shots and plays them in time, as one take. It returns as soon as
the game has accepted the sequence, **not** when filming has finished — the take then runs
inside the game for its full length, and `camera.status` says afterwards how it went.

Two things to know before the first take:

- **Put the player in spectator.** The free camera does not load chunks, so the player is
  teleported to each shot's end position to keep the view loaded. A survival player arrives in
  mid-air.
- **Do not write `camera` commands with `world.run_command`.** They return the instant the game
  receives them while the movement carries on in the background, so the next command cuts the
  previous shot short. A shot written as seven seconds lasts as long as the gap before the next
  call happens to be. That is the whole reason `camera.shoot` exists.

Nothing is written to the screen while a take runs — no chat, no progress — because one line of
text in shot three ruins the recording. Anything the game refused is kept and reported by
`camera.status`.

`camera.set` places the camera one shot at a time, for finding a composition by eye, and
`camera.reset` gives the player their view back. Neither needs the add-on.

## When it does not work

Ask `world.bridge_status` first. It answers rather than failing, because it is the tool you
reach for when the others are failing:

| It says | Then |
|---|---|
| `connected: false` | Nobody has run `/connect` — or the encryption settings disagree |
| `upToDate: false` | **The world is using an older add-on.** In its behavior packs, remove the old **MCP Bridge** and activate the one with the new number. If you copied the files in by hand, close Minecraft completely and open it again |
| everything fine | The problem is in the request, and the failing tool will have said what |

**A build that reports a few `negative` entries is usually fine.** Bedrock's status codes are not
verdicts: `0 blocks filled` is negative and means the fill ran and matched nothing. To find out
whether something is actually in the world, read it. When *every* command came back negative
(`negativeCount` equals `commandCount`, and `advice` says so), do read it: the chunks were
probably not loaded and nothing was placed.

**`overwritten` entries are not an error either.** The call succeeded; those entries are simply
not in the world because a later shape covered them.

## Taller worlds

An ordinary world runs from y=-64 to y=319. A behaviour pack can move the overworld's limits
anywhere between -512 and 512, and the tools follow: the add-on asks the game how high the world
goes, `world.bridge_status` reports it under `heights`, and a build that would leave the world is
refused with the real limits. Without the add-on the limits cannot be checked, so such a build is
sent and the result says it was not checked. No such pack is included here, because it
changes more than the height: the pack has to set `minecraft:generation` to `void` as well, or its
height is ignored without a word, and from then on land nobody has visited generates as empty space.
Blocks outside the new limits are no longer visible. Try it on a copy of the world.

## Contributing

`npm run verify` runs everything without Minecraft. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[PolyForm Noncommercial 1.0.0](LICENSE). Noncommercial use is free, and that includes use by
schools and other educational institutions, and personal study and hobby projects. Commercial
use is not covered; open an issue to ask about it. The [LICENSE](LICENSE) file is what counts,
not this summary.

Versions already published under the MIT License stay available under the MIT License.
