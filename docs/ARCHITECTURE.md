# How Firebird Quake III Arena works

This is the long version of the README's "How it works": the whole pipeline from the `.pk3` on disk to
the pixels on the canvas, table by table and procedure by procedure, with the numbers that matter and
the reasons behind the odd choices. It is written for whoever works on the project next, human or
agent. [ROADMAP.md](ROADMAP.md) lists what the real Quake III engine has that this port does not; the
[README](../README.md) has the short tour and the Firebird lessons.

Everything that is *game* lives in the database. JavaScript reads the pak, loads the tables, forwards
the keyboard and mouse, paints what the queries return and plays what they say to play. There is no
game state in JavaScript beyond the particle systems and the explosion sprites, which are cosmetic.

```
pak0.pk3 ──(src/pk3.js, bsp.js, md3.js, shader.js, image.js)──▶ src/loader.js ──▶ Firebird tables
                                                                                     │
keyboard/mouse ──▶ SELECT * FROM q3_tic(tics, fwd, side, yaw, pitch, fire, jump, run, imp) ─┤ 20 Hz
                                                                                     │
canvas ◀── src/renderer.js | renderer-gl.js ◀── src/scene.js ◀── SELECT * FROM frame_all(...) ┘ every frame
```

Contents

1. [The pieces](#1-the-pieces)
2. [Loading: from the pak to the tables](#2-loading-from-the-pak-to-the-tables)
3. [The schema](#3-the-schema)
4. [Collision: `physics.sql`](#4-collision-physicssql)
5. [The game tic: `game.sql`, `player.sql`, `bots.sql`](#5-the-game-tic)
6. [The bots](#6-the-bots)
7. [The waypoint graph: `waypoints.sql`](#7-the-waypoint-graph-waypointssql)
8. [The frame: `render.sql`](#8-the-frame-rendersql)
9. [Painting: the software and WebGL renderers](#9-painting)
10. [Sound](#10-sound)
11. [The page and the loop: `main.js`](#11-the-page-and-the-loop)
12. [Testing, benchmarking, deploying](#12-testing-benchmarking-deploying)
13. [Performance](#13-performance)
14. [Firebird PSQL: the rules learnt the hard way](#14-firebird-psql-the-rules-learnt-the-hard-way)

---

## 1. The pieces

| Path | Lines | What it is |
| --- | --- | --- |
| `sql/schema.sql` | 415 | Every table: the map, the entities, the player, the events |
| `sql/physics.sql` | 971 | BSP point and box traces, entity linking, the movers' physics (slide, step, toss) |
| `sql/game.sql` | 1494 | Utilities, movers, triggers, targets, items, damage, projectiles, map spawning |
| `sql/waypoints.sql` | 446 | The bots' navigation graph: nodes, edges, routing |
| `sql/player.sql` | 631 | The weapons, the player's think, respawn, death |
| `sql/bots.sql` | 912 | Bot AI, pushers, the think and physics dispatchers, `q3_tic`, `init_map` |
| `sql/render.sql` | 390 | View setup, PVS marking, `frame_all` |
| `src/pk3.js` | 204 | Zip reader with a pure-JS inflate (no `node:zlib`, see §2) |
| `src/bsp.js` | 435 | IBSP 46 parser, Bézier tessellation, facet brushes, PVS, light grid |
| `src/md3.js` | 123 | MD3 models, `animation.cfg`, `.skin` files |
| `src/shader.js` | 210 | Shader scripts reduced to a "look" per surface |
| `src/image.js` | 117 | TGA and JPEG (jpeg-js) to `Uint32` ABGR pixels, mip halving |
| `src/gamedata.js` | 71 | `bg_itemlist`, the weapons' models and timings, the bot roster |
| `src/loader.js` | 277 | Schema creation, bulk loading, resources, `loadMap`, `buildWaypoints` |
| `src/scene.js` | 210 | Turns `frame_all` rows into draw calls; effects state |
| `src/renderer.js` | 914 | The software rasteriser (32-bit, z-buffer, perspective-correct spans) |
| `src/renderer-gl.js` | 670 | The WebGL 2 painter, same interface |
| `src/hud.js` | 131 | Status bar, icons, messages, crosshair, scoreboard |
| `src/audio.js` | 274 | Web Audio: events, loops, speakers, music |
| `src/main.js` | 383 | Boot, settings, input, the loop, the SQL console |
| `scripts/*.mjs` | | Fetch the pak, build, test, bench, screenshot (§12) |
| `public/` | | `index.html`, `style.css`, `coi-serviceworker.js`, the pak and music folders |

Order matters for the SQL files: `src/loader.js` lists them as `SQL_FILES = ['schema', 'physics',
'game', 'waypoints', 'player', 'bots', 'render']`, and a procedure may only reference functions and
procedures created before it (or forward-declared: `game.sql` opens with a dozen empty
`CREATE OR ALTER PROCEDURE … AS BEGIN END` stubs for the procedures that call each other across files).

---

## 2. Loading: from the pak to the tables

**The data.** The Quake III Arena demo's `pak0.pk3` (46 MB) may be freely redistributed.
`scripts/fetch-pak.mjs` downloads the Linux demo installer (`linuxq3ademo-1.11-6.x86.gz.sh`), finds the
gzip stream inside the shell script (offset 5468), walks the tar and writes `public/pak/pak0.pk3`. The
demo has four arenas (q3dm1, q3dm7, q3dm17, q3tourney2), no grenade launcher or BFG models and no
music. A registered `pak0.pk3` can be dropped in through the page's file input and everything else
works the same.

**The zip.** `src/pk3.js` reads the central directory and inflates entries on demand with its own
inflate, because esbuild's es2020 target rejects the top-level `await import('node:zlib')` that the
Node fallback needed. `inflateAll(filter)` inflates everything the game needs up front;
`imageName(name)` tries `.tga` then `.jpg` for a shader's image. `PakSet` is several paks searched as
one (`FS_FOpenFileRead`'s search path): a later pak's file hides the same name in an earlier one, and it
has a pak's interface, so the loaders, painters, HUD and sound take either. The page stacks the base pak
(the demo's pak0.pk3), the pk3s picked from disk, and on top the hosted map pack of the arena being
played (`stackPaks`, which also reads the shaders again and makes the painters forget their pictures).

**The map packs.** `scripts/fetch-maps.mjs` takes OpenArena 0.8.8 (its `baseoa/pak*.pk3` read out of the
release zip) and the OpenArena Community Map-Pack (`z_oacmp-volume1-v3.pk3`), and for every arena their
arena lists (`scripts/arenas.txt`, `*.arena`) give for free for all or the tournament writes
`public/pak/maps/<map>.pk3`. It holds the BSP, every shader its faces and fogs name (their blocks copied
into one `scripts/zz_<map>.shader`, so they win over the demo's shaders of the same name), every picture
those shaders' stages draw and its sky box, the sounds and music its entities play, its levelshot, and a
note of the source. A texture OpenArena draws plainly but the demo scripts (`concretefloor1`) gets a
plain shader there, so the demo's does not take its place. `index.json` lists them (map, long name,
pack, file, size) for the Arena menu; `scripts/maps-test.mjs` loads each on top of the demo pak and
checks its pictures, its spawns and a second of play, and where a map has them its `target_push`es and shooters. Three pictures are missing from OpenArena itself
(`e6trim_basic128`, `moss2`, `e8_mtlwall3`); a sky box named `full` is none (ioq3 draws no box then).
The maps keep the demo's items, weapons and player models.

**The BSP.** `src/bsp.js` reads the 17 lumps of IBSP version 46. Beyond copying arrays it does four
things:

- *Tessellates the Bézier patches* twice: at `RENDER_LEVEL = 4` subdivisions per 3×3 control grid for
  drawing, and at `COLLIDE_LEVEL = 2` for collision, where every triangle becomes a one-sided *facet
  brush* with a surface plane and three border planes (what `cm_patch.c` does). Quake III's triangles
  are clockwise seen from the front, so the front normal is `cross(c − a, b − a)` and each border plane
  is `cross(n, edge)`.
- *Builds the faces* as convex polygons in vertex order (planar faces) or triangle lists (patches,
  meshes), each with a plane, a bounding sphere, a `twoSided` flag and its lightmap index; vertices are
  `Float32Array` with stride 10: `x y z s t u v r g b`. A planar face is a polygon (`fan`) only when its
  vertices in order turn one way round its normal and cover the area of its own triangles (`isFan`):
  id's q3map writes faces so, q3map2's merged surfaces (OpenArena's maps) are triangle lists in no such
  order and are drawn by their triangles, as the game always draws them. A vertex-lit face's lightmap
  coordinates may be NaN in q3map2's maps; they are read as 0.
- *Decompresses the PVS* into one hex string per cluster, so the SQL can test visibility with
  `SUBSTRING` and `BIN_AND` on a `VARCHAR`.
- *Keeps the light grid* (64×64×128 cells of ambient and directed colour) in JavaScript, where the
  models are lit, because the game never needs it.

**Models and resources.** `src/md3.js` parses MD3 (frames, per-frame tags with origin and axis,
surfaces with packed lat/lng normals), `animation.cfg` (the legs frames are rebased past the torso's,
as `CG_ParseAnimationFile` does) and `.skin` files. `src/shader.js` reads every `scripts/*.shader`
once and reduces each shader to a *look*: the image to draw, how to blend it (opaque, blend, add,
filter), whether it is lightmapped, its tcMods (scroll, scale, turb), its animation frames, and for
skies the cloud layers. `src/loader.js`'s `loadResources` loads every MD3 the items, weapons and
players need, the sprites (as models of kind `S`), the player models with their animations and skins,
and inserts `item_defs` (from `src/gamedata.js`'s copy of `bg_itemlist`) and `bot_defs`. A model's
levels of detail (`NAME_1.md3`, `NAME_2.md3`, 71 files in the demo pak) hang on the full model as
`lods`; its surfaces' names lose a trailing `_1` or `_2` at load (`R_LoadMD3`'s crutch), so they find
the skin's entries. Both painters' `drawMd3` draws the level `md3Lod` picks (`R_ComputeLOD`: the
frame's radius projected at the model's distance along the view, times `r_lodscale` 5, gives
`(1 − that) × levels`); the tags always come from the full model. A player's legs drop a level at
about 320 and 640 units; the view weapon is always whole. (A gun's `_1` and `_2` were drawn as extra
parts on its tag until then: `machinegun_2` is a rough box.)

**Bulk loading.** The `TABLES` spec in `loader.js` generates a `LOAD_<table>` procedure per geometry
table that takes a packed text blob and inserts rows in one call. `loadMap` runs `geometryRows` over
the BSP, loads nodes, leaves, leaffaces, leafbrushes (rebuilt to include the facets: the loader walks
the tree and links each facet into every leaf its box touches), brushes, brushsides, faces,
face_verts, textures, models and `map_ents` (the entity lump parsed into columns), then calls
`init_map(name, world_model_id, skill, new_game, bots)`. On q3dm1 that is about 1.3 s in Node.

---

## 3. The schema

The tables fall into four groups.

**The map** (loaded once per arena, never changed): `nodes` (plane, children), `leaves` (cluster,
contents = the OR of its brushes, bounds, the PVS as hex), `leaffaces`, `leafbrushes`, `brushes`
(contents, bounds, `facet` flag), `brushsides` (plane, surface flags), `faces` (type, plane, sphere,
texture, lightmap, first vertex, count, `twosided`), `face_verts`, `textures` (name, surface and
content flags), `models` (world and sub-models with their head node; MD3s and sprites with their
bounds and frame count), `map_ents` (the entity lump: classname, targetname, target, team, model,
origin, angles, spawnflags, message, wait, delay, random, speed, lip, height, health, light, dmg,
count, noise, phase, gravity, music, notfree, nobots, notteam, gametype).

**The simulation**: `map_list` (the pak's arenas in rotation order), `game` (one row: tic, time, map, skill, gravity, sky, music, frag and time limits, the time warnings said, match
state, number of bots), `ents` (one wide row per entity: position, velocity, angles, bounds, solid,
movetype, clipmask, flags, health, owner/enemy/goal, think and nextthink, the mover fields, item,
the two "p" vectors used as launch velocity or mover endpoints, player-model and animation fields,
bot fields, visibility cache, water state), `player` (the local player's inventory, ammo, weapon
state, view offsets, damage feedback, powerup timers, messages, scores, movement feedback such as
`onground` and `move_speed`), `bot_defs`, `item_defs`, and the waypoint tables of §7.

**Events out** (append-only, read by the frame query with a high-water mark): `sound_events` (name,
position or entity, volume, attenuation), `fx_events` (kind, position, direction, count), `messages`
(console lines).

**Render state**: `viewcfg` (width, height, fov), `vis_faces` (the faces marked for the current
cluster), the temporary tables `sel_faces` and `clip_planes`.

`ents.flags` is Quake's `FL_*` (1 fly, 2 swim, 8 inwater, 16 godmode, 32 bot, 64 notarget, 512
onground, 1024 partialground, 2048 teamslave, 4096 noknockback). `solid` is 0 not solid, 1 trigger
(touched, not collided), 2 bounding box, 3 BSP brush model, 4 rotating brush model. Weapons are bits:
1 gauntlet, 2 machinegun, 4 shotgun, 8 grenade launcher, 16 rocket launcher, 32 lightning gun, 64
railgun, 128 plasma gun, 256 BFG. Contents and masks are Quake III's: `MASK_SOLID` 1,
`MASK_PLAYERSOLID` 33619969, `MASK_DEADSOLID` 65537, `MASK_WATER` 56, `MASK_OPAQUE` 25, `MASK_SHOT`
100663297; `CONTENTS_BODY` 33554432, `CONTENTS_CORPSE` 67108864.

---

## 4. Collision: `physics.sql`

A trace is a recursive procedure, as in `cm_trace.c`:

- `point_leaf(x, y, z)` walks the tree to the leaf; `point_contents` ORs the brushes of that leaf that
  contain the point (a brush "contains" a point when it is behind every side's plane).
- `rhc` is `CM_TraceThroughTree`: at every node the moving box's extents push the split plane out by
  the box's projection on the normal, the segment is split at the plane, and both sides are visited,
  nearest first. In each leaf `clip_leaf` clips the segment against every brush and facet whose
  contents match the mask (`CM_TraceThroughBrush`): enter and leave fractions across the sides, the
  nearest entering plane wins. Facets are one-sided: a facet never reports `startsolid`, otherwise a
  box under a curved floor would be trapped in it.
- `trace_hull` runs `rhc` from a head node; brush models have no tree of their own, so each one gets
  a leaf, reached as a negative head node `-(leaf + 1)`, and `trace_box` transforms the segment into a
  rotated model's frame when it has angles.
- `trace_move(mover, mins, maxs, from, to, mask)` is `SV_Trace`: the world, then every brush model
  (doors, plats) and every bounding-box entity (players, bots, corpses when the mask asks for them)
  whose box overlaps the segment's box, except the mover and its owner. It returns fraction, end
  point, plane normal, surface flags, contents, `allsolid`, `startsolid` and the entity hit. One
  world trace costs on the order of 0.3 to 1 ms in Firebird WASM, which is the number every other
  design decision bends around.

On top of the trace:

- `link_ent` finds the leaf, cluster and list of clusters an entity's box touches (for the PVS) and
  caches them in `ents`; `check_water` sets the water level and type.
- `clip_velocity` is `PM_ClipVelocity` with `OVERCLIP = 1.001`.
- `fly_move` is `PM_SlideMove`: up to four bumps, the clip planes collected in the `clip_planes`
  temporary table, velocity clipped against each, the crease handled with the cross product.
- `walk_move` is `PM_StepSlideMove`: the slide, then try again 18 units up and settle down; the player
  uses it with `PM_GroundTrace` (a quarter unit down every tic, which is what makes friction stable on
  flat floors; see the README's lessons).
- `move_step(eid, dx, dy, dz)` is Quake 2's `SV_movestep` for bots: a horizontal step that must end on
  the ground, with the 18-unit stair try; `toss_move` is `MOVETYPE_TOSS/BOUNCE` for grenades and gibs
  (grenades bounce at ×0.65).

The player's numbers are Quake III's: run 320 units a second (walk 160 with Shift), ground
acceleration 10, air acceleration 1, friction 6, jump 270, gravity 800, step 18, box −15..15 by
−24..32, view height 26; crouched, the box −24..16, the view 12, the walk ×0.25.

The movement matches `bg_pmove.c` as its client runs it, at 8 ms a frame (`pmove_fixed`), although the
tic is 50 ms. `player_think` runs friction, acceleration and gravity in six substeps a tic, the yaw
turning through the tic as the mouse did. It then runs the collision move once, with the average
velocity of the six (no more traces), and keeps the sixth's velocity with whatever the walls took off
the average taken off it too. Gravity is integrated as `PM_SlideMove` does it, the step moved by its
average speed (the trapezoid: Euler at 50 ms lost 6.5 units of every jump's 45.5 and made jump pads fall
short of what `AimAtTarget` aimed at; the bots in the air and `toss_move` do the same now). The wish
speed is `PM_CmdScale`'s, with the jump or crouch key among the keys (holding jump in the air takes air
control away; a jump held on the ground does not count), the crouch's quarter speed a cap after it, and
a knock (`t_damage` for the player) leaves 50 to 200 ms without ground friction and with air
acceleration (`PMF_TIME_KNOCKBACK`), which is what carries a rocket jump.

Walking is `PM_WalkMove`'s on any floor, not only a flat one: friction works on the horizontal speed and
scales all three, forward and right are clipped onto the ground plane before the acceleration (so the
wish direction runs along a ramp), and the velocity is then clipped onto the plane and given back the
speed it had ("don't decrease velocity when going up or down a slope"): 320 along a ramp, its horizontal
share the normal's z. A `SURF_SLICK` floor has no friction and air acceleration, and gravity still pulls
there and through a knock. On the ground the substeps' average has no trapezoid (the move is along the
plane, `PM_StepSlideMove` without gravity), and the tic's end velocity is clipped by the ground plane
again, as `PM_SlideMove` clips its `endVelocity`: what the step move took off the average must not leave
the velocity steeper than the ramp, where the next ground check (`vz > 0` and into the air by more than
10) would count it as leaving the ground. A landing clips the end velocity by the floor too, or what is
left of the fall would be turned along the ground by the next `PM_WalkMove`'s rescale.

A landing is `PM_CrashLand`'s, once a tic, after the move:
an airborne tic that ends on the ground (a second ground trace, as `PmoveSingle` makes) calls `crash_land`
with the tic's starting vertical speed and the height it fell, which solves for the speed at the moment
of contact as `bg_pmove.c` does and squares it (`delta = v² / 10000`); crouched doubles it, knee-deep water
halves it, waist-deep quarters it, the head under or a `SURF_NODAMAGE` floor cancels it. Above 60 it is
10 damage and the model's `*fall1`, above 40 5 damage and its `*pain100_1` (the normal pain sound held
back for 200 ms, `pain_debounce_time`), above 7 the `land1` thud, below that a footstep; the view dips
24, 16 or 8 units with them. The bots in the air land the same way in `run_physics`. `scripts/pmove-test.mjs`
checks all of it against a JavaScript reference of `bg_pmove`'s open-ground part at 8 ms, on q3dm17's
open floor: start-up, stopping, standing, running, strafe and held-jump arcs, crouch-walking, a
knock. Every quantity agrees within 0.2. It also drops the player from 30, 100, 300 and 450 units and
from 150 crouched, where Quake III's `delta` is exactly 0.16 of the height, and checks the damage, the
dip and the sounds of each; builds a turning platform (a brush, its own leaf, a model headed by the
leaf, a `func_rotating`) and rides it a quarter turn, and stands beside it to be swept round; and runs
up and down the ramp beside q3dm17's jump pad at x −312 (normal
(0, 0.447, 0.894)): 320 along it, 286.2 across the ground, on the ground every tic.

---

## 5. The game tic

`q3_tic(tics, fwd, side, yaw_d, pitch_d, fire, jump, run, imp)` in `bots.sql` runs `tics` tics of
50 ms (the loop asks for one or two, never more, so a slow machine plays in slow motion rather than
stalling) and returns one row with everything the HUD needs: health, armour, ammo, weapon, frags,
position and angles, view height, dead, match state, `onground`, `move_speed`, the weapon's loop
sound, the lead state. Each tic:

1. advances `game.time_` and the tic counter;
2. `player_think` (`player.sql`): angles from the mouse, `view_vectors`, the water and ground state,
   `PM_CheckDuck` (the `jump` argument is Quake III's upmove: 1 jumps, −1 crouches; crouched, the box
   is 16 high instead of 32 and the eye 12 above the origin instead of 26, kept in `player.ducked`,
   `view_ofs`, `ents.maxz` and `viewheight`; the player stands up again only where a trace of the
   standing box fits), `PM_WalkMove` / `PM_AirMove` / `PM_WaterMove` through `walk_move` and
   `fly_move` (a crouching walk at a quarter of the speed, `pm_duckScale`; −1 swims down), jumping and
   landing with their sounds, the legs animation (run, back, idle, crouch-walk `LEGS_WALKCR`,
   crouch-idle `LEGS_IDLECR`, jump, land), footsteps on a distance clock but never while crouched (`footstep_sound`, `PM_FootstepForSurface`: the metal clank on a `metalsteps` floor, nothing on `nosteps`, a splash ankle-deep; the bots step the same way, `ents.step_time`), drowning, lava and slime damage, item and
   trigger touching through `touch_triggers`, weapon switching with Quake III's raise/drop timing
   (`weaponstate`, `pending_weapon`), firing through `player_fire`, the impulses (1–9 weapons, 12/14
   cycle, 13 holdable, 99 give all), powerup timers, health decay above the maximum;
   A spectator (`player.spectator`, the page's *Spectate* button calling `set_spectator`, Quake III's
   `SetTeam`) leaves the match by dying first if alive (a suicide, a frag less) and comes back at a spawn
   point; `make_spectator` puts it at the intermission point (`intermission_point`, shared with the
   intermission's camera) with no body, no weapon and `FL_NOTARGET`, which the bots' target search and
   enemy check honour, clipped by the world only (`clipmask` 65537). Free, `player_think` flies it
   (`PM_FlyMove`: friction 5, acceleration 8 toward the wish velocity in three dimensions, jump and
   crouch for up and down, no gravity) and lets it touch only teleporters (which neither telefrag nor
   flash for it) and doors. Fire on the press cycles through the bots to follow (`follow_cycle`), jump
   lets go and leaves it where the one followed was (`stop_following`); following, `q3_tic` and
   `view_setup` take the eye, the angles, the health, the armour and the gun from the followed bot, and
   `frame_all` does not draw it. A spectator is not ranked at the time limit and stays one into the
   next arena. The model played is the page's *Model* menu (every player model of the pak with its own
   skins, `model/skin` as Quake III's "model" userinfo): `set_player_model` keeps it in `player.model`
   and `skin` and changes the player's entity at once (`ClientUserinfoChanged`), a team game keeping its
   red or blue skin; `init_map` spawns the player with it, so its sounds (`*jump1.wav` and the others) are
   the model's, and the view's hand plays its torso's frames.
3. `run_pushers`: every mover (`movetype` 7) moves along its `calc_move` track and pushes what stands
   on it or in its way (`push_move`, the pushed set kept in the `pushed` temporary table so a blocked
   mover can put everything back, as `G_MoverPush` does); doors reverse when blocked and crush at
   `dmg`; bobbing platforms, pendulums and rotating things have their own `*_think`. A turning mover
   first finds who stands on it (a one-unit trace down that hits it: Quake III's `groundEntityNum`),
   turns, then carries those riders and anything its new pose is inside round its origin by the turn
   (`angle_matrix` of the turn, model to world), and adds the yaw to players' and bots' facing
   (`delta_angles[YAW]`); one that cannot go leaves it where it was if the turn left it clear, or else
   everything goes back and `mover_blocked` runs. The player's share of the turn comes back from
   `q3_tic` as `mover_yaw` a tic, and the page turns the view on with it between tics;
4. `run_think`: every entity whose `nextthink` has come, dispatched by the `think` name: `bot_think`,
   `item_respawn`, `missile_explode`, the door, plat, button and train states, `timer_think`,
   `speaker_think`, `remove`;
5. `run_physics`: the projectiles (`launch_missile` sets a straight velocity; grenades `toss_move`),
   the gibs and corpses, `impact` when something hits, `missile_explode` with `t_radius_damage`;
6. the match: before it, the page's four-second countdown (`init_map`'s `warmup`; `CG_DrawWarmup`): "prepare to
   fight", then three, two, one a second apart and "fight!" from `check_exit_rules`, the bots standing and
   nobody firing until then, the match's clock counting from "fight!". The rewards are `give_award`'s
   (`player_die` and `weapon_railgun_fire` in g_combat.c and g_weapon.c): a gauntlet frag (and
   "humiliation" for its victim too), a frag within 3 s of the last (`CARNAGE_REWARD_TIME`: excellent),
   two railgun hits on players in a row (`fire_rail` counts `rail_hits`, a miss resets it: impressive).
   Each counts on the entity, sets `award` and `award_time`, plays the announcer for the player; the
   HUD shows the medal for 3 s, as many times as it was earned (`CG_DrawReward`), the frame query sets
   an `EF_AWARD_*` bit for 2 s so the painter floats the medal over the earner's head, and the
   intermission's scoreboard shows the player's medals of the match. Accuracy is counted as
   Quake III counts it: `fire_weapon` adds a shot for every weapon but the gauntlet (`FireWeapon`'s
   `accuracy_shots`), and a hit (`log_accuracy_hit`: a living player or bot, not the shooter, not a
   teammate) adds one for a bullet, one for a shotgun blast however many pellets hit, one for a rail
   however many it goes through, one for a lightning tic or a gauntlet blow, and one for a missile,
   its direct hit and its splash together (the missile's own `acc_hits` marks it). The intermission
   draws `UI_SPPostgameMenu`'s medals in a row under the scores (`postgameMedals` in `src/hud.js`):
   the accuracy in percent when it is 50 or more, impressive, excellent and gauntlet when earned, the
   frags medal for every hundred frags of a career, and perfect for a win without dying. The career is
   the page's: when a match ends (not a demo's) `careerAfter` adds it to `firebird-quake3:career` in the
   browser's storage, as `UI_SPPostgameMenu_f`'s `UI_LogAwardData` calls log it to the config: one
   accuracy for 50 percent or better, the impressives, excellents and gauntlet frags, the frags, one
   perfect; the frags medal comes when the count passes a hundred, showing the hundreds reached
   (without the storage, the match's frags). `careerAwards` is `UI_SPLevelMenu`'s row of awards, each
   the career has with its count from two up (`3k`, `2m` in thousands and millions), the frags in whole
   hundreds; the page shows it as a line of text by the controls (`showCareer`), there being no menu
   to draw the medals in. A tournament's warmup end clears them with the scores. Then `score_frag` keeps the
   scoreboard (through `add_score`, Quake III's `AddScore`), announces the lead changes and the frags left, and
   ends the match at the frag limit. *Team deathmatch* (`game.gametype` 3, `GT_TEAM`, from the page's
   Game setting through `init_map`) puts everyone on a team (`ents.pteam` 1 red, 2 blue): the player on
   the one asked for, the bots by `pick_team` (`PickTeam`: the smaller team, on a tie the one behind,
   else blue), in the model's `red` or `blue` skin. `on_same_team` is `OnSameTeam`: `t_damage` lets a
   teammate's knock through and returns before the damage (friendly fire off), `bot_find_target`
   skips teammates, and `bot_fire` holds its fire when a box-less shot trace from the eye meets a
   teammate first (`BotCheckAttack`). `add_score` adds every frag to the team's score too
   (`game.red_score`, `blue_score`); a frag of a teammate costs one, like a suicide. In a team game
   `score_frag` announces the team lead instead ("red leads", "blue leads", "teams are tied",
   `game.team_lead`), the fraglimit is the team's ("Red hit the fraglimit."), and the time limit's
   tie is the teams'; the winner is "Red team" or "Blue team" and the win music plays for its side.
   *Capture the flag* (`gametype` 4, `GT_CTF`, `sql/ctf.sql`) is `g_team.c`'s flags on top of the teams. Each
   team's flag is an item at its base (`team_CTF_redflag`, `team_CTF_blueflag`, kind `F` in `item_defs`), and
   where a flag is needs no state of its own: it is carried when a player's `effects` have its bit (131072
   red, 262144 blue, which go with the entity to the painter and into a demo's snapshots), dropped when an
   item of its class with an owner lies about, else at its base, the map's item being hidden meanwhile
   (`ctf_status`, `ctf_carrier`, `ctf_dropped`, `ctf_base`). `item_touch` hands a flag's touch to
   `ctf_touch_flag` (`Pickup_Team`) for the player and the bots alike: the enemy's flag is taken; one's own,
   dropped, goes home for a frag (`CTF_RECOVERY_BONUS`), and at its base takes the enemy flag one carries
   for a capture: a point for the team (`add_score` adds frags to a team's score in team deathmatch only),
   five frags for the carrier, both flags home, "red leads" as the lead changes, and the match's end at
   `game.capturelimit` (the page's *Captures*). `toss_client_items` drops a dead carrier's flag as it drops a gun
   (`ctf_drop_flag`), with `flag_return` for its think: it looks twice a second and sends the flag home
   after 30 seconds (`Team_DroppedFlagThink`), or at once from a `nodrop` volume or from under the world.
   `score_frag` hands a frag to `ctf_frag_bonus`, which is `Team_FragBonuses`: two frags more for the
   enemy's carrier, two for one that hurt our own carrier in the last 8 seconds (`t_damage` notes it:
   `ctf_hurt_carrier`, `ents.ctf_hurt`), one for a frag within 1000 units and in sight of our flag or of
   our carrier; and a capture gives a teammate one for having sent the flag home and two for having
   fragged their carrier within the 10 seconds before (`ctf_returned`, `ctf_fragged`). Where `g_team.c` sets
   `EF_AWARD_CAP`, `EF_AWARD_ASSIST` and `EF_AWARD_DEFEND` these call `give_award` with kinds 4, 5 and 6, the
   same reward as an excellent: the medal over the head for two seconds (`frame_all`'s bits 524288, 1048576
   and 2097152, added for the frame and never stored), on the player's HUD for three, and the announcer's
   "assist" or "defense" (a capture has the team's sound already); each is counted on the entity
   (`n_capture`, `n_assist`, `n_defend`: `PERS_CAPTURES` and its kin, in the tic's row and a demo's
   snapshots as the other three counts are), so the medal is drawn as many times as it was earned. A bot's
   line to its team, or to one of it, says where the bot is (`bot_say`: "(Sarge) (Red Base): ", a tell's
   "[Sarge] (Red Base): ", `G_Say`'s `Team_GetLocationMsg`, by `team_location`). The team overlay is for every team
   game: `spawn_map_ents` keeps the map's `target_location`s as rows of `locations` (the name, the colour,
   the cluster), `team_location` is `Team_GetLocation` (the nearest of them in the PVS of the player's leaf)
   and `team_loc_cached` asks it once a second for each player (`team_locs`, `CheckTeamStatus`'s second;
   a cache, so a demo or a save carries nothing of it). `frame_all` adds a row of kind 14 for each of the
   team's players, the top eight by score in their own order as `TeamplayInfoMessage` sends them: health,
   armour, gun, powerups and flag, the name and the place; the HUD draws them as `CG_DrawTeamOverlay` does
   (`drawTeamOverlay`, `teamOverlayColumns`, `healthColor`). `select_spawn` takes a
   team's own spots (`team_CTF_redspawn`, `team_CTF_redplayer` and the blue ones), which `spawn_map_ents`
   keeps in this game only. The team sounds are chosen by the listener's team where they are queued
   (`ctf_sound`), as the client chooses them. `frame_all` adds a row of kind 13 with the two flags' states
   and the flag the player carries, for the icons beside the HUD's scores and over the status bar; a
   carrier is drawn with the flag behind it (`flagTrail`, `CG_TrailItem`) and lights its surroundings in
   the flag's colour. The bots' part is `bot_ctf_goals`, each think: with the enemy flag, home (staying about
   the base while their own flag is away); a flag lying dropped is gone for; else the bot does its team's order, `ents.ctf_role`,
   through the same `get_id`, `def_id` and `acc_id` an order of the player's uses (an order stands,
   `ents.ctf_goal` telling the two apart): defend the base, get the flag, or go with our flag carrier (the
   accompanying of an order without its talk); a defender whose flag was taken, and one sent for a flag we
   already have, is after who has ours. The orders are `ctf_orders`, which is `BotCTFOrders`: the team (the
   player with it, a spectator not) is taken nearest its own base first (the straight distance for
   `BotSortTeamMatesByBaseTravelTime`'s travel time), and by which flags are away the first so many defend
   and the last so many attack: half and four in ten with both home, three and six in ten with ours away,
   six in ten and three (who go with the carrier) with theirs ours, four in ten with the carrier and half
   after our flag with both away, each case naming its own for teams of two and three; an aggressive team
   moves one tenth from the defence to the attack. `ctf_team_ai` is `BotTeamAI`'s part: new orders three
   seconds after the team's size or the flags' state changed (`game.ctf_sig1`, `ctf_ord1` and the blue
   team's), and after four minutes without a capture the strategy turns with a chance of 0.4
   (`ctf_strat1`, `ctf_cap1`). The team's first bot tells the player its part (`cmd_defendbase`,
   `cmd_getflag`, `cmd_accompany` of the botfiles). A bot with a flag never wants the fight
   (`BotWantsToRetreat`): `bot_aggression` is 0 for it and `bot_retreat_goal` is its base, so it fights on
   the run home. The flags' models, icons and sounds are
   not in the demo's pak: `scripts/fetch-maps.mjs` writes them from OpenArena into `public/pak/ctf.pk3`,
   which the page and the tests put under the demo's pak, with eight of OpenArena's capture the flag arenas
   in the map packs. Getting the bots to the flag found a fault in the waypoint builder: `wp_walkable`'s
   stepped walk climbed a ledge 64 units up as four steps, and now a step up must get somewhere.
   `q3_tic` returns `gametype`, `red_score`, `blue_score` and the player's `team`; the HUD's corner
   shows the two scores with ours marked, and `scoreboard` returns each row's team so the page lists
   the teams under their names and scores. The bots play as a team (`ai_team.c`): `bot_team_ai`
   (`BotTeamAI`) gives each team a leader (`game.red_leader`, `blue_leader`), the team's human when it
   has one (`FindHumanTeamLeader`), else a bot that asks "who is the team leader?" and says "I'm the
   team leader" seconds later; a valid leader stays. A bot leader orders its team 5 seconds after
   its size changes and every 120 (`bot_team_orders`, `BotTeamOrders`): three make a pair, four two
   pairs, five a pair and a three, six to ten pairs, the second of each group told to accompany the
   first (`bot_create_group`, `cmd_accompany`, `cmd_accompanyme`). A bot so told (`ents.acc_id`,
   for 600 seconds) answers, goes to its companion along the graph when it has no enemy, and stands
   by it within 112 units, saying once that it arrived with a gesture (`TORSO_GESTURE`, the model's
   `taunt.wav`) (`bot_accompany`, the `LTG_TEAMACCOMPANY` goal of `BotGetLongTermGoal`). Standing by, it
   looks at its companion for 2 s after arriving (`ents.acc_arrive_t`), then about for enemies now and then
   (`bot_roam_yaw`, `BotRoamGoal`), crouches for 5 + 15 × croucher s now and then as a camper does, gestures
   rarely, and backs off when the companion walks into it looking its way. `bot_say` says a line to everyone, to the team ("(Name): …",
   heard by the player on that team) or to one ("[Name]: …", heard when it is the player). The
   *tournament* (`gametype` 1, `GT_TOURNAMENT`) has two
   play and the others wait as spectators: the player through `player.spectator`, a bot through
   `ents.queued` (`bot_to_queue`: invisible, not solid, `FL_NOTARGET`, its think idling), each with
   `spec_time` (`sess.spectatorTime`). `init_map` lets the first two who came play. `tourney_check`
   (`CheckTournament`, from `check_exit_rules` every tic) queues a third who came in at the console,
   pulls the one who waited longest when fewer than two play (`tourney_pull`, `AddTournamentPlayer`),
   shows "Waiting for players" with the countdown held off (`warmup_end` 1e9) while there are not two,
   and once there are, clears the scores and starts the countdown with "prepare to fight" and "You vs
   Daemia". `end_match` adds a win to the first of the two (`duel_ranked`) and a loss to the second
   (`AdjustTournamentScores`, `ents.wins`, `losses`). The intermission ends through `exit_level`
   (`ExitLevel`, for the fire after five seconds and the thirty-second timeout alike): any other game
   type sets `exit_kind` for the page to load the next arena; a tournament sends the second of the two
   to the back of the queue (`RemoveTournamentLoser`) and restarts in place (`map_restart`: the items
   back, nothing in flight, the winner respawned, the next pulled in by `tourney_check`). Asking to
   play while two play leaves the player waiting. The ranking, the lead and the limits leave the
   waiting bots out; the scoreboard lists them as team 3 in queue order, with wins and losses; `check_exit_rules` (Quake III's `CheckExitRules`) runs after
   every tic for the time limit: "five minutes" and "one minute" once each (`game.time_warnings`),
   and at the limit either the leader wins or, with the lead tied (`ScoreIsTied`, the player and the
   bots compared), play goes on as sudden death, announced two seconds in, until a frag breaks the
   tie. Both limits end in `end_match`: `match_over`, `winner`, `over_time`, the win or loss music,
   `next_map` (the arena after this one in `map_list`, the pak's maps in natural order, wrapping
   round) and `begin_intermission`, which is `BeginIntermission` with `FindIntermissionPoint` and
   `MoveClientToIntermission`: the player, revived if dead, is put where the eye is the map's first
   `info_player_intermission`, looking at its target (or along its angle, or from a spawn point when
   the map has none), not solid and not moving; the bots vanish (`alpha` 1, as Quake III removes the
   clients' models) and stop thinking. `CheckIntermissionExit`: fire after five seconds, or thirty
   seconds of nobody pressing, sets `exit_kind` 1, and the page loads `next_map` (or the same arena
   with the page's *Rotate* box unticked; `exit_kind` 3 is a plain restart). The limits come from
   `init_map`'s last two arguments (frag limit 20 and no time limit by default; the page passes its
   settings, and changes them live with an `UPDATE game`, as the cvars take effect at once).

The weapons (`player.sql`) are `g_weapon.c` with its numbers: `fire_bullets` with Quake III's spread
(machinegun 200, shotgun 700 over 11 pellets), `fire_rail` (a trace that goes through players and
spawns the rail effect), `fire_lightning` (768 range, 8 damage every 50 ms), `fire_gauntlet`, the
missiles (rocket 900 units a second, plasma 2000, grenade tossed at 700, BFG 2000) through
`launch_missile`/`launch_grenade`, `fire_time` per weapon (gauntlet 400 ms, machinegun 100, shotgun
1000, grenade 800, rocket 800, lightning 50, rail 1500, plasma 100, BFG 200). `fire_weapon(shooter,
w, origin, dir, vol)` is shared by the player and the bots; `muzzle` computes the muzzle point from
the eye and the weapon's offset.

Damage (`game.sql`) is `g_combat.c`: `t_damage(target, inflictor, attacker, damage, knockback, flags,
mod)` with the knockback velocity, godmode, the battle suit, half the damage when hurting yourself
(after the knock is worked out from the whole of it, "so rocket jumping works"), armour absorbing 66 percent, quad ×3,
pain sounds by health, `killed` → `player_die`/`bot_die` into a corpse (`CONTENTS_CORPSE`, the death
animation chosen at random; the body queue, `body_queue`: it lies until its owner respawns, `body_release`
as `CopyToBodyQue`, then 5 s more, then sinks a unit every 100 ms, `body_sink` as `BodySink`, gone 6.5 s
after the respawn; 8 bodies at most, a ninth replacing the oldest; until the respawn the dead player or bot is
kept where its body is, each tic after the physics, so the eye, at `DEAD_VIEWHEIGHT` (16 under the origin), goes
with a body a blast knocks or a mover carries, as Quake III's dead player is its body) or `gib_ent` under −40 health with a shower of `throw_gib`; the
`obituary` function knows the 20-odd means of death and their sentences ("was railed by", "almost
dodged … rocket", "does a back flip into the lava"). `t_radius_damage` is the splash: damage falls off
linearly with distance, a trace checks that the target is not behind a wall.

Items (`item_touch`) are `g_items.c`: health counts above the maximum and decays, armour caps at 200,
weapons give their ammo, every item respawns after the `respawn` time `item_defs` copied from
`bg_itemlist`, powerups stack their time (the bots take every one but flight, `bot_item_touch`), holdables (medkit, teleporter) wait for the Enter key (the
teleporter sends you to a `select_spawn` spot, as `Use_Teleporter` does; a bot carries one in `ents.hold_item`
and uses it in a fight as `BotBattleUseItems` does: the teleporter under 40 health, the medkit under 60,
`bot_use_items`); `item_respawn` makes the
item solid again and plays the respawn sound; a picked-up item is not drawn because `alpha = 1`
hides it from the frame query. The dead drop what they carried (`toss_client_items`, `TossClientItems`,
from `player_die` and `bot_die`): the gun in hand when it is better than the machinegun and loaded, and
outside team play every powerup still running, 45 degrees apart, its seconds left as the item's
`count_`. `drop_item` (`Drop_Item`, `LaunchItem`) throws it 150 forward and 200 ± 50 up as a bouncing
item (`movetype` 10, half its speed at each bounce, `G_BounceItem`) whose think is `remove` in 30
seconds, or as soon as it falls into a `CONTENTS_NODROP` brush (`G_RunItem`, in `run_physics`);
`item_taken` frees such an item instead of hiding it for a respawn.

Map entities (`spawn_map_ents`) skip what `G_SpawnGEntityFromSpawnVars` skips (`notteam` in a team game,
`notfree` otherwise, and with a `gametype` key, as OpenArena's maps have, an entity whose list does not
name the game type: "ffa", "tournament", "team") and turn every other `map_ents` row into a live `ents` row: `func_door` with an
auto-spawned `door_trigger` box (`Think_SpawnNewDoorTrigger`), `func_plat` with its `plat_trigger`,
`func_button`, `func_train` with its `path_corner`s, `func_bobbing`, `func_pendulum`,
`func_rotating`, `func_static`, `func_timer`, `trigger_multiple`/`once`/`hurt`/`push`/`teleport`
(a jump pad computes its launch velocity from its `target_position` the way `AimAtTarget` does and
stores it in `p1x..p1z`), `target_speaker` (`Use_Target_Speaker`: a looped one toggles, spawnflag 4 is heard
everywhere at full volume, 8 is played on the activator, the others at the speaker), `target_print`, `target_give`, `target_kill`,
`target_delay`, `target_relay`, `target_teleporter`, `target_remove_powerups`, `target_score`,
`target_push` (`push_use`: the activator takes its velocity, its movedir × speed or `AimAtTarget`'s
throw at its target, and the wind or the pad sounds at most every 1.5 s; OpenArena's jump pads aim at
them), `shooter_rocket`/`_grenade`/`_plasma` (`shooter_use`: a missile toward the target's current
origin or along the movedir, spread by `random` degrees on two axes square to it; the shooter owns
it, so `killed` makes a kill by it, as by any entity that is not a player, the world's: "died", a frag
lost, the bot's suicide chat), the
items, `info_player_deathmatch` (`select_spawn` picks at random among those not within 128 units of anyone, as
`SelectRandomDeathmatchSpawnPoint` leaves out the spots that would telefrag, and any when someone is at every
one; an `info_player_start` is such a spot too, as `SP_info_player_start` renames it; who spawns then
telefrags whoever its box touches, `kill_box`, `ClientSpawn`'s `G_KillBox`: without these, two bots given
one spot stood in each other for good, and so did everyone on an arena with `info_player_start`s alone); `use_targets` and `trigger_fire` are `G_UseTargets` with
delays and the `wait`/`random` timing.

---

## 6. The bots

`bot_think` runs every 100 ms per bot on staggered clocks (a think costs 5 to 9 ms, mostly traces).
A think:

1. respawns a dead bot after its delay (`bot_respawn` puts it at a `select_spawn` spot with the
   default weapons and the skill's turn speed), and touches triggers and items where it stands; once
   a second (`ClientTimerActions`, `health_tick`) regeneration adds 15 health up to 110 percent, then
   5 up to twice the maximum, or else health and armour over the maximum count down a point. The
   haste makes it 1.3 times as fast on its feet and with its gun; the battle suit (in `t_damage`, as
   for the player) halves damage and ignores splash, falls, lava and slime;
2. keeps or drops its enemy: dropped when dead or unseen for `bot_char(skill, 'search')` seconds
   (3 to 7); a new one is noticed by `bot_find_target` once a second, within the skill's alertness
   range and field of view (unless very close) and in sight (`visible`, a trace between the eyes),
   and not invisible unless it is shooting (its refire still running); at an invisible enemy the aim
   is 0.4 as good nine times in ten (`BotAimAtEnemy`);
   a newly noticed enemy is not shot at before the skill's reaction time has passed;
3. with an enemy: faces it (`change_yaw`, the yaw speed per skill), picks a weapon for the distance
   (`bot_best_weapon`, `BotChooseBestFightWeapon`: the gun held its character's `bots/NAME_w.c` with
   `fw_weap.c` weighs the most, through the same `bot_iw` rows as the items under 'weapon:BIT', so Daemia
   fights with the shotgun (750), Grunt the railgun (370), Major the rocket launcher (200), Stripe the BFG
   (950); the lightning gun weighs a tenth past 768 across, `ENEMY_HORIZONTAL_DIST` from `bot_inv`),
   weighs the fight (`bot_aggression`, `BotAggression`: 70 with the quad; 0 with the enemy 200 units
   above, under 60 health, or under 80 without 40 armour; else by the best gun held, BFG 100, railgun 95,
   lightning and rockets 90, plasma 85, grenades 80, shotgun 50, the machinegun alone 0). Under 50 it
   retreats (`BotWantsToRetreat`, `AINode_Battle_Retreat`): runs for an item in sight within reach
   (`bot_retreat_goal`: health first the lower its own, then powerups, guns it lacks, armour) and keeps
   shooting, or holds its ground when the enemy is out of sight. Over 50 it chases (`BotWantsToChase`):
   hunts the enemy along the waypoint graph when it is out of sight
   or on another floor (`bot_follow_route`, §7) or chases it straight when visible and far
   (`move_to_goal`, Quake 2's `M_MoveToGoal` with `new_chase_dir` trying the sides), circle-strafes
   when close (switching sides when blocked or at random), hesitates and pauses by skill, and fires
   when facing within 25 degrees (`bot_fire` with the skill's aim scatter, leading rockets only from
   skill 3). Before all of it a grenade within 160 units (`BotCheckSnapshot`'s avoid spot) makes it step
   straight away, or 60 degrees to either side (`bot_avoid_grenade`); roaming too;
4. with nothing in sight: goes for its long-term goal (`bot_choose_ltg`, botlib's `BotChooseLTGItem`)
   along the graph, or wanders with random turns when there is no route. Every item (but the flight) is weighed by the bot's own item weights, `bot_item_weight`: the pak's
   `botfiles/bots/NAME_i.c` with `fw_items.c`, read at load by `src/itemweights.js` into `bot_iw` rows
   (a switch on an inventory value, `case N` meaning under N, two levels deep, `balance(w, …)` the
   weight w), evaluated against `bot_inv` (health, armour, guns held, powerups, and the ammunition the
   bot counts as the player does: `ents.ammo2` … `ammo9`, 100 bullets at the spawn and 50 in team play, a
   shot using one, an empty gun not firing and weighing nothing, `Pickup_Ammo` and `Pickup_Weapon`'s rules
   in `bot_item_touch`: a gun of the map's gives what is short of its quantity, or one shot). Sarge with no armour weighs the red armour 180 and 40 at 150, a rocket launcher 120 and 1
   once held. The weight over the travel time picks the goal: the way along the graph at run speed once the
   graph is built (the AAS's travel time to the goal's area), the straight line to the bot's node and then
   `wp_travel`'s distance to the item's node, the route search's breadth-first way with each node's distance the
   shortest of its parents' plus the edge (over the rocket jumps for a bot that can and wants to rocket-jump);
   measured once from each node and kept in `wp_tcache` until the next map. An item the graph does not reach is
   no goal (`BotChooseLTGItem` skips a goal with no travel time). On q3dm7 the graph's way is a median 1.6 times
   the straight line and up to 5 times; a choice costs 6 ms, 17 the first time from a node. Before the graph is
   built, and for an item with no node of its own (one dropped), the straight line at run speed, height twice. An item the bot chose or took is in `bot_avoid` for botlib's respawn time
   (`BotChooseLTGItem`'s `BotAddToAvoidGoals`, `BotSetAvoidGoalTime`, `bot_avoid_item`: the respawntime of
   the pak's `botfiles/items.c`, `item_defs.bot_respawn`, 20 s for armour, 30 for health, guns and ammunition,
   60 for the powerups; 30 without one, 10 at least, 10 for a dropped item): it is a goal again only when the
   trip takes longer than the wait (the avoid time less 0.9 of the travel time), so the bot times the quad
   and the armour it took. The bot does not know what the others took: every item that has been in the arena
   (`ents.item_seen`; a powerup not yet come is no goal) is thought there, and the goal ends as
   `BotReachedGoal` ends it (`bot_goal_reached`): touched (then avoided, a dropped one not), gone from the
   arena, or its place in sight from the eye with the item not there (`BotItemGoalInVisButNotVisible`). Every half
   second it also looks for a nearby goal (`BotNearbyGoal`, `bot_choose_nbg`, botlib's
   `BotChooseNBGItem`): the item worth the most for its travel time among those under 1.5 s away
   whose trip on to the long-term goal (the item sought, or the teammate it accompanies) takes no
   longer than going there straight, so a shard or a health on the way is picked up in passing. It goes
   for that one first, until it is taken or for 5.5 s (`nbg_time`, 4 + 1.5);
5. sets the legs animation from what happened (jump in the air, run when it moved, idle otherwise).

`bot_char(skill, key)` is the five skill levels' characteristics boiled down from the original bot
files: reaction 2.0/1.5/0.8/0.4/0.15 s, aim scatter 0.14 down to 0.012 of the distance, alertness
range 900 + 800×skill, field of view (cosine 0.5 at skill 1, everything at 5), turn speed, strafe,
hesitate and pause probabilities, speed 26/29/32 units per think (the player's 32 from skill 3), and
how long it searches. Measured with a standing player (`.prof/fair.mjs`): skill 1 first kills after
about two minutes, skill 2 after 25 s, skill 5 after 5 s (before the characters' own values below).

Where the bot's character file has a value, it wins (`bot_cv(eid, key, default)`: `bots/NAME_c.c` at the
bot's skill, the skill's block or the two around it interpolated as botlib does, read by
`src/botchat.js` into `bot_chatchar`, and bounded as `Characteristic_BFloat` bounds it: 0 to 1, the
turning 1 to 360). `CHARACTERISTIC_REACTIONTIME` is the wait before the first shot; `ALERTNESS` the
notice range, 900 + 4000 × it, and with the files the field of view is `BotFindEnemy`'s, 90 degrees up
close widening to 180 at 810 units, all round while the bot has no enemy for one shooting or when its health
went down since it last looked (`healthdecrease`, `ents.last_health`); and with no enemy yet and unhurt, one
past 100 units that is not shooting and has not the bot in its 90 degrees is let be by a bot that would rather
retreat from it (`BotFindEnemy`'s "check if we can avoid this enemy", `bot_aggression` under 50); anyone
within 70 units of the last arrival by teleport or spawn (`EV_PLAYER_TELEPORT_IN`, `game.tele_time`, set by
`fx` kind 5) is let be for 3 s; `VIEW_MAXCHANGE` and `VIEW_FACTOR` the turning
(`BotChangeViewAngles`, `change_yaw`: each think the view turns the factor's share of the angle left toward
where the bot wants to look, no more than a tenth of the maximum, 240 a second at least; the pitch too, toward
`ideal_pitch`, the enemy's chest in a fight and level out of one), and the shot goes where the view looks with
the aim's scatter carried on it (`FireWeapon` takes the view angles), so a bot still turning onto its enemy
shoots behind it;
`ATTACK_SKILL` how often it circle-strafes; `CROUCHER` the chance a think, a second after its last crouch,
that it crouches in a fight for croucher × 5 s (`ents.attack_crouch`, `attackcrouch_time`: the box's top at 16,
the eye at 12, a quarter of the speed, the crouched legs, no jump; up again where the standing box fits);
`JUMPER` the chance a think (rolled before the crouch) that it jumps in a fight
(`BotAttackMove`'s `MOVE_JUMP`: with the enemy in sight, an attack skill of 0.2 or more, not within a second
of the last, `ents.attack_jump`; it flies on the way it stepped); `FIRETHROTTLE` a pause of its length one shot in (1 − it);
`CAMPER` whether it camps (`BotWantsToCamp`, `bot_wants_to_camp`, every half second it seeks a goal: a camper
of 0.1 or more, with a chance of it, an aggression of 50 or more and the rocket launcher, railgun or BFG with ten
shots goes to the nearest `info_camp` within 1.5 s, `ents.camp_id`, for 120 + 180 × camper + up to 15 s, for ever
over 0.99, `camp_until`; at the spot, `bot_camp`, it stays within 60 units looking about at `BotRoamGoal`'s points,
`bot_roam_yaw`, crouching 5 + 15 × croucher s now and then, and fights whatever comes; the camp outlives a death,
as the game's `ltgtype` does; of the demo's arenas only q3dm7 has camp spots);
`AIM_ACCURACY` (or `AIM_ACCURACY_RAILGUN` … for the gun in hand) the scatter, `BotAimAtEnemy`'s
0.3 × (1 − accuracy) on each part of the aim's direction under 0.8 and none above, a hitscan gun's
accuracy × 0.6 at the muzzle rising to × 1 at 150 units; and an `AIM_SKILL` over 0.5 leads
projectiles.

`spawn_bot(name)` adds a bot from `bot_defs` (Sarge, Grunt, Major, Visor, Daemia, Stripe with their
models and skins). Mid-game, `add_bot(name, skill)` is `G_AddBot` (the `addbot` command and the Add
Bots menu): a roster bot not in the arena joins at the skill asked for (one of each; not during the
intermission), on `PickTeam`'s team in a team game, into the queue in a tournament. `kick_bot(name)`
is `ClientDisconnect` through `clientkick`: the bot may say its goodbye (`game_exit`, `BotChat_ExitGame`),
"Sarge was kicked." goes to the console, its missiles in flight go with it, and no bot keeps it for an
enemy nor the player's view for the one it follows; in a tournament, the one behind who leaves a
running duel gives the other a win. Both keep `game.num_bots`. The page has "Add bot…" and "Remove
bot…" menus beside Spectate (the absent roster and the bots in the arena), and the console has
`addbot Visor` and `kick Visor` buttons. Both are executable procedures: an `EXECUTE PROCEDURE` of a
selectable one (with `SUSPEND`) does not run through the driver.

---

**Chat** is botlib's, from the pak's own `botfiles/` (`src/botchat.js` reads them as `be_ai_chat.c`
and `be_ai_char.c` do; the loader puts them in three tables):

- `bot_rnd`: the random strings of `rnd.c` (`HELLO5 = { "Awright!! I OWN this arena!"; … }`, 2205 of them)
- `bot_chat`: each bot's lines by type from its `_t.c`, with the team chats of its
  `#include "teamplay.h"` put in place
- `bot_chatchar`: the chat characteristics of its `_c.c` for skills 1 to 5, interpolated between the
  skills the file defines (`BotInterpolateCharacters`)

A message is a template: the file's comma-joined pieces become literal text, `{0}` … `{7}` for the
numbered variables and `{r:NAME}` for a random string. `bot_say` picks a line of the type, draws the
random strings until none is left (they nest: `fighter` inside `DEATH_INSULT2`), fills the variables,
takes out the tildes and the `^n` colour codes, and says it ("Daemia: La venganza es dulce.") with
`sound/player/talk.wav`. `bot_chat_event` is the `BotChat_*` functions of `ai_chat.c`: what each event
says and with which variables, how likely by the bot's characteristic, and no more than once in 25
seconds a bot (`TIME_BETWEENCHATTING`) except at a level's start and end:

| Event | Hook | Types | Variables |
| --- | --- | --- | --- |
| a level starts | `init_map` | `level_start` | 0 own name |
| a bot joins a running game | `spawn_bot` | `game_enter` | 0 own, 1 a random opponent, 4 the map's title |
| the match ends | `end_match` | `level_end_victory` (first), `level_end_lose` (last), `level_end` | 0 own, 1 random opponent, 3 the last (victory) or the first, 4 map |
| the bot dies | `bot_die` | `death_drown`, `_slime`, `_lava`, `_cratered`, `_suicide`, `_telefrag` (0 a random opponent); `death_gauntlet`, `_rail`, `_bfg` half the time for those weapons; else `death_insult` or `death_praise` by its insult characteristic | 0 killer, 1 weapon |
| the bot kills | `score_frag` | `kill_gauntlet`, `kill_rail`, `kill_telefrag`, else `kill_insult` or `kill_praise` | 0 victim |
| its enemy kills itself | `score_frag` | `enemy_suicide` | 0 enemy |
| it is hit and lives | `bot_pain` | `hit_nodeath` | 0 shooter, 1 weapon |
| it hits and does not kill | `t_damage` | `hit_nokill` (at half the characteristic) | 0 victim, 1 weapon |
| nothing to fight | `bot_think`, one think in 200 | `random_misc` or `random_insult` | 0 random opponent, 1 own, 4 map, 5 a random weapon |

The player is called by `player.name` (the page's *Name*, "Player" by default). A line is typed before it is said, as `AINode_Stand` has it: `bot_say`'s `hold` keeps it in `ents.talk_line`
and the bot stands for `BotChatTime`'s two seconds (Quake III's own constant; the `CHAT_CPM` sum is commented
out there) with the balloon over its head (`EF_TALK`, the entity's `effects` bit 4194304, drawn by
`src/scene.js` from `sprites/balloon4`), looking for an enemy once a second; with one found the line is lost
to the fight, else `bot_talk_done` says it. The lines of joining, the level's start, a kill, a hit and idle
talk are typed; a dead bot's comes two seconds after its death without the balloon, and the level's end and
leaving are said at once. No line is begun with a powerup running, off the ground, in the water, or (but
for the two greetings) with an enemy in sight (`bot_chat_ok`: `BotValidChatPosition`, `BotVisibleEnemies`).
The player's balloon is up while the page's *Say* line has the keys (`player_talk`), and a bot whose
`CHARACTERISTIC_EASY_FRAGGER` is under 0.5 takes nobody for a new enemy whose balloon is up (`BotFindEnemy`).
Not done: the synonym substitution of `syn.c`, `hit_talking` (in Quake III the 25 seconds between lines
keep it from ever being said) and replies to what the player says. The HUD
wraps long console lines.

### Talking to the bots: `chat.sql`, EmbeddingGemma 2

botlib reads what a teammate says by matching its words against `match.c`'s templates (`BotMatchMessage`) and
acts on it in `ai_cmd.c` (`BotMatch_HelpAccompany`, `_Camp`, `_GetItem`, `_Kill`, `_Dismiss`, `_WhereAreYou`,
`_WhatAreYouDoing`). The port has the same orders but matches by meaning. `src/intents.js` lists the intents
(accompany, camp, dismiss, kill, get with an item's class, whereareyou, whatareyoudoing, hello, taunt, praise,
and small talk that asks nothing) with a few ways of saying each, 94 phrases in all. `scripts/embed-intents.mjs`
embeds them once with Google's EmbeddingGemma 2 (`onnx-community/embeddinggemma-2-ONNX`, the text model alone at
4 bits, the task prefix for sentence similarity, the leading 128 of its 768 dimensions normalized again, its
Matryoshka truncation) into `src/intentvecs.js`, and the loader puts them in `bot_phrase_dims`, a row a dimension.
On the page, T opens the *Say* line and Y opens it for the team alone (`player_say`'s `tsay`: `G_Say`'s `SAY_TEAM`, the line as "(Player) (place): …", heard by the team's bots only; outside a team game a line to everyone); with *Understand* ticked `src/chat.js` fetches Transformers.js and the
model (175 MB once, then the browser's cache; WebGPU only: the quantized builds keep the embedding table
quantized, which onnxruntime's WebAssembly backend cannot run), embeds the line the same way and passes the
128 numbers to `player_say(msg, vec)`. That is all the JavaScript does: the text becomes numbers. In SQL the
vector goes into a temporary table and the cosine similarity to every phrase is one join and a `SUM(d.v * s.v)`
grouped by phrase; the best phrase's intent is what was meant, if it reaches 0.905 (the model rates any two
short lines about 0.9 alike: of the test lines the unrelated ones reach 0.898 at most, the meant ones 0.912 at
least). Without a vector a phrase has to be in the line word for word.

An order is for the bots of the player's team, those named in the line or all of them, as only a teammate is
obeyed in Quake III; in a free-for-all the console says so. `bot_take_order` then does it: *accompany* is
`bot_order_accompany` (the bot answers `accompany_start` and comes); *camp* spawns a `camp_order` entity where
the player stands and sets it as the bot's camp spot for 600 s (`TEAM_CAMP_TIME`); *get* sets `ents.get_id` to
the nearest item of the class for 60 s, which `bot_think` keeps as the goal until the bot has taken it (not
merely come within 40 units) or sees it gone, saying `getitem_gotit` or `getitem_notthere`; *kill* sets the
enemy, named or the nearest, for 180 s; *defend* is `BotMatch_DefendKeyArea`: the nearest item of the class is
`ents.def_id` for 600 s (`TEAM_DEFENDKEYAREA_TIME`), and `bot_think` does `LTG_DEFENDKEYAREA` with it: the item's
place is the goal until the bot is within 70 units, then it is off about its own goals for 3 to 6 s
(`def_away`, `defendaway_time`), sooner back if they take it past 1120 units (`defendaway_range`'s 3.5 s at a
run), and after the 600 s it says `defend_stop`; *dismiss* clears them all. An order outlives the bot's death, as
`AIEnter_Respawn` resets the goals and not `bs->ltgtype`: `bot_respawn` keeps the item to get, the place to
defend and a camp spot a teammate gave, and drops a camp of the bot's own choosing. The leadership is the
player's to say: it leads its team until it says it will not (`game.not_leader`, botlib's `notleader`), after
which the bots find a leader among themselves as `bot_team_ai` has them do; "who is the leader?" is answered
by the bot that leads ("I'm the team leader"), and "I am the leader" takes it back. A question is answered by the bots named, the
team, or the nearest bot, from the bots' chat files: `location` with the nearest item's name, and `accompanying`,
`camping`, `gettingitem`, `defending`, `killing` or `roaming` by what it is doing. `npm run test:chat` runs
without the model on 31 lines embedded beforehand (`scripts/say-fixtures.json`): none of them is a phrase of the
list, one is French, three are small talk, and all are understood; then in a team game the team follows, one bot
named camps where we stand, fetches the rocket launcher and says it has it, the team stands down and goes after
an enemy, the bot named guards the rocket launcher (there, off, and back), is fragged and still guards it, and
the leadership passes to a bot and back.

### A language model as a bot's strategist: `bot_llm_state`, `bot_llm_apply`, `src/llm.js`

A third thing that is not Quake III's: Claude can lead a bot. A model answers in a second or several and the game
ticks twenty times in one, so it is not given the bot's hands. Every five seconds it is told what the bot knows
and asked one thing, what to go after; aiming, dodging, firing and the way through the arena stay `bot_think`'s.

`bot_llm_lead(n)` marks the bots led (`ents.llm`: none, the first, all) and says so in the console.
`bot_llm_state` is a selectable procedure with a row for each led bot alive, its situation as text: itself (health,
armor, frags, the gun in hand, every gun with its ammunition, the quad's seconds), what it is doing and what it
was last told, the match, the others by distance (in sight or not by `visible`, the gun in hand, dead), the
arena's weapons, powerups, health and armor by class (the nearest of each: how far, or in how many seconds it is
back) and the console's last six lines, about a thousand characters. `bot_llm_apply(eid, action, arg, line)`
carries out the answer with what a teammate's order does (`bot_take_order`), without the chatter: *get* an item
class is `ents.get_id` on the nearest one that is there, for 40 s; *hunt* a name sets the enemy for 40 s;
*ambush* is a `camp_order` where the bot stands for 25 s; *roam* clears them. An item the arena does not have or
a name nobody bears changes nothing, and what was done or why not is kept in `ents.llm_plan`, which the next
situation carries, so the model reads its own mistake. A line, if the answer has one, goes to the console under
the bot's name.

**Its memory is the database's.** The model keeps nothing from one question to the next, and each question is
a request of its own, so what it should remember is rows. `bot_llm_apply` writes every decision into
`bot_llm_log` with the bot as it was (health, armor, frags, deaths, guns) and, at the next decision, as it has
become; an answer that could not be carried out is a row too. `llm_outcome` puts the difference into words
("frags +1", "died", "health 35 to 80", "picked up the Rocket Launcher"). `bot_llm_memory` writes three things
after the situation (`bot_llm_ask` is the two together, what the model is sent): the bot's last six decisions
of this match with what followed each; what every kind of decision has brought on this arena in all matches, a
`GROUP BY` action and target over the log (how often, how often it could not be done, the frags and deaths
that followed); and the notes. A note is the fifth field of the answer, a lesson of at most twenty words the
model asks to have kept; `bot_llm_notes` holds the newest twelve of an arena, each once. The last decisions
are a bot's own, by its name; the totals and the notes are the arena's, since the model is the same one and
the next match's bots may not be. `exportMemory` and `importMemory` (`src/llm.js`) move the rows to the
browser's storage as decisions are made and back when the page loads, as decisions of earlier matches
(`past`), so what was learned of q3dm1 today is in the question next week.

JavaScript passes the text one way and five fields the other (`src/llm.js`, `Strategist`): Anthropic's SDK, a
file of its own in `dist/` fetched only when this is turned on, called from the browser with the player's own
key, which the page keeps in `localStorage` and sends to api.anthropic.com alone. One request a decision, no
history: the system prompt explains the game and the four actions, the situation is the one user message, the
answer is held to a JSON schema (`output_config.format`) at low effort, and the API's default fallback model
answers should the first decline. A refusal is passed over, a rate limit waits half a minute, a key the API does
not accept ends the asking, and the page's pill shows the last decision and the tokens spent. The page's
*Claude leads* menu, the model (Opus 5.5, Sonnet 5.5, Haiku 5.5) and the key field are in `src/main.js`
(`leadBots`); the loop calls `strategist.tick(db)` after a tic and does not wait for it.

`npm run test:llm` asks no model: a local server stands in for the API. It checks the situation's text, the
request as the SDK sends it, each action carried out (the bot told to get the rocket launcher has it within 700
tics or finds it gone), the two that cannot be, the memory (the last decisions with what followed, the arena's
totals, a note kept once and twelve at most, the rows out to storage and back), and the refusal, the limit and
the wrong key. Against the real API
it has not been run here, there being no key: how well a led bot plays is not measured.

**An open model in Claude's place, on the player's own server.** Ollama, LM Studio and llama.cpp's server put
a model on localhost behind OpenAI's chat-completions API. `ServerStrategist` (`src/llm.js`) asks it what Claude
is asked, `bot_llm_ask`'s situation and memory with the same system prompt, and takes the same five fields: the
answer is asked for as a JSON schema, as plain JSON if the server answers 400 to that, and the object is cut
out of whatever the model wrote around it. No key is sent. The page's model menu has *Your own server* with the
server's address and the model's name; the server has to allow the page (Ollama's `OLLAMA_ORIGINS`, LM Studio's
CORS switch). `test:llm` runs it against the stand-in server. No real one was run here: how a model of seven or
eight billion parameters plays is not known.

**A small open model in the browser: an experiment that did not work.** `LocalStrategist` downloads a model
once and runs it with Transformers.js on WebGPU, in a Worker of its own (on the page's thread the first answer
froze the game). A small model cannot be trusted with an item's class or a JSON object, so SQL does more:
`bot_llm_offer` writes one line about the bot and the best move of each kind under a word (*heal*: the nearest
health or armor; *arm*: the nearest gun it lacks, or powerup; *hunt*: the nearest of the others; *wait*: an
ambush), kept in `bot_llm_choices`; the model answers one word after five worked examples in the same form;
`bot_llm_pick` gives the move kept under the word to `bot_llm_apply`, so the memory is written as for Claude.
Mechanically it works. As a strategist it does not, and the menu calls it experimental: measured on the CPU with
the ONNX builds the page loads, every model small enough to download answered nearly the same whatever the bot's
health and guns.

| Asked for | Situations | Result (the sensible answer) |
| --- | --- | --- |
| the number of one of up to eleven moves | 8 from the game | Gemma 3 270M, SmolLM2 360M, LFM2 350M, Qwen 2.5 0.5B, Gemma 3 1B: one number whatever the bot; Qwen 2.5 1.5B 2, Llama 3.2 3B 2 (always a hunt), Phi-4 mini 6 |
| one of four words, with examples | 40 made up | Gemma 3 1B 12 and Phi-4 mini 13 (*arm* in 36 and 33 of the 40), Qwen 2.5 0.5B 25 (*heal* and *hunt* right, never *arm*) |
| the same, each word's score less what a blank brief gives it | 40 | Qwen 2.5 0.5B 13, SmolLM2 360M 13, Gemma 3 1B 15: worse |
| one of two words, *heal* or *fight* | 40 | SmolLM2 360M and Gemma 3 1B always *heal*, LFM2 350M and Gemma 3 270M always *fight*, Qwen 2.5 0.5B 25 at four bits and always *fight* at full precision |

Fourteen of forty and twenty-six of forty are what one word always gives. The quantization is not the reason
(full precision does the same), nor the form of the question; a model of this size does not weigh a health of
22 against a gun it lacks. What would work in a browser is a model trained for this one decision, which is what
`bot_rl_move`'s network already is.

### The gun for the distance, measured: `bot_pick_weapon`, `bot_wdps`

botlib's bots fight with their character's favourite of the guns they hold, whatever the distance
(`bot_best_weapon`: the weights of `bots/NAME_w.c`, constant but for the lightning gun's reach). Which gun does
the most at which distance can be measured, and was, as the first step of pretraining the bots. With
`game.bot_wsel` 2 every bot fights with a gun at random of those it holds, changed every 3 s, and `bot_wdps`
counts for each gun and each of six distance bands (`bot_wband`: under 150 units, 300, 500, 800, 1200, beyond)
the seconds of fire (`bot_w_shot`, from `bot_fire`: a shot is the gun's time between two, 0.1 s at the least, a
bot firing once a think) and the health taken off (`bot_w_damage`, from `t_damage`, by the means of death, so a
rocket that lands after a change of guns is the launcher's). `scripts/wsel-train.mjs` runs it: six bots at
skill 4 set on each other on the demo's four arenas, guns dealt every 20 s, 160 minutes of play and three hours
of fire in all, added up into `src/botw.js`. Health a second of fire:

| | <150 | <300 | <500 | <800 | <1200 |
| --- | --- | --- | --- | --- | --- |
| Machinegun | 55 | 41 | 25 | 9 | 4 |
| Shotgun | 63 | 53 | 36 | 15 | 9 |
| Grenade launcher | 44 | 24 | 22 | 14 | 3 |
| Rocket launcher | 73 | 38 | 22 | 7 | 11 |
| Lightning gun | 61 | 52 | 37 | 28 | |
| Railgun | 37 | 32 | 26 | 21 | 17 |
| Plasma gun | 115 | 74 | 41 | 22 | |

The numbers are sound; choosing by them does not make a better bot. Two bots on the table against two of
botlib's, sixteen matches of twenty minutes on the four arenas with the sides swapped (`--eval`):

| The table's bots take | Frags | botlib's | Ahead in |
| --- | --- | --- | --- |
| the best gun of the table (the lightning gun's fire counted at 0.05 s a shot, twice what it is) | 1,264 | 1,795 | 4 of 16 |
| the best gun of the table as above, the gun in hand kept unless the best does a fifth more | 1,357 | 1,729 | 5 |
| their favourite, unless another gun held does twice as much at the distance | 1,521 | 1,600 | 8 |

The first two lose by more than four times what chance gives, and how they lose says why: with one pair of
bots on the table they make half the others' frags, with the other pair they draw. A character's favourite is
the gun it aims best with (each has its own accuracy and aim skill for every gun), and the table is everyone's
average, so it takes some characters off the gun they are good with. The third rule keeps the favourite and
corrects only a gun far out of its range; it draws (79 frags behind, about one standard error). That is what
`game.bot_wsel` 1 and the page's *Bot guns: By distance* do; the default is botlib's choice. What might win is
the same table for each character, five times the measuring. `npm run test:rl` checks the rule on a small table
and the counting.

### The learned fight moves: `bot_rl_move`, a Q table and a network

Quake III's bots move in a fight by `BotAttackMove`: closer when far, a strafe by the attack skill, a jump or a
crouch by the character. On top of that the port's bots learn. Every 0.4 s a bot fighting an enemy in sight
chooses among six moves: advance, strafe left, strafe right, back off, hold, or Quake III's own move. The
state it chooses by has 432 values (`bot_rl_state`): its gun (gauntlet, machinegun/shotgun/lightning, railgun, a
missile gun), the enemy's (gauntlet, hitscan, missile), the distance (under 150, 350, 700, beyond), its health
(under 50, under 100, more) and the enemy below, level or above. `bot_q` holds, for each state and move, the
return expected (Q) and the tries. The reward of a move is the health the bot took off others less what it
lost while on it (`ents.rl_given`, `rl_taken`, counted in `t_damage`), 50 more for a frag and 50 less for
dying; `bot_rl_learn` is tabular Q-learning, Q ← Q + 0.1 (r + 0.8 max Q(s′) − Q), with nothing to follow at a
fight's end. `game.bot_rl` (the page's *Bot AI*) is 0 for Quake III's moves alone, 1 to play the table,
2 to go on learning it (two moves in five at random, an untried one first; the table is kept in the browser's
storage when a match ends), 3 for the network below. Playing the table, a bot leaves Quake III's move only for one tried 15 times or more in that
state and rated 3 health points above it, so where the table knows little the bot is Quake III's; and a
move in two (skill 1) to one in thirty (skill 5) is random.

The shipped table (`src/botq.js`) comes from self-play: `scripts/rl-train.mjs` has six bots fight each other
on q3dm1, q3tourney2 and q3dm17, set on one another every second and dealt random guns every twenty, about five
learning steps a second a process. Three rounds of it (69,000 moves scored) gave the table, and the
table does not play better than Quake III's moves: over four matches of twenty minutes on q3dm1 and q3dm17, two
bots on the table against two on Quake III's moves and then the other way about (`--eval`, `SWAP=1`: which bots
they are decides a match more than how they move), the table's bots made 432 frags to 506. A single move's
reward is mostly chance (its spread is some 37 health points), and a table that averages the last twenty tries
of each of 2,592 cells follows the noise.

**The network.** The same choice by a network, `game.bot_rl` 3. With `LOG=1` the self-play writes
every move to `bot_rl_log`: twelve features of the fight (the two gun classes one-hot, the distance, the health
and armour, the enemy's height, the quad), the move, its reward and the move that followed; 21,417 of them from
the third round. `scripts/rl-deep.mjs` learns from that log alone, offline, with no library: a perceptron
12 → 32 → 32 → 6 trained by Double DQN (the online network chooses the next move, a copy that follows it every
500 steps rates it; van Hasselt et al. 2016) with the conservative penalty of CQL (Kumar et al. 2020), which
pushes down the moves a state's log has little of, since a fixed log cannot correct a guess about an untried
move; Huber loss, Adam, minibatches of 128 drawn again and again from the whole log. The weights ship as rows
(`src/botnn.js` into `bot_nn(l, j, i, w)`, 1,670 of them), and `bot_nn_best` is the forward pass in SQL: the
inputs go into the temporary table `nn_x`, and each layer is one `INSERT … SELECT j, SUM(w.w * x.v) … GROUP BY
j` joining the layer's nonzero inputs to their weights, `MAXVALUE(0, …)` the ReLU; 3.3 ms a pass, once in
0.4 s for a bot in a fight. The bot leaves Quake III's move only for one the network rates 3 health points
above it, and only an enemy in sight within 900 units on its own floor: farther or higher, the hunt along
the waypoints comes first (on q3dm17 the network's move at 2,000 units kept a bot from its route). Over four
matches of the same kind the network's bots made 464 frags to 476 and were ahead in two: the same as Quake
III's moves, as far as four matches tell (a difference under 40 frags is chance). Before the hunt was put
first, eight matches gave 970 to 908, no more than one and a half times chance. So the network matches Quake
III's bots where the table falls short of them, and does not beat them; `game.bot_rl` is 0 unless the page's
*Bot AI* says otherwise. What would be needed for more is in the numbers: the reward of one move is too noisy
for 21,000 of them to rank six moves in a fight, and the bot's aim and gun, which decide a fight, are not
the network's to choose.

The same network can be run by **LiteRT.js** (`@litertjs/core`, Google's browser runtime for LiteRT, once
TensorFlow Lite, models: XNNPACK compiled to WebAssembly, or WebGPU) instead of by the join (*Bot AI: Learned:
network on LiteRT.js*, `game.bot_rl` 4). `src/litert.js` writes the network from the same rows with the
library's own tensor functions (`author`, `fullyConnected`, `relu`) and the runtime compiles it, so there is
no `.tflite` file to keep in step with the weights; `BotNet.load` checks its answer against the pass written
out before it is used. The choice stays in SQL, as the rule asks: a bot a think away from its choice leaves
its twelve features in `bot_nn_ask` (`bot_nn_request`), the page runs every row through the network after
the tic, eight at a time, and hands the six values back (`bot_nn_answer`), which leaves the move they mean
(`bot_nn_pick`, the rule of `bot_nn_best`) in `bot_nn_out` for the bot to take at its choice if it is under
0.3 s old; with no answer it asks, makes Quake III's move and chooses again a think later, so a page whose
library did not load plays on (and falls back to the pass in SQL). Measured in headless Chromium on this
network (12 to 32 to 32 to 6, 1,670 weights):

| The forward pass | A pass |
| --- | --- |
| in SQL (`bot_nn_best`) | 2.3 to 3.3 ms |
| LiteRT.js, WebAssembly, one state | 0.14 ms |
| LiteRT.js, WebAssembly, eight states at once | 0.09 ms for the eight |
| LiteRT.js, WebGPU (a software adapter here) | 3.3 ms |
| a loop in plain JavaScript | 0.008 ms |

The answers agree to 1e-5 (the runtime's weights are 32-bit floats). So for a network this small the library
buys nothing a loop would not: it is 20 times faster than the join and 18 times slower than the loop, the
cost being the call into the runtime, and its 11 MB of WebAssembly is fetched only by who picks it. In the
page a round of answers takes about half a millisecond, with the query for the asks and the statements
back. The moves are the network's either way (the play was not measured again: it is the same network a
think late, and that network draws with Quake III's bots). What LiteRT.js opens is a network too large for
a join or a loop, trained elsewhere and converted: the hand-off of `bot_nn_ask` and `bot_nn_answer` does not
care how many layers answer it. The script can also
train an ensemble (`ENSEMBLE=5`: bootstrapped DQN, Osband et al. 2016, each member on its own resample of the
log) and distil into one network the lower confidence bound of each move's advantage over Quake III's, so that
it leaves that move only where the members agree; that one kept Quake III's move in 79 percent of the logged
states and made 951 frags to 933 in the eight earlier matches, no better, and is not what ships. `npm run test:rl` checks the Q-learning
step's arithmetic, the table's rule, the SQL pass against the same pass in JavaScript on the shipped weights
(to 1e-13), and that two bots fighting with the learning on fill the table and the log.

## 7. The waypoint graph: `waypoints.sql`

Quake III's bots navigate an *area awareness system* (AAS) compiled offline from the map. This port
builds the part a deathmatch bot needs at run time, in SQL, with the same traces the game uses:

**Nodes** (`waypoints`: position of a standing player's origin, `kind`, the entity it stands for).
`build_waypoints`, called by `init_map`, puts one at every spawn point (kind 1), item (2), jump pad
(3) and its landing (4), teleporter (5) and its destination (6). The pad's landing is found by flying
its arc: Quake III's `AimAtTarget` makes the `target_position` the *apex* of the throw, so the flight
continues past it with the pad's horizontal velocity, falling at 800 units/s², traced with the player
box every 50 ms until it lands, and `wp_floor` settles that spot. Then `wp_build_chunk` scans a
128-unit grid: down every column from the first open air (the leaf's cluster is not −1; through the solid the
scan jumps to the leaf's floor under the column, which `leaf_and_floor` finds on the way down the tree, the nearest
of the leaf's planes the line crosses below the point, rather than stepping 48 at a time: the scan of q3dm7 went from
13 to 6 s, q3tourney2's from 10 to 2, the graph the same but for two nodes of q3dm7's 532)
a point trace finds the floor (`wp_drop`; on a slope the box is settled onto it so the node sits where
a player's box would rest, on its uphill corner), `wp_stand` checks it is in the world, not lava,
slime or a `trigger_hurt` (the void of q3dm17) and that the box fits, and the scan goes on from under
that floor to find the next level. A floor the box does not fit on is tried 40 units to each side (a
wall beside the column), a column that finds nothing is tried 56 units to each side (corridors).
`wp_add` merges anything within 64 units of an existing node. A pad or teleporter whose middle no one can
stand in gets its node at the nearest place within 24 of it where a dropped player box rests with the box in
the trigger (q3dm7's teleporter fills a gap too narrow for a player between a clip and a step: its node is on
the step's edge, half the box over the gap).

**Edges** (`wp_edges`: `a → b`, length, kind 0 walk / 1 jump pad / 2 teleporter / 3 drop / 4 rocket jump / 5 jump / 6 pad steered).
`wp_link_chunk` links each node to its ten nearest neighbours within 420 units, then to the three
nearest on a lower level and the three nearest on a higher one (the ten are all on the node's own level
when the grid is dense; a ledge needs its way down, a stair its way up: q3dm7's rocket launcher is 104
up a stair from the nearest node of the rest), when `wp_walkable` says a player can get there: first a straight box
trace with the floor probed at a third and two thirds of the way (no pits, no lava); if that fails
and the two are on one level, a chest-height point trace rules out walls at once; otherwise a
*stepped walk* of 40-unit steps, each one tried 18 units up (three times for stairs and ramps) and
settled onto the floor below with a drop of up to 400 units allowed (a fall that hurts a little, the
AAS's "jump down"), which must end within 48 units of the target. A flat walk is stored both ways; a
drop is one way. Where there is no walk, `wp_jump` tries a *jump* across the gap (the AAS's
`TRAVEL_JUMP`), one way: a run and a jump, 320 across and 270 up under gravity 800, to a floor no more than
40 above the start (the jump's apex is 45) and at least 64 away, within 85 percent of the reach,
320 × (270 + √(270² − 1600 dz)) / 800, with room for the flight (a box trace up 50, across, down onto
the end) and no lava or slime under the landing; not from a pad's or a teleporter's node. q3dm1 has 3
(all across a gap and down a ledge), q3dm17 16, q3dm7 55, q3tourney2 17, and building them adds
nothing measurable. Pads and teleporters get their edges when their nodes are made. Last, each node
(not a pad or a teleporter) gets up to two *rocket-jump* edges (the AAS's `TRAVEL_ROCKETJUMP`), one
way, to nodes 60 to 220 units higher and at least 48 to the side, six tried at most, when
`wp_rocket_jump` agrees: a floor a shot hits under the start (player clip lets a rocket through), the
reach of the flight (680 a second up once the rocket's knock is in, measured: a 300-unit apex; down
at gravity; across with the bots' air control, 16 a tic up to 320, with a fifth to spare), and room
for it: a box trace up from the start, across at the top, down onto the end. q3dm1 has 8, q3dm7 85,
q3dm17 2; building them adds nothing measurable to the edge time. A pad that throws nearly straight up
(under 100 a second across: q3dm17's centre pad lands where it took off) also gets up to six *steered*
edges (the AAS's jump-pad reachabilities with air control): `wp_pad_steer` bounds the reach (the
landing under the apex by 30, within what the air acceleration covers while the throw is over the
landing's height) and then flies the throw in tenths of a second as a bot flies it, steered as
`bot_air_steer` steers, the box traced each step; the edge stands when the flight comes down on the
landing's floor. Items first, then the highest. q3dm17 has 18 (the centre pad to the red armour's
ledge, 530 across and 229 up), q3dm7 5, q3tourney2 10. A plat 64 or more high (the AAS's
*elevator* reachability) gets a node on it where it rests at the bottom (kind 7), one over it at the top
(kind 8) and the ride between them (edge kind 7, one way); the top node has no floor while the plat is
down, so it is linked on its own: off it onto up to four nodes at about its height within 160 of the
plat's sides, the box clear to where the way leaves the plat and `wp_walkable` from there (another plat
lowered at the top of the first counts: oa_dm3 chains two). Nothing walks or jumps onto the top node.
None of the demo's arenas has a plat; of the hosted ones oa_dm2, oa_dm3, oa_dm7, pxlfan (four),
czest1dm and sleekgrinder do. A `func_bobbing` (the AAS's `TRAVEL_FUNCBOB`) gets a node over it at each end
of its swing (its middle ± `height` along its axis, kind 9) and the ride each way (edge kind 8); each end is
linked as the plat's top is, and the way on too (a walk back from each way off). The graph is traced with
every door shut; once it is done, `wp_link_doors` takes each door that a `func_button` or a
`trigger_multiple` opens (a `targetname` one of them targets; a door with an auto trigger opens as the bot walks
up) out of the world for a moment, with its team, and links the nodes within 300 of it again along the ways
that cross its space (the six nearest, and the three nearest well below: a hole the door covers), each new edge
marked with the door (`door_id`) and what opens it (`act_id`). A trigger opens it only for the edges that start
inside the trigger, so a door opened from one side stays one way. q3dm7's floor plate (`func_door` 140, opened
by the button 141 on the wall of the room above) gets 48, drops into the room with the red armour, rockets and
shells; its way out (door 104, opened by the trigger in front of it) gets 2.

**Routing.** `wp_nearest(x, y, z, see)` finds the node nearest a spot (height weighted ×4), the
nearest *in sight* for the bot's own position. `wp_route(src, dst, rj)` is a breadth-first search (over
the rocket jumps only with `rj` 1, the travel flags with `TFL_ROCKETJUMP`): the
frontier is the `wp_visit` global temporary table, each level inserted with one `INSERT … SELECT`
from the edges of the previous level, stopping when the destination appears (40 levels at most), the
path walked back through `prev` into a string `,n1,n2,…,dst,`. A route costs 1 to 4 ms. The door edges are left
out of the first search and taken only when it finds nothing (botlib routes through a shut door and lets the bot
be blocked by it; here they are the last resort, so a bot does not run to a button for a shortcut).

**Following.** `bot_follow_route(eid, target, dist)` in `bots.sql` keeps one row per bot in
`bot_routes` (target entity, its node, the path, when it was built, consecutive failed steps). It
re-routes when the target changed, moved to another node (not more than every 0.7 s), the path ran
out or was blocked three times, and every 4 s anyway; it pops every node reached (within 40 units,
200 for a pad landing, looking up to four nodes ahead because a pad lands a bot past the pad's own
node), steps toward the next node (trying 35 degrees to either side when blocked), and walks straight
at the target when at its node. When the next node is down a ledge and the step refuses to walk off
the edge (`move_step` wants ground under its feet, as Quake 2's did), the bot *jumps down*: its
velocity is set toward the node at run speed and `run_physics` flies it to the floor, the AAS's
jump-down reachability. It also keeps the nearest it has been to its next node; no progress for
1.5 s means it is stuck on something the steps slide along (a corpse, a mover, a corner), so it
sidesteps and re-routes. A bot that can and wants to rocket-jump (`bot_can_rj`, Quake III's
`BotCanAndWantsToRocketJump`: the launcher, 60 health and 90 unless it has 40 armour, no quad, a
`CHARACTERISTIC_WEAPONJUMPING` of 0.5 or more, read from its character file with the chat ones) routes
a second time over the rocket jumps and takes that route when there is no walk or the walk is a dozen
nodes longer (the AAS rates a rocket jump at five seconds). `bot_routes.last_node` remembers the node
last reached; when the edge from it to the next one is a rocket jump, the bot walks onto its start,
slowing as it nears it, then `bot_rocket_jump` (`BotTravel_RocketJump`) faces the landing, raises the
launcher, looks straight down, jumps and fires. When the edge is a jump (`BotTravel_Jump`), it
walks onto the start (or is already past it toward the landing) and leaves it with the horizontal speed
that lands it on the end node (at most 320) and 270 up, the jump's sound; `run_physics` flies it,
steering for the end node with the air acceleration (`BotFinishTravel_Jump`'s air control: the route row's
`rj_x`, `rj_y`, `rj_z` for `bot_air_steer`, until it lands); a jump down off a ledge is steered for the
node below the same way (`BotFinishTravel_WalkOffLedge`), and a pad's throw for its landing once over the
landing's height or coming down (`BotFinishTravel_JumpPad`, every pad's, not only the straight-up ones). When the
edge to the next node is a door edge and the door is shut (`BotAIBlocked`, `BotGetActivateGoal`), a bot standing
in the trigger that opens it waits for it; otherwise it takes the button as its *activate goal* (`ents.act_id`,
for 20 s, then none for 10) and `bot_follow_route` calls itself for the way there: to `bot_act_spot`, a player's
box out from the button's face along the way it is pushed (`BotFuncButtonActivateGoal`), then into it, in steps
that end against it, until the button fires and the door starts to open; then back to its goal, through the door.
q3dm7's plate stays open 10 s, enough for the way from the button (about 120 tics in the test). A button with
`health` is not touched but shot (`SP_func_button` gives it no touch; `G_Damage` uses a mover hit at rest, and it
stays shootable): a bot with one for its activate goal heads for a spot 64 further out, and from wherever it sees
the button's middle within 1000 units it turns its view onto it and fires once the view is there (`bot_fire` with
the button for the enemy, aiming at a brush model's middle), the activate goal's `shoot`. A button the map marks
`notbot` (the key the loader reads into `map_ents.nobots`) opens no door edges. When the next node is a plat's bottom and the one after its top, or the ride's start was just
reached (`BotTravel_Elevator`), the bot waits beside the plat while it is not down (stepping on would be
a fall into the shaft), walks onto it and to its middle when it is, and stands there while the plat takes
it up (its trigger starts it, and keeps it up while touched); at the top the next node is a walk off.
For a `func_bobbing` (`BotTravel_FuncBobbing`) it walks on toward the platform until the floor's edge
stops it, waits there until the swing is within 16 of its end (`wp_bob_gap`), gets on, stands in its
middle until the swing is within 24 of the other end, and gets off. Getting on or off, a step that will
not leave an edge (oa_dm2's slider runs in a slot that leaves 35 and 49 units of gap at its ends) becomes a
run at 320 with a hop of 100 (`bob_step`, from within 96 of the platform's edge), as a player runs across;
`bob_under` finds the one a bot stands on (15 past its sides: half the box may hang over).
When the next node is a straight-up pad and the one after a steered edge's end (or the
pad was just reached), the bot's route row takes that end as the place to steer for (`rj_x`, `rj_y`,
`rj_z`) with `rj_hold`, its height: the pad throws it, and in the air it steers once it is over that
height or coming down (a player who steers sooner hits the ledge's side). In a rocket jump's flight `run_physics` calls `bot_air_steer`
(`BotFinishTravel_WeaponJump`): the horizontal velocity that would put it over the landing as it comes
down to it, approached at the air acceleration. The rocket takes 45 health of 100 (half of its 90), and
the bot lands within a few units of the node. Stepping onto a jump pad's node puts the bot in the pad's trigger;
`touch_triggers` launches it at the next think and, in the air, it only aims. The bot's think uses
routes to hunt an enemy out of sight or on another floor, to reach a health item, and to roam between
items; it falls back to the straight chase when there is no route.

**When it is built.** The entity nodes take 0.2 s at load. The grid scan (3 to 7 s) and the edges
(2 to 6 s) would double the load time, so the page runs `wp_build_chunk(3, 2)` once a frame (three
columns, then two nodes' edges) and shows "bots mapping the arena (N to go)" in the stats line; the
graph is complete 10 to 30 s into play (the chunk shrinks to one column or node when the last one
took over 40 ms). The Node scripts' `loadMap` finishes it synchronously unless
told `link: false` (screenshots do not need it). Sizes: q3dm1 172 nodes and 1170 edges; q3dm7 532
and 3700; q3dm17 287 nodes, 2880 edges, 12 pad edges and 3 teleporter edges; every spawn point can
route to every other on all three.

**Known limits.** No air control but in a rocket jump and off a straight-up pad; nodes on
roofs and other sealed pockets are harmless islands. The bots test also puts a bot at the start of a
rocket-jump edge no walk replaces (q3dm1 has them; q3dm17's two have walks) and checks it gets there,
and at the start of the map's widest level jump (q3dm1's: across and down) and checks it lands. Every
jump edge of the four maps, flown this way, lands (91 of 91); and at the start of the farthest steered
pad edge (q3dm17's centre pad to the armour), checking it lands there. Every steered edge, flown, lands
(33 of 33). The bots test runs the hunt from the farthest spawn on
q3dm1 and q3dm17 (four runs in a row pass on each; the criterion is "within 350 units", where a bot
in sight starts to circle-strafe instead of closing in). The page's console has a `waypoints` button and a `bot
routes` button; `SELECT wp_route(a, b) FROM rdb$database` asks for a route by hand.

---

## 8. The frame: `render.sql`

`frame_all(mode, last_sound, last_fx, want_speakers)` returns everything the page needs for one frame
in one result set. Every row has a `kind`, a few integer and double columns and a string, read
positionally by `src/scene.js`:

| kind | what | columns used |
| --- | --- | --- |
| 1 | the visible faces of a model (world or brush model) | entity id, origin, `lst` = face ids joined with commas |

`frame_all(mode, last_sound, last_fx, want_speakers [, vx, vy, vz, vyaw, vpitch, vfov])`: the optional
parameters are the eye to use instead of the player's (the page passes its predicted and kicked view)
and the field of view instead of `viewcfg`'s (the zoom); the Node scripts leave them out.
| 8 | (mode 1) one projected vertex | face id, screen x y z, s t u v, colour |
| 2 | an entity to draw (MD3 item, sprite, player model) | id, model, frame, weapon, effects, pose, legs and torso clocks, `pmodel/skin`, `legs_anim,torso_anim,health,classname` |
| 4 | a sound event newer than `last_sound` | id, name, position, volume, attenuation, entity |
| 5 | an effect newer than `last_fx` | id, kind, position, direction, count |
| 6 | the pose of a rotated brush model | id, pitch, yaw, roll |
| 7 | (every 10th frame) the `target_speaker`s audible now, and the movers with a looping sound | `lst` = ids |
| 11 | a mover's looping sound where its brush is now (every frame, in view or not) | `i1` ent, `d1..3` the brush's middle |
| 12 | a missile's flight sound (every frame, in view or not): `rockfly.wav` for a rocket or a BFG ball, `lasfly.wav` for a plasma bolt; and a bot's gun's loop (`CG_AddPlayerWeapon`) | `i1` ent, `d1..3` where it is, `d4..6` a missile's velocity (none for a gun), `s` the sound |
| 9 | a console line | id, time, text |
| 10 | the eye the frame was culled for (always the first row) | x y z in `d1..d3` |

How the faces are found: `view_setup` reads the player's eye and angles into `viewcfg`;
`mark_faces` runs once per cluster the eye enters and fills `vis_faces` with every face of every leaf
whose cluster is in the eye's PVS (`R_MarkLeaves`), with its plane and bounding sphere, but a leaf in an
area the open area portals do not join to the eye's (the snapshot's areamask); `frame_faces_fast`
then scans `vis_faces` with the back-face test (the eye in front of the plane, or two-sided) and the
frustum test against the sphere as plain expressions, and `LIST()`s the ids into one row. Brush models
add a row each at their own origin, with their own PVS test through `clusters_visible`.

*Area portals.* q3map splits a map into areas at area portal brushes, which sit in doors (OpenArena's
oa_dm5 has two; the demo's arenas have extra areas only as sealed-off parts nobody reaches). The loader
finds the brush models between two areas down the BSP tree (`Bsp.boxAreas`, `CM_BoxLeafnums` as
`SV_LinkEntity` uses it) into `models.area1`/`area2`; `spawn_map_ents` fills `areas` with every area shut
off from the others and gives each door its two (`ent_areas`). A door leaving shut opens its portal and
reaching shut again closes it (`adjust_area_portal`, the team master's, as `Use_BinaryMover` and
`Reached_BinaryMover` call `trap_AdjustAreaPortalState`); `area_portals` counts the open ones and
`area_flood` numbers the areas they join (`CM_FloodAreaConnections`) and forgets the marked faces.
`mark_faces` leaves out the leaves of areas of another flood than the eye's, and `frame_all` the models
and brush models there (`areas_connected`, the snapshot's `CM_AreasConnected` on an entity's areas). Mode 1
(`frame_faces`) projects every vertex in SQL too (the "SQL projects every vertex" renderer option);
it is slower and exists to make the point. `frame_ents` is the entity half: MD3 and sprite models and
player models in the PVS (`pvs_visible` between the eye's cluster and the entity's cached clusters),
with the item bob and rotation left to the painter.

---

## 9. Painting

Both painters implement the same interface (`setSize`, `setResources`, `setSky`, `setBrightness`,
`beginFrame`, `drawFaceList`, `drawMd3`, `drawPlayer`, `drawSprite`, `drawBeam`, particles, the 2D
calls, `present(tint)`), and `src/scene.js` drives either: the first-person view, the faces, the entities (items bob 4 units and rotate, as `CG_Item` does), the player models
hung on their tags (`tag_torso`, `tag_head`, `tag_weapon`), the sprites, the explosions and beams
kept in `FrameState` from the effects of earlier frames, the view weapon from the `_hand.md3` with a
minimum ambient light of 96 (`RF_MINLIGHT`) and the muzzle flash, and the screen tint from damage,
powerups and water.

**The first-person view** (`firstPersonView` in `src/scene.js`: `CG_OffsetFirstPersonView`,
`CG_DamageFeedback`, `CG_CalculateWeaponPosition`) is what the view does on top of where the player
is, cosmetic state kept in `FrameState.kick`:

- *The kick of a hit.* `t_damage` records where a hit on the player came from in `player.dmg_x/y/z`
  (the inflictor, a rocket where it blew up or the shooter of a bullet, else the attacker) and sets
  `dmg_world` for damage from no direction (falling, lava, slime, drowning, crushing, hurt
  triggers). When the tic row's `DMG_TIME` changes, the view swings by 5 to 10 degrees (more the
  lower the health, `40 / health` of the damage): pitched up for a hit from the front, down from
  behind, rolled toward the side it came from, straight up from the world; in over 100 ms and back
  over 400.
- *The dip of a landing.* `impact` sets `player.land_change` to −8, −16 or −24 by the fall
  (`EV_FALL_SHORT`, `MEDIUM`, `FAR`); the eye drops that far in 150 ms and comes back in 300, the gun
  a quarter as far.
- *The lean of the run:* pitch with the forward speed (×0.002, `cg_runpitch`), roll against the
  sideways one (×0.005, `cg_runroll`), from the tic row's `VX`, `VY`.
- *The bob:* a phase that advances like `PM_Footsteps`' `bobCycle` (0.4 a millisecond running, 0.3
  walking, 0.5 crouched, 128 to a step; held in the air, reset standing still) gives `bobfracsin`,
  which tips the pitch and swings the roll a step each way (×0.002 of the speed, three times
  crouched) and lifts the eye up to 6 units (×0.005).
- *The gun* follows the view, kicks and all, swaying with the steps and drifting at rest. It hangs on
  the `tag_weapon` of the weapon's `_hand.md3`, whose 16 frames are played from the torso's animation
  as `CG_MapTorsoToWeaponFrame` maps them: 0 at rest, 1 to 6 firing (`TORSO_ATTACK`, `ATTACK2` for the
  gauntlet), 6 to 14 switching (`TORSO_DROP` then `TORSO_RAISE`, nine frames in a row in every demo
  model). `viewTorsoFrame` picks the torso frame from the tic row: the drop from 0.2 s before
  `WEAPON_TIME` while `WEAPONSTATE` is 2 (the old weapon going down), the raise from 0.25 s before it
  while 3 (the new one coming up), so the hand carries the gun out of view and back as Quake III's
  does. The bots play `TORSO_RAISE` when they change weapon.

*Under water* (the eye in a liquid, `WATERLEVEL` 3): the field of view waves a degree either way 0.4
times a second (`underwaterFov`, `CG_CalcFov`'s `WAVE_AMPLITUDE` and `WAVE_FREQUENCY`), and the effects
go through a low-pass (`audio.setUnderwater`; Quake III's mixer is told `inwater` and does nothing
with it). Bubbles are `CG_BubbleTrail`'s: `fire_bullets` emits an effect of kind 15 for a bullet or a
pellet that ends in, starts in or crosses water (the surface found by a trace against water alone),
only on maps with water (`game.has_water`, set by `init_map`), and the frame marks a rocket or a grenade
in water with the effect bit 65536 (`toss_move` checks the water for rockets there too), which the
painter trails with bubbles every 8 units instead of smoke. `FrameState.bubbles` holds them: radius 3
`sprites/bubble`, drifting up about 6 units a second with a jitter, 1 to 1.25 s each. The demo's
arenas have lava but no water; the smoke test turns q3dm7's lava into water to check it.

*Marks* are `CG_ImpactMark`'s. The effects that hit a wall carry the plane's normal in `x2..z2`: the
bullets and pellets (kinds 1 and 11), the lightning gun's (7), and the explosions (2, 9, 6, 8), whose
normal `impact` now passes on from the trace that stopped the missile through `missile_explode`
(a grenade that times out goes off facing up, as `G_ExplodeMissile` has it). Kind 16 is a mark alone:
the rail's where the slug stopped in the world (`n` 64) and a gib's blood where it bounced (`n` 0).
`FrameState.impactMark` builds the mark as `R_MarkFragments` does: a square of the weapon's radius (4
for a pellet, 8 a bullet, 12 the lightning gun, 16 plasma, 24 the rail, 32 the BFG, 64 a rocket or a
grenade, 16 to 47 blood) turned by a random angle, clipped against the world faces (model 0, not
sky, `nomarks` or `nodraw`) facing the shot within 32 units in front of the plane and 52 behind:
planar faces whole when they are convex polygons, patches and q3map2's triangle lists triangle by triangle. Each piece is lifted half a unit
off its surface and kept with its texture coordinates for 10 s, the last second fading, at most 256
pieces (`MARK_TOTAL_TIME`, `MARK_FADE_TIME`, `MAX_MARK_POLYS`). `drawMarks` paints them after the
world and before the models, with the shaders' blends: `bullet_mrk`, `hole_lg_mrk` and
`burn_med_mrk` subtract (`GL_ZERO GL_ONE_MINUS_SRC_COLOR`, a `subtract` mode in both painters),
`plasma_mrk` and `blood_stain` blend; the energy marks glow and go dark in their first three seconds.
The WebGL painter adds the shaders' `polygonOffset`. The marks are cosmetic, so they live in the
browser; doors and plats are brush models and take none, as in Quake III.

*Smoke and brass* are cgame's local entities too. A rocket or a grenade in flight (effects 16 and 32)
leaves `CG_RocketTrail`'s puffs: `FrameState.missileTrail` keeps where and when the last frame saw it
and drops a puff at every whole 50 ms of game time in between, at the position of that moment
(rockets 2 s and radius 64, grenades 0.7 s and 32). A puff is the `smokePuff` shader's
`gfx/misc/smokepuff3` sprite, growing from 8 to its radius + 8 while its alpha falls from a third
(`LE_SCALE_FADE`), and dropped when the eye is inside it; `drawSprite` takes an alpha for it in both
painters. The brass needs to know who fired: `fire_weapon` emits an effect of kind 17 for the machinegun
and the shotgun with the shooter's origin, its yaw in `x2` and the weapon in `n`, and
`FrameState.ejectBrass` throws `m_shell.md3` (one) or `s_shell.md3` (two) with Quake III's offsets and
velocities out of the shooter's side, for `cg_brassTime` (2.5 s; the shotgun's 7.5 to 10). They fall
at 800 and collide with the world through `Bsp.pointContents` (a point against the leaf's brushes, as
`CM_PointContents`): in steps of at most 4 units, a step that would enter a solid reverses the axis that
does and keeps 0.4 of the speed, and a shell that a floor stops below 40 units a second lies still.
That is cosmetic collision in the browser, like cgame's `CG_Trace`; nothing in the game depends on it.

*Shader features.* Beyond the picture, blend, lightmap, animation and tcMods, a look carries three of
the shader's tricks. `env`: a stage with `tcGen environment` (RB_CalcEnvironmentTexCoords: the view
reflected in the surface, its y and z as s and t). When the picture is blended over it by its alpha
(`pewter_shiney`) the chrome shows where the picture's alpha is low, and the lightmap stage
(`GL_DST_COLOR GL_ONE_MINUS_DST_ALPHA`) adds a − a² of the unlit colour, so the metal shines in the
shadow; when it is added on top it is added. A shader whose only picture is the chrome (`kmlamp_white`)
gets `tcGen` instead. The WebGL world shader computes the coordinates per pixel from the face's normal
(the derivatives of the world position); the software painter per vertex from the face's normals and
draws two passes, the chrome lit by the lightmap and then the picture over it in a `blendlm` span mode,
the second pass a hair nearer so the depth test lets it through. `deforms`: up to two `deformVertexes
wave` (along the vertex normal, the phase spread over x + y + z by 1 / div) or `move` (along a vector),
each an `EvalWaveForm` of the time (`waveValue`); the faces now keep their vertex normals (`f.norms`,
the plane's for a polygon, the vertices' for a mesh), the WebGL world buffer carries them (52 bytes a
vertex) and its vertex shader moves the vertex, the software painter moves it before the projection.
`stages`: when the look would lose part of the shader (a stage it does not keep, a stage's `rgbGen wave`,
an added glow), `surfaceLook` also gives the shader's stages (`shaderStages`: picture or `$lightmap`,
`rgbGen` identity, wave, const or vertex, `alphaGen` const, wave or portal, the tcMods in the script's
order, `alphaFunc`, the `blendFunc` factors themselves) and whether the first is opaque. The WebGL painter
then draws them as `RB_StageIteratorGeneric` does (`drawStages`): a pass a stage with its factors, the
first of an opaque shader writing the depth, each stage's colour its wave clamped to 0..1 or its constant
(`stageColor`), its texture coordinates through its tcMods as `ComputeTexCoords` runs them, folded into one
affine map a frame (`stageTcMatrix`: scroll, scale, rotate and stretch about the middle, transform; turb
per vertex after them), its alpha the picture's times `alphaGen` (const, wave clamped, or portal: the
distance over its range, so q3dm7's gate fogs over as you back away; or lightingSpecular, the shine of
q3dm7's iron walls, q3dm17's `steed1gf` and q3tourney2's support border: `RB_CalcSpecularAlpha`'s one fixed
light at (-960, 1980, 96) reflected in the vertex normal, against the eye, to the fourth power, per vertex in
the model's own space, `vSpec`, `specularAlpha`; like every alphaGen it is the vertex alpha, which modulates the
picture's own; a model's surface goes the same way when its name is a script's (`modelPasses`, kept as the
look's `model`; the name without its extension, as `R_FindShader` strips it): `drawMd3` draws each stage
over the surface's two lerped frames, its coordinates the model's own or the eye reflected in the vertex
normal in the model's frame (`tcGen environment`, in the vertex shader) through the same tcMods map, its
colour times the light grid's light on the vertex only for `rgbGen lightingDiffuse` (`RB_CalcDiffuseColor`;
a surface without a script is lit as before), the entity's colour for `rgbGen entity`, else full bright,
the depth written by an opaque stage, the cull the script's, the vertex moved by the script's
`deformVertexes` wave and move first (the armour shard's glow swells along its normals). The entity's colour
is the rail gun's: `frame_all` sends a player's `color1` in its row (d9), `railGunColor` makes it
`CG_AddPlayerWeapon`'s `shaderRGBA` (in our own view rising from nothing for a second and a half after a
shot, `railFireTime`) and `drawPlayer` and the view's gun pass it as `opts.rgba`. An item's second model is
drawn as `CG_Item` draws it: a health's bubble unturned, a powerup's ring 12 higher turning the other way,
and no other item's (the armour shard's `shard_sphere` is in its list and never shown); in a fog an opaque shader takes the fog as a
pass after its stages (`uFogOn` 5) and a blended one's stages fade by their blends. A caller that tints or
fades the model itself (the teleport's flash, the rail's rings), a powerup's shell and an autosprite keep
the one picture; the patches' vertex normals are their control points'
blended as the points are), and after them the dynamic lights as a pass of their own
(`GL_DST_COLOR GL_ONE`: the frame times one plus the light) and the fog (`RB_FogPass`). In a fog volume a
blended stage, a translucent surface, the glow added over a lit one and a translucent model (a flash, a
powerup's shell) fade instead as `adjustColorsForFog` has them (`fogAdjust`, by the blend: an additive one
its colour, an alpha blend its alpha, a premultiplied one both, a filter not at all), by the same fog
amount the fog pass uses (`uFogAdjust`, the model shader's `uFogOn` 2 to 4). The sprites (explosions,
smoke, bubbles), the marks (bullet holes, burns, the blob shadows) and the beams fade the same way: a
sprite takes the fog its origin and size reach into (`R_SpriteFogNum`, `entityFog`), a mark the one its
points' box reaches into (`RE_AddPolyToScene`, `polyFog`), and the sprite shader fades it per pixel
(`spriteFog`); the software painter fades each by the fog at its middle (`fogFade`). So the flames
cross-fade their two animations on their saw waves, the jump pads' arrows and the lights pulse, and
q3dm1's skull arches show their carving over the scrolling fire behind the holes. The software painter
keeps the look, whose picture for such a shader is the one blended over the opaque layer.
`autosprite`: each four vertices of the face become a sprite facing the eye (`autospriteQuads`, the
size from the middle to a corner as RB_CalcAutoSprite has it), drawn with the translucent surfaces.

*Fog volumes.* The BSP's fogs lump names a shader (its `fogparms ( r g b ) distance-to-opaque`), a
brush and the side whose plane is the fog's surface; a face's `effect` is its fog. `fogDefs` puts each
fog's colour, distance and surface plane together, and every opaque face in a fog is blended towards
its colour by `R_FogFactor`: s is the point's depth along the view over the distance to opaque, t how
much of the sight line is in the fog (from outside, the point's depth under the surface over its depth
and the eye's height together; from inside, all of it for a point under the surface), the share s
scaled by t, and the fog table's square root of it (`fogST`, `fogFactor`). The WebGL world shader does
it per pixel (the groups are split by fog too); the software painter draws each fogged face once more
(`fogFace`) with s and t where the lightmap coordinates go and blends the pixels that face left on top.
A fog surface without stages of its own (`fog_intel`) is not drawn; it was a checkerboard before.
Models are fogged too: a fog's bounds come from its brush's six axial sides (`R_LoadFogs`), and an
opaque MD3 whose frame's sphere reaches into them (`entityFog`, `R_ComputeFogNum`) is fogged by the same
s and t, per pixel in the WebGL model shader; the software painter fades the whole model toward the fog's
colour by the fog at its origin. The view weapon and the powerup shells are not fogged.

*The rail and the lightning* are the renderer's own surfaces (tr_surface.c), drawn as quads through
`drawMark`. A rail shot (effect 4) is `CG_RailTrail` with `cg_oldRail 1`: nudged 8 units down, for
`cg_railTrailTime` (400 ms) fading to nothing, a core (`RB_SurfaceRailCore`: 6 either side of the line,
turned to the eye, `railcorethin_mono` scrolling) and rings (`DoRailDiscs`: a disc every 32 units but
the last, its corners 4 out at 45 + 90 i degrees around the line, `raildisc_mono2` turning 30 degrees a
second), in the shooter's `color1` times 0.75 (`ents.color1`, the effect's `n`; `colorFromString` is
`CG_ColorFromString`: 1 blue, 2 green, 4 red summed, anything out of 1 to 7 white). The bots have no
colour in `bots.txt`, so `G_AddBot`'s default 4, red, as the client's own cvar; the player picks theirs on
the page (*Rail*, `set_player_color`). The slug's energy mark takes the same colour (effect 16, `n` 64 plus
it). Where the slug stops on a wall `CG_MissileHitWall` also adds `ringFlashModel` (`ring02.md3`) for 600 ms,
its first axis the wall's normal, turned about it at random, in `railExplosion`'s two blended stages: `animmap 5`
over `ring02_1` to `_4` and black, the first fading out on an inverse sawtooth as the second, a picture ahead,
fades in (`ringFlash`, `ringStages`; the painters' `drawMd3` take the stage's alpha as `opts.alpha`, modulating
the picture's), and plays `sfx_plasmaexp` there. A bullet's or a pellet's hit on a wall (effects 1 and 11)
is the same flash with `bulletFlashModel` (`bullet.md3`) in `bulletExplosion`'s two added stages over
`bullet1` to `3` (`bulletStages`, the brightness as `opts.tint`), and a machinegun bullet's ricochets (`ric1`
to `3`, from `fire_bullets`); the lightning's hit leaves its mark alone, and a jump pad puffs one smoke cloud
of 32 at the jumper that does not grow (`EV_JUMP_PAD`, effect 14). The rockets', grenades' and BFG's
explosions (effects 2, 9, 8) are `CG_MakeExplosion`'s sprites 16 units out along the wall's normal, growing
from 30 to 72 (`CG_AddSpriteExplosion`) in their shader's two added stages (`rocketExplosion` over `rlboom`
at eight a second for a second, `grenadeExplosion` over `glboom` at five for 0.6 s; `spriteExplosion`,
`EXPLOSIONS`), a bleeding hit (effect 3) `CG_Bleed`'s blood sprite of 24 for half a second, a teleport (effect 5)
`CG_SpawnEffect`'s `telep.md3` 24 under the spot, added and fading in half a second; nothing throws
particles (Quake III's effects are sprites and models). A gib in flight trails blood (`CG_BloodTrail`,
`bloodTrail`): a `blood_spurt` puff every 150 ms along its way, 20 growing to 36 and falling 40 units as
it fades over two seconds, none once it lies still. The sprites turn as `RB_SurfaceSprite` turns them (`drawSprite`'s
rotation): each puff, explosion and blood sprite at a random angle, as `CG_SmokePuff`, `CG_MakeExplosion` and
`CG_Bleed` give them. The demo pak lacks `gfx/colors/black.tga`;
the painters draw it black. A lightning beam (effect 12, a
tic long) is `RB_SurfaceLightningBolt`: four ribbons 8 either side, the first facing the eye, each turned
45 degrees about the line, each in `lightningBolt`'s two stages (scrolling at 5 and 7.2, the second
mirrored, pulsing at 7.1 and 8.1 a second). Where the beam stopped short of its 768 units (the trace's
fraction under 1) `CG_LightningBolt` adds its impact flare, `lightningExplosionModel` (`crackle.md3`), 16
units back along the beam, turned at random every frame and added (`boltImpact`). The player's own beam
goes where the view looks this frame, as `CG_LightningBolt` takes the predicted view's angles: from 14 units
ahead of the eye, traced 768 units through the world's brushes and patches by `Bsp.traceLine` (`CM_BoxTrace`
with no box, `SURFACE_CLIP_EPSILON` short), stopped short where the tic's shot hit a body while the aim stays
within 6 degrees of it (`followBolt`; `state.selfId` is the player's entity). A bot's beam goes with the bot
between tics, as `CG_LightningBolt` draws another player's from its `lerpOrigin`: from 26 up and 14 along
the shot from where the bot is painted this frame, in its tic's shot's direction (the tic keeps the aim, the
lerped angles are the lagging view), traced the same way and stopped at the tic's hit (`followOtherBolt`).
`drawRail`, `drawBolt`, `boltImpact`, `followBolt` and `followOtherBolt` in `src/scene.js`.

*Shadows* are `CG_PlayerShadow`'s blobs (`cg_shadows 1`): for every player model in the frame and for
the player itself, `floorUnderBox` finds the floor within 128 units as `CG_PlayerShadow`'s 30-unit box
trace does, the highest under the footprint: nine points of the box (the middle, the corners, the sides'
middles) each stepped down through the brushes by `floorBelow` (`Bsp.pointContents`, solid and player
clip), one inside a wall left out; and `drawShadows` lays the 24-unit `markShadow` there
through `impactMark`, turned with the legs, subtracted with 1 - the height's fraction (darker the
nearer), into a list of this frame only rather than the 10-second marks.

*Powerups* are drawn as cgame draws them. The frame's EF bits for a player model come from the bot's
`*_finished` columns (256 invisible, 512 quad, 1024 regeneration, 2048 haste, 4096 battle suit) and
the gun's from our own timers. `drawMd3Powered` is `CG_AddRefEntityWithPowerups` for each part of
a player and `CG_AddWeaponWithPowerups` for a gun: an invisible one is only the
`powerups/invisibility` shell; else the model, then `powerups/quad`, `powerups/regen` for a tenth of
each second (not on a gun) and `powerups/battleSuit` over it (`quadWeapon`, `battleWeapon` on a gun).
A red team player's quad is `redQuadShader`, registered as `powerups/blueflag` (whose map is red),
told by the red skin. The flight's loop (`sound/items/flight.wav`) plays in `src/main.js` while the
tic says our flight runs.
A shell is the model drawn again, additive and full bright, through `shellMesh`: each vertex moved
out along its normal by the shader's `deformVertexes wave` (3 units for the quad on a body, 0.5 on
a gun), its texture coordinates the eye reflected in it (`tcGen environment` in the model's frame)
through the stage's turb, rotate and scroll. The haste's smoke is `CG_HasteTrail`: a runner
(`LEGS_RUN`, `LEGS_BACK`) drops a `smokepuff3` puff 16 under its origin every 100 ms, growing from 8
to 16 as it fades over half a second; ours too, running on the ground.

*Portals.* q3dm7's teleporter frame holds a `portal` shader face; a `misc_portal_surface` next to it
targets a `misc_portal_camera`, which looks at its own target and is rolled by its "roll". The page
reads them from the map's entities at load (`findPortals`: the face's plane by `PlaneFromPoints`, the
camera's axes as cgame and `R_GetPortalOrientations` build them, forward and left negated, then
rolled). Each frame with a portal face on screen and the eye within the 256 units its `alphaGen portal`
stage needs, `portalView` carries the viewer's axes from the surface's frame to the camera's
(`R_MirrorVector`) and `main.js` asks `FRAME_PORTAL` (sql/render.sql) for what the camera sees: the
world faces of the camera's PVS (kept in `PORTAL_FACES`, marked once, apart from the eye's
`VIS_FACES`) through its frustum and the models in it, rows as `FRAME_ALL`'s (3 to 4 ms). `drawScene`
paints that view first, off screen (a framebuffer texture in WebGL, a copy of the frame in the software
painter), then the main view, where the portal's faces show the off-screen pixels at their own screen
places, darkened by the distance's fog, under the portal's own stages. The eye is `R_MirrorPoint`'s: its
offset from the surface (the entity's origin put on the face's plane) carried into the camera's frame, so
it stands behind the camera as far as the viewer stands before the portal, and what lies behind the
camera's plane is cut off (the portal plane, the camera's looking direction through it), as for mirrors
below. The camera turns about its forward axis as `R_GetPortalOrientations` turns it (`cameraRoll`, by the
game time): it sways 4 degrees either side of its roll (`sin(ms × 0.003)`), turns at 25 or 75 degrees a
second with spawnflags 1 or 2, and holds its roll with 4 ("noswing"); the roll is kept as the byte
`locateCamera` sends.

*Mirrors.* A `misc_portal_surface` with no target is a mirror (OpenArena's oa_dm1 has one on a wall, oa_dm2
mirror floors). Each portal face belongs to the surface entity within 64 units of its plane, the nearest
when several are. `mirrorView` reflects the eye and its axes in the plane (`R_MirrorPoint`,
`R_MirrorVector` with the camera's forward the surface's negated); the reflected frame is inside out,
which neither painter takes, so its left axis is turned back and the picture is read right to left where
the mirror's faces show it. `FRAME_PORTAL` takes the PVS from the surface entity (`pvsOrigin`) and the
mirror's plane: it leaves out the faces wholly behind it and the models whose origin is, and in a mirror
it draws the player's own body (`RF_THIRD_PERSON`, drawn only in mirror views). What straddles the plane
is cut at it: per pixel in the WebGL painter (`uClip`, the clip plane Quake III sets), by `clipFace` in the
software one. A portal shader's `alphaGen portal` range (`look.portalRange`) sets how far its view fades
(none, as OpenArena's mirrors have: never). One portal or mirror is seen through a frame, the nearest on
screen.

*Dynamic lights* are `trap_R_AddLightToScene`'s, gathered each frame by `sceneLights` from what the
frame already has: a rocket (effects 16) or a BFG ball (64) in flight at 200, a rocket's or a grenade's
explosion at 300 (full for the first half of its sprite's life, then fading to nothing), a player
model carrying the quad (`frame_all` sets `EF_QUAD`, 512, from `quad_finished`) and the player with it
at 200 to 231 in blue, and the player's muzzle flash for its tenth of a second at 300 to 331 in the
weapon's `flashDlightColor`, a bot's too, at its gun's `tag_flash` (`gunFlashOrigin`: the legs' `tag_torso`, the
torso's `tag_weapon` and the gun's tag at their frames of the moment, as `drawPlayer` places them), while `firing` says its
torso's attack animation restarted under a tenth of a second ago (`drawPlayer` then also draws the
gun's `_flash` model on its `tag_flash`, as `CG_AddPlayerWeapon` does); the 32 nearest the eye are kept
(`MAX_DLIGHTS`). The lights come from the frame's entities, and `frame_all` sends the missiles and the
players up to a light's reach, 300 units, outside the frustum, so a rocket behind the eye lights the
walls ahead as the snapshot's entities do in Quake III. The world is lit as
`ProjectDlightTexture` lights it: the light's offset in the surface's plane looks up the 16-texel
dlight image (4000 / d² of 255 for d texels from the middle, nothing under 75; the image spans half the
radius each way, so it is full within a quarter of the radius and out past 0.46 of it), times full up
to half the radius off the plane and down to nothing at the radius, and the surface becomes
`dst × (1 + light)` (`GLS_SRCBLEND_DST_COLOR GLS_DSTBLEND_ONE`): it brightens what the lightmap left
and does not light black. The WebGL world shader does it per pixel for the opaque surfaces, with the
normal from the derivatives of the world position; the software painter draws each lit planar face
again after it (`dlightFace`), the light's in-plane offset in the lightmap coordinates' place so the
span loop interpolates it with the perspective, and brightens the pixels the face left on top; a patch or
a mesh that a light's box reaches gets the same pass triangle by triangle, each on its own plane
(`dlightPoly`, which gives the lightmap coordinates it borrowed back to the triangles sharing them). Models,
brass and the view weapon get `R_SetupEntityLighting`'s share in `litByDlights`: 16 r² / d² of the
light's colour more directed light, from the light's side.

*The zoom* is the client's too (`CG_CalcFov`): Z or the right mouse button holds it, `zoomedFov`
eases the field of view to 22.5 degrees in 150 ms and back as fast on release, the mouse slows to
`fov_y / 75` of its speed while zoomed (`cg.zoomSensitivity`), and the gun is put away past half-way
(drawn with the zoomed view it would fill the screen). `frame_all`'s last optional parameter is the
field of view, so the frustum test and the SQL projection use it.

The page calls it before the frame query and passes the resulting eye and angles to `frame_all`, so
the faces are culled for the view that is painted; the dead (rolled 40 degrees) and the intermission
camera are left alone.

**Software** (`src/renderer.js`): a 32-bit ABGR framebuffer and a float z-buffer. Faces are
transformed, clipped against the near plane, and scan-converted into spans that interpolate 1/z, s/z
and t/z and divide every 16 pixels (perspective-correct). The texel is multiplied by the lightmap
texel (the 128×128 pages with the overbright shift of ×2 to ×4 and a hue-preserving clamp) and
written where z passes. Each polygon picks a mip level from its screen-space texel density. Sky faces
only write a mask; `skySpans` then fills them by the ray direction per pixel through the sky
shader's cloud layers. Alpha and additive surfaces are collected and drawn after the opaque ones,
back to front. MD3 triangles are lit from the light grid sample at the entity's origin (ambient +
directed × normal) and drawn through the same span code. Particles are points with depth.

**WebGL 2** (`src/renderer-gl.js`): the world's vertices go into one static buffer at `setResources`;
each frame builds an index buffer from the face list grouped by shader and lightmap page and draws
each group with the `WORLD` program (texture × lightmap page, or the shader's stages one by one, the sky
by pixel direction), the `MODEL` program for MD3s (light grid colour in
the vertex shader) and the `SPRITE` program. An MD3 surface's frames go to the card once, as the file has
them (8 bytes a vertex: three shorts of 1/64 unit and the normal's two angles in bytes), with its texture
coordinates and triangles (`mesh`); a draw points two sets of attributes at the two frames the animation
is between and the vertex shader lerps them and unpacks the normals (`RB_SurfaceMesh`'s
`LerpMeshVertexes`), so a model costs no upload and moves smoothly at any frame rate, where it stepped at
the animation's 15 or 20 frames a second. `animLerp` gives the pair (`CG_RunLerpFrame`) and `tagTransform`
lerps the tags the same way (`R_LerpTag`), so the torso rides the legs smoothly too. A player's three
parts are turned apart as `CG_PlayerAngles` turns them (`playerAngles` in `src/scene.js`): the head looks
exactly where the player does, the legs turn to the way it moves (22 or 45 degrees for the diagonals and
the sides, `movementDir`) and the torso a quarter of that, each swinging there at `cg_swingSpeed` and,
standing still, only once the head is 40 and 25 degrees off (`swingAngle`); the torso takes three quarters
of the pitch and the legs lean into the run. The swings are cosmetic state kept per player by the scene
(`FrameState.playerPose`), and the velocity is what the frames show: how far the player went since the
frame before. `drawPlayer` turns each part on its parent's tag (`mulAxis`). The same state holds each
part's frames as `CG_RunLerpFrame` keeps them (`runLerpFrame`): a change of animation lets the frame under
way finish, then goes from it to the new animation's first frame and on, so a player does not snap from
standing into a run; a hit (the health in the frame's row falling) twitches the torso 20 degrees for a
fifth of a second, one way and then the other (`CG_AddPainTwitch`); the muzzle's light is put where the
gun is drawn, by the same angles and frames. Only a powerup's
shell, whose vertices move every frame, is still built in JavaScript. The picture is the canvas's size on
the page in the display's own pixels (`fitCanvas`: a device pixel ratio of 2 and 2560 across at most; the
page's *WebGL* menu has half of that, 640×480 and 320×240), antialiased by the context's multisampling,
the textures filtered anisotropically where the browser has the extension. Its shape is the page's
*Screen* (`setAspect`: 4:3, 16:10, 16:9, 21:9): `viewcfg` takes the same shape, so the faces Firebird
selects are the wider frustum's, and `wideFov` widens `cg_fov` so that the view up and down stays that
of 4 by 3; the HUD's 640 by 480 is stretched over it, as Quake III stretches its own. On the full screen (the
Fullscreen API on the picture's wrapper: the page's button, Alt+Enter) the shape is the screen's own
(`screenShape`). It stays on WebGL 2, which
Chrome, Firefox, Edge and Safari all ship: the painter spends 2 ms a frame in JavaScript and about ten
draw calls on a view, so WebGPU, not yet on by default everywhere, would buy nothing the tic and the frame
query do not dwarf. The HUD, messages and the 2D pictures are drawn by a
software `Renderer` with `alpha: true` onto an overlay canvas on top, always Quake III's virtual screen of 640 by 480 scaled to the picture; `#screen` (2D) and `#glscreen`
(WebGL) are separate canvases because a canvas can hold only one kind of context.

---

## 10. Sound

`src/audio.js` turns `sound_events` rows into Web Audio buffer sources panned and attenuated from
the listener (the player's eye and yaw), keeps loops (the lightning gun's hum, the railgun's hum)
and ambient `target_speaker`s (the frame's kind-7 row says which are audible now), the movers' looping sounds
(a mover's `noise` key, InitMover's `s.loopSound`, `ents.loop_sound`, played from the middle of its brush as
`CG_SetEntitySoundPosition` places a brush's sound, and moved there every frame by the kind-11 rows as
`trap_S_UpdateEntityPosition` does: oa_shouse's bobbing fires), the missiles' flight sounds (`CG_Missile`'s
`missileSound`, the kind-12 rows: a loop starts with the missile, goes with it and stops when it is gone,
`setEntityLoops`; its pitch is OpenAL's doppler, `dopplerRate`, as ioquake3 sets it up: `s_doppler 1`, a doppler
factor of 1, a speed of sound of 9000 and the listener at rest, so a rocket coming at us plays × 1.11 and going
× 0.91, a plasma bolt × 1.29 and × 0.82; only the missiles pass a velocity), the guns' loops (`CG_AddPlayerWeapon`, `weaponLoop`: the gun's firing sound while the
trigger is held with ammunition, `EF_FIRING` in `player.weapon_sound`, else its ready sound; the lightning
gun's `fsthum` and `lg_hum`, the gauntlet's `fstrun`, the railgun's and the BFG's hums; the player's in the
ear, a bot's from it in the kind-12 rows, firing within a quarter second of its last shot), and plays music:
the map's track from the pak when it has one, otherwise a synthesised drone, or nothing. The
announcer ("fight!", "you have taken the lead", the frag limit) and the obituaries' sounds are plain
events. Every event is checked against the pak in the smoke test so a mistyped name is caught in CI.

---

## 11. The page and the loop

`src/main.js` boots in this order: start Firebird 6 in a Worker (`FirebirdBrowser` on firebird-wasm's
build without threads, `firebird-embedded-st`, which needs no cross-origin isolation; `scripts/build.mjs`
copies it and leaves `public/coi-serviceworker.js` out of the page unless `FB_THREADS=1` asks for the
threaded build, which needs the COOP/COEP headers), fetch `./pak/pak0.pk3` (or take the user's file), `inflateAll`, `createSchema` (the SQL files
are imported as text by esbuild), `loadResources`, make the renderer from the settings, `startMap`.

The loop (`frame`) runs on `requestAnimationFrame` with a 60 ms `setTimeout` fallback, at the
display's rate; the game runs at 20 Hz inside it. When a 50 ms tic is due (one or two at most, so a
slow machine plays in slow motion rather than stalling) it calls `q3_tic` with the input (`readInput`:
WASD or arrows, mouse look with pointer lock on the `#screen-wrap`, Ctrl or click fires, Space jumps,
C crouches, Z or the right button zooms, Shift walks, 1–9 weapons, `/` or the wheel cycles, Enter or H uses the holdable, Tab shows the
scoreboard, G gives everything, P pauses; touch: the left half moves, the right half looks, a tap
fires) and keeps the previous tic's row and poses. Those keys are the ones bound at first: `src/binds.js` is
Quake III's `bind` and its Controls menu. Each of 29 actions (`+forward`, `+attack`, `weapon 5`, `+zoom`,
`messagemode` …) has its keys, a key does one thing, and the mouse's buttons and the wheel are keys as there
(`Mouse0`, `WheelDown`); `main.js` turns a key that goes down into its action (`actionDown`, `actionUp`) and
`readInput` asks for actions, not keys. The page's *Keys* panel lists them: a click on one and the next key,
button or turn of the wheel is bound to it, leaving whatever it did before; an action that has two keys starts
again with the new one alone, as the menu's two columns do; Escape leaves it, Backspace takes its keys off,
*Defaults* puts all back. What was changed is kept in the settings (`savedBinds`). Every frame, ticked or not, sits a fraction
`alpha` of the way into the current tic, and is painted the way the original's client paints:

- *Your own eye is predicted* (`CG_PredictPlayerState`). Quake III re-runs the player's move on the
  client; here the move is SQL, so `viewRow` extrapolates instead: the last tic's displacement
  (divided by the tics it covered) carried on for `alpha` of the next, at half strength on the
  ground with no move key down (friction is stopping you, and an overshoot that snaps back looks
  worse than a little lag), vertically only when both tics were in the air (a landing would sink
  the eye into the floor). The mouse's and the turn keys' pending deltas are applied to the angles.
  Nothing is predicted when dead or with the page's *Predict* box unticked.
- `frame_all` is called with that view (its `vx … vpitch` parameters override the player's eye in
  `view_setup`, so the face list is culled for the view actually painted). `view_setup` traces a
  ±8-unit box from the player's real eye to the predicted one, so a prediction that runs past a wall
  stops short of it, and the frame returns the eye it used as a row of kind 10, which the page
  then paints from.
- *Everything else is interpolated* (`CG_CalcEntityLerpPositions`): `interpolateFrame` moves the
  entities, the brush models' origins and their angles back toward the previous tic's poses by
  `1 − alpha`, snapping instead when something jumped more than 200 units (a teleport); the clock
  is interpolated the same way.

When the eye drops or rises 14 units for a crouch, the page spreads the step over 100 ms
(`CG_OffsetFirstPersonView`'s `DUCK_TIME`). So the look has no latency, your own motion about none (it is the last tic's motion carried on),
and the others are one tic (50 ms) behind, as in the original. The rows then go to
`scene.js` and `audio.js`; on ticked frames the loop also refreshes the scoreboard and, while the
waypoint graph is incomplete, runs `buildWaypoints`. `document.hidden` pauses it. The stats line
shows frames and tics per second separately.

*Demos* (`sql/demo.sql`, Quake III's `record` and `demo`). Quake III's demo file is the stream of snapshots the
client got from the server, the gamestate first; playback feeds them to cgame with no server running. Here a
snapshot is rows. *Record* (`demo_record_start`) makes a `demos` row and sets `game.demo_rec`; from then on `q3_tic`
ends by writing its own returned row into `demo_frames` (the playerState and the rest the page reads, with the one
followed and the eye's height for `view_setup`) and calling `demo_snap`, which writes into `demo_ents` the
entities whose state changed since the last snapshot (70 columns of `ents`, the entityState: origin, angles,
velocity, model, frame, the player model, skin, animations and their times, the powerups' ends, the leaf and
clusters, health, frags; compared with `demo_last`, the previous snapshot as the client holds it, as
`MSG_WriteDeltaEntity` deltas against it; a removed one gets a `gone` row), and the tic's sounds, effects and
console lines into `demo_sounds`, `demo_fx` and `demo_msgs`. The first snapshot has every entity (the baselines);
on q3dm1 with three bots the rest average three, and a snapshot costs about 2 ms (on q3dm7's 170 entities too).
*Stop*, or a new map (`init_map`), ends it. *Demos…* plays one: the page loads its arena (`startMap`), then
`demo_play_start` empties `ents` and the console and points `player.ent_id` at the recorder's entity, and the
loop calls `demo_play(tics)` instead of `q3_tic`: every snapshot up to `tics` past the one shown is applied (the
changed entities `MERGE`d back into `ents`, the gone deleted, the sounds, effects and lines inserted again under
new ids, the clock and the eye set as recorded), and the last one's frame row comes back as `q3_tic` would
return it. `frame_all`, the painters, the HUD and the sound play it as they play the game; `viewRow`
interpolates the recorded view between two snapshots and the mouse moves nothing (cgame's playback is the same,
`CG_InterpolatePlayerState`). Past the last snapshot the row says `exit_kind` 3 and the arena starts again. While a demo plays, P pauses it, the
speed menu plays it at ¼× to 4× (`timescale`: the loop's tic interval divided by it, up to eight tics a call), and the
slider, ← and → (5 s back or on) seek: `demo_seek(n)` puts the tables as the snapshot before `n` left them in one
statement (each entity's last row up to there, by the `demo_ents (demo_id, id, n)` index, those gone left out, the
console's last lines), and the next `demo_play(1)` shows `n` itself; a seek takes about 30 ms. Since
the snapshots are whole (every entity, the player too), a demo can be watched from anywhere: the bar's
*Camera* (or jump while a demo plays; fire gives the player's eyes back) starts a free camera at the eye,
flown every frame by the move keys, jump and crouch, and the mouse (`flyCamera`: 400 units a second, the
way traced through the world so that it stops at the walls). The frame is asked from where it is with
`frame_all`'s mode 2, which makes `view_setup` take the eye as given (no trace from the player's, no roll
of the dead) and lets the player's own body through, which its alpha otherwise hides. *Save
demo* writes the newest demo's rows to a JSON file, *Load demo* reads one back under a new id and plays it
(`src/demo.js`; about 30 KB a second of play). `npm run test:demo` records six seconds of moving and firing with
three bots, plays them back and checks every snapshot gives what was painted: the row, the models and poses in
view, the sounds, the effects; and the same after a save and a load.

*Save games* (`sql/save.sql`, `src/save.js`; Quake III has none, its single player is a ladder of matches;
Quake II's game library wrote its edicts and clients to disk, and this is that). The game is the rows of the
tables play changes: `game`, `player`, `ents`, `messages`, `bot_avoid`, `bot_routes`, the waypoint graph
(`waypoints`, `wp_edges`, `wp_build`: a graph half built goes on building from where it was), `areas` and
`area_portals` (which doors are shut) and the bots' skills in `bot_defs`. *Save game* writes them as JSON with the
names of the map's brush models; *Load game* loads the save's arena fresh from the pak (`startMap`), replaces those
tables' rows with the saved ones (the brush model ids mapped by name: each load of a map numbers the world and its
`*1`, `*2` … anew, while the pak's models keep theirs), and `save_restored` sets the rest in order: the entity and
message sequences moved past the ids that came back, so the next rocket does not take a saved entity's id; the
caches of what is in view (`vis_faces`, `ents.vis_cl`) dropped; the fresh arena's sounds and effects gone; no
demo. The loop holds its tics while a save is written or read (`saving`). F5 saves into the browser's storage
and F9 loads that (Quake II's quick save and load). About 80 KB for q3dm1, 120 KB for q3dm7 with its graph half
built; a load takes 70 ms after the arena's. `npm run test:save` saves q3dm1, q3dm7 or q3dm17 in a fight with
missiles in flight, plays on, loads it on a fresh arena and checks every table, the frame in view and the scores
are as saved, then plays on with new entities past the saved ids.

Settings (map, bots, skill, frag limit, time limit, rotation, detail 640×480 / 320×240 / 160×120,
brightness, renderer fast / sql / gl, prediction, sound and music volumes) persist in `localStorage`.
During the intermission the HUD draws only the scoreboard, the console lines and "fire for" the next
arena (`CG_DrawIntermission`); otherwise a time limit adds the minutes left under the scores, red in
the last one. The SQL console runs any statement against
the live database (`Ctrl+Enter`) and has preset buttons: player, scoreboard, bots, items, movers,
entities, waypoints, bot routes, the frame queries, give all, add Visor, one-hit bots, god, console.

---

## 12. Testing, benchmarking, deploying

All scripts run against the real WASM engine in Node (`firebird-wasm`'s `DirectTransport`), so what
passes in Node is what runs in the browser.

| Command | What it does |
| --- | --- |
| `npm run fetch-pak` | downloads the demo and extracts `public/pak/pak0.pk3` |
| `npm run check` | compiles every SQL file into a fresh engine, reports the first error with Firebird's message |
| `npm test` | `sql-smoke.mjs q3dm1`: loads the map, walks, crouches (and stays down under a bot standing on its head), turns, jumps, lands, takes a jump pad, fires every weapon, checks the frame queries, the effects and that every queued sound exists in the pak |
| `npm run test:dm7`, `test:dm17` | the smoke test on the other arenas (q3dm17 for the pads) |
| `npm run test:bots` | `bots-test.mjs`: four bots join, see, fire, die, respawn, pick up a weapon, a bot hunts the player from the farthest spawn over the graph, a minute of play scores frags and strands nobody |
| `npm run test:bots:dm17` | the same on q3dm17, plus: the bots take the jump pads |
| `npm run test:chat` | `chat-test.mjs`: 25 lines embedded beforehand are understood by meaning, and in a team game the bots follow, camp, fetch, stand down and hunt as told |
| `npm run test:llm` | `llm-test.mjs`: a bot led by a language model (Claude, an open model on the player's server, a small one in the browser), a local server standing in for the APIs and the small model's answers given: the situation SQL writes, the request sent, each answer carried out, its memory in the database (decisions and what followed, the arena's totals, notes) out to storage and back, a refusal, a limit, a wrong key |
| `npm run test:rl` | `rl-test.mjs`: the Q-learning step, the table's rule, the network's pass in SQL against JavaScript's, two bots learning as they fight |
| `npm run test:demo` | `demo-test.mjs`: a demo recorded on q3dm1 and played back gives every snapshot as it was painted, saved to JSON and loaded back too |
| `npm run test:save` | `save-test.mjs`: a game saved in a fight, played on, loaded on a fresh arena is back as saved, row for row, and plays on |
| `npm run test:bots:dm7` | the same on q3dm7, plus: a bot after an item under the floor plate presses the button that opens it |
| `npm run test:view` | `view-test.mjs`: the first-person view's kicks, dips, lean and bob from synthetic tic rows, no engine |
| `npm run test:pmove` | `pmove-test.mjs`: the player's movement beside a reference of Quake III's `bg_pmove.c` at 8 ms, on q3dm17's open floor |
| `npm run bench`, `bench:tic`, `bench:raster` | tic and frame timings, the software painter's time per frame |
| `npm run screenshots` | headless PNGs of q3dm1 (`--at=x,y,z,yaw`, `--bright`, `--look=bot`, `--size`, `--bots`, `--sql`) into `docs/` |
| `npm run inspect` | dumps what is in the pak |
| `npm run build` | esbuild → `dist/`; `--serve [--coi]` serves it (`PORT=8085` when 8080 is busy) |

Browser verification: the Claude desktop app's built-in browser pane cannot start Firebird WASM (it
hangs at "Starting Firebird 6"), so use a real Chrome against `npm run serve -- --coi`; a background
tab throttles timers, so run big SQL through the page's console there.

`.github/workflows/pages.yml` runs on every push to `main`: `npm ci`, the pak from the Actions cache
(fetched when missing), `check`, the three smoke tests, both bots tests, the screenshots, the build,
and deploys `dist/` to GitHub Pages. Deploys take about four minutes; `gh run watch` follows one.

Commits are made as the repository's owner (`git -c user.name=mariuz -c user.email=…`) with the
`Co-Authored-By` trailer for the agent.

---

## 13. Performance

Measured in Node on the author's machine (the browser's Worker is within 20 percent):

| What | Cost |
| --- | --- |
| `loadMap` q3dm1 (tables + `init_map`) | 1.3 s |
| `q3_tic`, three bots | 6 ms mean, 10 ms p90 |
| one bot think | 5 to 9 ms (four to six traces) |
| `frame_all` | 3 ms median |
| software paint at 320×240 | 14 ms |
| WebGL paint | 1 ms |
| a world trace | 0.3 to 1 ms |
| `wp_route` | 1 to 4 ms |
| waypoint grid scan / edges | 3–7 s / 2–6 s, spread over frames |

The painter runs at the display's rate with the frame query (3 to 8 ms in the Worker) and the paint
per frame, and the tic on top every third frame or so: about 60 fps with WebGL and 30 to 40 with the
software painter at 320×240 on a 2020s laptop, where before interpolation every frame carried a tic.

---

## 14. Firebird PSQL: the rules learnt the hard way

The README's "Firebird lessons" has the ones about cost. The ones about getting a procedure to
compile and do what it says:

- Reserved words that bit: `OVER`, `COUNT`, `WAIT`, `RANDOM`, `TIME`, `VALUE`; local variables are
  named `wait_`, `random_`, `time_`, `match_done`, `by_`.
- `FIRST 1 SKIP (:k)`: the parameter needs parentheses.
- Inside any query in a procedure body, a local variable must be written with a colon (`:x`);
  outside queries (assignments, `IF`, function arguments in plain expressions) without. "Column
  unknown EX" means a bare local inside a `SELECT`, `INSERT … VALUES` or `WHERE`.
- A function used in a `WHERE` can be evaluated three times per row; compute once into a variable.
- Procedures with outputs are called with `EXECUTE PROCEDURE … RETURNING_VALUES a, b` from PSQL and
  `SELECT … FROM proc(...)` from SQL; functions are called as expressions, never with `EXECUTE`.
- A function or procedure must exist before anything that references it compiles; forward-declare
  with an empty body and `CREATE OR ALTER` the real one later.
- `CASE`/`IIF` over string literals of different lengths pads the shorter ones with spaces; wrap in
  `TRIM()`.
- A function may run DML (`wp_route` deletes and inserts into its temporary table); keep such
  functions out of `WHERE` clauses.
- Global temporary tables `ON COMMIT DELETE ROWS` are empty at the start of every statement the page
  sends (each is its own transaction), which is exactly right for a scratch frontier and exactly wrong
  for anything that must survive to the next statement.
- Updating rows of the table a `FOR SELECT` is iterating is fine (`wp_link_chunk` marks nodes as it
  goes).
- A loop that steps a coordinate must be shown to make progress: `gz = MINVALUE(fl - 8, gz - 32)`
  exists because a settled box could sit above the probe height and the scan spun forever, hanging
  every test with no output.
- Return a sentinel rather than `NULL` when the caller must tell "nothing there" from "the start was
  inside something" (`wp_drop` returns −99999 for a probe inside a solid, so the column scan can go on
  below it).
