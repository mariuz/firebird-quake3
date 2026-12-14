# Roadmap: what Quake III Arena has that this port does not

A comparison of the port against the real engine (ioquake3's `code/` tree: `qcommon`, `server`,
`client`, `renderergl1`, `game`, `cgame`, `ui`, `botlib`), ordered by what a player feels first. Each
item says where it would go. "Done" items are listed at the end so the picture is complete.
[ARCHITECTURE.md](ARCHITECTURE.md) explains how the existing parts work.

The port is a from-scratch reimplementation of the game in PSQL plus two painters, one of them a
port of the renderer's approach; it is not the Quake III source compiled to anything. Nothing below
is a bug report; it is the gap between a 20 Hz SQL deathmatch and the 1999 game.

## 1. What you feel while playing

Nothing left in this section: the frames between tics with the predicted player, crouching, the time
limit with the intermission and the rotation, the view's kicks, the zoom, the weapon switch, the bots'
chat, the rewards and the countdown, and spectating are all in (see §8). What is left starts with §3.

## 2. Movement and physics

Nothing left here either: the movement matches `bg_pmove.c` (substeps, slopes, landings, the knock's
time without friction), turning movers carry their riders, and the bots rocket-jump (see §8). Quake III
has no ladders.

## 3. The game: `game/` and `cgame/`

| Gap | Notes |
| --- | --- |
| **Gametypes** | free-for-all, tournament, team deathmatch and capture the flag (see §8). The team overlay is drawn in the corner the page's *Team overlay* names (`cg_drawTeamOverlay`'s 1, 2 and 3; the upper right unless told, where Quake III has it off until asked for). Of capture the flag: of the bots' flag orders (`BotCTFOrders`'s shares are here, see §8; the team is taken by the graph's way to its base, as `BotSortTeamMatesByBaseTravelTime` takes it by the travel time) the teammates' own wishes (`BotSortTeamMatesByTaskPreference`: "I want to defend"), and a leader: every team's bots order themselves, whoever leads, and the bots are not told aloud (the player is); the defence bonuses ask a line of sight where Quake III asks the PVS. A line to the team alone is typed with Y (`messagemode2`, `say_team`: the speaker in brackets and where it is, heard by the team's bots only), but it is not drawn in another colour, the console having one. The demo's pak has no capture the flag arena, the full game's has; eight of OpenArena's are hosted. A living teammate has the friend marker over its head (`cg_drawFriend`, always on here; the shader is `sprites/foe`, which the demo's pak has) |
| **`misc_model`** | skipped at spawn (q3map bakes the demo's into the BSP); the portal entities are read by the page from the map's entities, not spawned |
| **`target_laser`** | not spawned (none in the demo maps nor the hosted arenas); `shooter_*` and `target_push` are here (OpenArena's oa_dm2 fires its shooters) |
| **Grappling hook** | not in Quake III's arenas; nothing to do |
| **Holdables** | medkit and the personal teleporter are picked up and used; the teleporter's destination is a random spawn, as in the game |
| **Powerups** | quad, haste, invisibility, regeneration, battle suit, flight are here, for the bots too but flight (they would float off); the powerups' sounds are the regeneration's pulse, the flight's loop, the quad's fire, the battle suit's hit and the last five seconds' ticks (the flight is the only powerup with a loop: `CG_PlayerPowerups`). The dead drop the gun in hand and their powerups (`toss_client_items`) |
| **Corpses** | the body is a separate entity from the moment of death (Quake III keeps the dead player itself until the respawn copies it into the queue); the dead player's eye follows it every tic, so the two differ only within a tic. Gibs leave blood on the walls; a bleeding player does not (`CG_Bleed` leaves no mark either); the gibs trail blood puffs in the air (`CG_BloodTrail`) |
| **Persistent stats** | the match's stats are shown at the intermission, and the career's six award counts are kept in the browser's storage as `UI_LogAwardData` logs them and shown as a line of text by the page's controls (see §8); the single-player menu's row of medal pictures is not, there being no menu; kills per weapon are a later games' screen, not Quake III's |

## 4. The renderer

The WebGL painter is a port of the renderer's approach, not of `tr_*`; the software one is a 1996-style
rasteriser. Shader features are reduced to a "look" per surface (`src/shader.js`). Missing, roughly in
the order a player notices them on the demo maps:

| Gap | Quake III | Where |
| --- | --- | --- |
| **Dynamic lights, the rest** | 32 lights and those from outside the frustum (up to 300 units) are here; a light out of the PVS lighting what is in view (Quake III takes the snapshot's entities, the PVS's); the software painter lights models only in brightness (faces, patches and meshes triangle by triangle get the light's pass) | `scene.js` `sceneLights`, `renderer.js` `dlightFace`, `dlightPoly` |
| **Shader features** | `deformVertexes` bulge, normal and autosprite2's axis, `tcGen vector`; the WebGL painter draws every stage of a shader its look cannot hold (blend factors, `rgbGen` wave and const, `alphaGen` const, wave, portal and lightingSpecular, the tcMods in the script's order with `stretch` and `transform`), but not `tcMod entityTranslate`, and turb after the other tcMods; a model's shader is drawn by its stages too (see §8), with its `deformVertexes` wave and move and the entity's colour for `rgbGen entity` (the rail gun glows in its owner's `color1`, dimmed for the second and a half after a shot, another player's too), but no `alphaGen lightingSpecular`; the software painter draws one look (no shine, one picture a model surface); `sort` keys, `polygonOffset`, `entityMergable`, multiple lightmap styles; the chrome reflects by the face's normal, not the vertices' (the patches' vertex normals are blended from their control points', not `MakeMeshNormals`' from the grid) | `shader.js` and the painters |
| **Fog, the rest** | the WebGL painter fades translucent surfaces, stages, models, sprites, marks and beams in a fog as `adjustColorsForFog` does (the brass is fogged as any model); the software painter fogs a model by the fog at its origin only, a sprite or mark by the fog at its middle, and of the faces the opaque ones only | `scene.js` and the painters |
| **Portals and mirrors, the rest** | portals and mirrors are drawn as `R_MirrorViewBySurface` sets them up (`portalView`, `mirrorView`: the eye carried or reflected, the clip plane), one a frame (the nearest), the cameras swinging or rotating by their spawnflags (`cameraRoll`); a camera that is itself a mover, and a portal inside a portal's view | `scene.js` `portalView`, the painters' portal pass |
| **Flares** | `flare` shaders on lights (the BSP's type 4 surfaces) | off by default in Quake III 1.32 (`r_flares 0`), so not drawn here either |
| **Entity shadows, the rest** | the stencil shadows (`cg_shadows 2`) and the projected ones (3); the blob's floor is the 30-unit box's, sampled at nine points of it | `scene.js` `drawShadows` |
| **Curved surface LOD** | `r_lodCurveError` | the patches are tessellated once at level 4 |
| **Rail and lightning, the rest** | `cg_oldRail 0`'s spiral of rings (in `color2`; off by default, `cg_oldRail 1`, whose core and rings are drawn); the bots' beams go with the bots between tics in their tic's aim (`followOtherBolt`; the player's follows the view every frame: `followBolt`; both traced through the world, the impact flare, `crackle.md3`, drawn); the browser's trace sees the world, not the doors and players (the tic's hit stands in for those) | `scene.js` `drawRail`, `drawBolt` |
| **Texture quality** | `r_picmip` | the WebGL painter filters trilinearly with anisotropic filtering (8 at most, `r_ext_texture_filter_anisotropic`) at the display's own resolution, multisampled; the software one picks one mip per polygon |
| **Model animation** | `PM_SetMovementDir`'s direction from the keys; flip-flop and reversed animations | a player's parts turn apart, twitch when hit and lerp across a change of animation as in `cg_players.c` (see §8), but the way it moves is taken from the velocity the frames show; the software painter draws the nearer frame (the gun in the first-person view is carried between its hand's frames in both: `viewHandFrames`) |
| **Wide screens** | any shape of window | the WebGL painter's picture is 4:3, 16:10, 16:9 or 21:9 (the page's *Screen*), the vertical view of 4 by 3 kept (`wideFov`: Quake III keeps the horizontal one and cuts the top and bottom off), the HUD stretched as there; on the full screen (the page's button, Alt+Enter) it has the screen's own shape; the software painters are 4 by 3; typing to the bots leaves the full screen, the line to type on being the page's |
| **Cinematics** | RoQ videos on `videoMap` surfaces and the intro | none |
| **2D** | the full menu and HUD art (`gfx/2d/*`) with the `bigchars` font | the status bar, numbers, icons and the console font are drawn; menus are not |
| **r_speeds-style stats** | | the stats line shows tic, query, paint and particles |

## 5. Bots (`botlib/`, `ai_*.c`)

The port's bots are a deathmatch AI with a run-time waypoint graph; botlib compiles an AAS and runs
fuzzy logic from the botfiles. What that leaves out:

| Gap | Notes |
| --- | --- |
| **Air control, strafe-jumping** | the bots jump gaps (`wp_jump`, kind 5), jump down ledges, rocket-jump up to ledges (kind 4) and steer a straight-up pad's throw onto the ledges around it (kind 6), all steered in the air for the landing, as is every pad's throw; they never strafe-jump for speed (botlib's bots do not either) |
| **Item goals, the rest** | the long-term goal is botlib's (each bot's item weights from the pak, over the travel time, items it took timed); the travel time is the graph's way at run speed (the AAS's counts the movement's own speeds: swimming, jumps, waits for movers); an item the graph does not reach is no goal; an item another took is learned to be gone on seeing its place, as botlib does (`BotItemGoalInVisButNotVisible`); the nearby goals on the way (`BotNearbyGoal`) are botlib's but for a straight-line travel time |
| **Dodging** | grenades are avoided (160 units, `bot_avoid_grenade`), `BotAggression` decides retreat and chase (`bot_aggression`, `bot_retreat_goal`) and a bot that would retreat lets an enemy be that has not seen it (`BotFindEnemy`); no reaction to incoming rockets (botlib has none either, beyond the attack move's strafing), and the retreat's goal is an item in sight rather than the AAS long-term goal |
| **Fuzzy characteristics, the rest** | each character's reaction, aim (per gun), aim skill, alertness, turning (`VIEW_MAXCHANGE`, `VIEW_FACTOR`: the view lags the aim as `BotChangeViewAngles` turns it, and the shot goes where the view looks), attack skill, fire throttle, jumper and croucher are read (`bot_cv`); the camper takes it to the map's `info_camp` spots (`BotWantsToCamp`: q3dm7 has three); the easy fragger alone shoots at one who is typing; self-preservation and vengefulness are not used (nor are they by Quake III's own code); speed, hesitation and the search time stay the skill's |
| **Team play, the rest** | in team deathmatch the leader and its accompany orders are Quake III's (`bot_team_ai`, `bot_team_orders`, `bot_accompany`); the player types orders and questions (see §8: follow, camp, get, defend, kill, dismiss, where are you, what are you doing, who is the leader, I am the leader, I quit being it), but not botlib's others (patrol and its checkpoints, naming a teammate the leader, forming a subteam, the suicide), and there are no voice commands; the companion is guarded as Quake III's bots guard it (looked at on arrival, then about for enemies, crouching, backing off when it walks into the bot); capture the flag's orders are §3's |
| **AAS reachability kinds** | walk, step, jump down, jump across, rocket jump, pad, teleporter, elevator (a plat ridden up, waited for when it is not down), func_bobbing (waited for at the end of its swing, ridden to the other) are here; swim, ladder (n/a), grapple and BFG jump are not, nor a plat ridden down |
| **Graph quality** | every item of the demo's four arenas is on the graph from the spawns and back (the bots test checks it); the grid finds nodes where a column drops onto a floor, so thin walkways between columns and the insides of doorways can lack nodes (q3dm7 has unreachable corners, and a node on its floor plate whose way off sends a bot into a corner) |
| **Buttons, the rest** | a bot whose way is through a door a button opens presses the button, or shoots one that wants shooting, and comes back (`BotGetActivateGoal`, see §8); a door is only gone for when nothing else leads there, and a bot does not open one for someone else; no demo or hosted arena has a route through a door a shootable button opens (oa_dm2's is tested by sending a bot to it) |

## 6. Engine core (`qcommon/`, `server/`, `client/`)

| Gap | Notes |
| --- | --- |
| **Networking** | none, by design: one player, local bots. Snapshots, prediction, delta compression, the master server do not apply |
| **Console commands and cvars** | the SQL console replaces them; the keys are bound in the page's *Keys* panel (see §8), not by a `bind` typed; `cg_fov` and friends are settings in `localStorage` |
| **Demos, the rest** | recorded and played back, paused, seeked and slowed or sped up, and watched from a free camera (see §8; the camera does not fly while the demo is paused); the file is the tables' rows as JSON, not a `.dm_68` |
| **Light styles** | not in the demo maps |
| **File system** | the page stacks the demo's pak, the pk3s picked from disk and one hosted map pack (`PakSet`); the game searches every `pak*.pk3` in `baseq3` and a mod directory at once, and a picked pk3's models, sounds and bot files are not read again (its maps and shaders are) |
| **The menu** | the page's controls do this, the name, the model, the rail's colour and the keys among them (*Name*, *Model*: every player model of the pak with its own skins, *Rail*: `color1`, *Keys*: the Controls menu's actions); the menu's own screens and art are not drawn |
| **Sound** | OpenAL-style spatialisation, the muffle with the head under a liquid (a low-pass for the mixer's `inwater`), the movers', the missiles' and the guns' looping sounds, the missiles' doppler (OpenAL's, as ioquake3 sets it up) |

## 7. Performance and scale

| Gap | Notes |
| --- | --- |
| Frame rate | the painter runs at the display's rate since the interpolation; a frame is the frame query (3 to 8 ms) plus the paint, and the tic (6 ms) lands on every third frame. Batching `q3_tic` and `frame_all` into one procedure would save a round trip on those; the software painter at 640×480 is paint-bound |
| Bigger maps | OpenArena's and the Community Map-Pack's arenas (up to 11 000 faces, oa_thor; the hosted 41 up to 10 000) load in 1 to 13 s and play; their waypoint graphs take longer to build, and the hunt over them is tested on the demo's arenas only. The build's linking is most of it now (q3dm7: 6 s of scan, 27 of links): 6 000 walk tests, 2 800 of them stepped walks of up to 14 steps, three in four failing (mostly at the end, the target on another level), each step two box traces or more at 0.35 ms |
| Load time | 1.3 s for q3dm1, the pak's inflate and the JPEGs dominate in the browser; the waypoint graph is already spread over frames |
| Memory | the engine is `memory://`; nothing persists between page loads but the settings and a quick save (F5) |

## 8. Already there (for the record)

The WebGL picture at the display's resolution, antialiased and anisotropically filtered, at 4:3 or a wide
screen's shape; the models on the graphics card, lerped between the frames of their animation; a player's
legs, torso and head turning apart (`CG_PlayerAngles`: the legs to the way it moves, the torso pitching with
the aim, the lean of the run), the torso's twitch when hit (`CG_AddPainTwitch`), the frames kept from frame
to frame so that a change of animation is lerped too (`CG_RunLerpFrame`), the muzzle's light where the gun
is drawn. A demo watched from a free camera (jump takes it, fire gives the player's eyes back: flown with the
move keys and the mouse, stopped by the walls, the player seen from outside).

Collision against brushes and patch facets, brush models with their own leaf, rotated models;
`PM_GroundTrace`, slide and step moves, water, the open-ground movement matching `bg_pmove.c` at 8 ms
(friction, acceleration and gravity in six substeps a tic, the trapezoid gravity, `PM_CmdScale` with
the jump key, the knock's time without friction, `PM_CrashLand`'s landings, `PM_WalkMove` on a slope
at the full speed along it: `npm run test:pmove` checks it side by side; `SURF_SLICK` floors), movers
that push, crush and carry, a turning one (`func_rotating`, `func_pendulum`) carrying its riders round
its axis and turning their view with it (none in the demo's arenas; the test builds one), half damage
from your own rocket after its full knock (`G_Damage`: "so rocket jumping works"), the bots' rocket
jumps to ledges no walk reaches (`TRAVEL_ROCKETJUMP` edges, `BotCanAndWantsToRocketJump`, the jump
and the shot straight down, the flight steered with the air acceleration); team deathmatch (`GT_TEAM`:
`PickTeam`, the red and blue skins, no friendly fire, team scores through `AddScore`, the team's
fraglimit and tied time limit, "red leads" / "blue leads" / "teams are tied", the bots leaving
teammates alone and holding fire with one in the way, the HUD's two scores and the team scoreboard:
`npm run test:team`); capture the flag (`GT_CTF`, `sql/ctf.sql`, on eight of OpenArena's arenas with OpenArena's flags: the
flags at their bases and each team's spawn points, an enemy flag taken by touch and carried on the back with its glow, a capture
at one's own flag for a point and five frags, a carrier's death dropping the flag for 30 seconds, a teammate's touch sending
it home for a frag, a flag fallen into a `nodrop` volume or out of the world going home at once, `Team_FragBonuses`'s frags for
fragging a carrier, one that hurt our carrier, or anyone at our flag or by our carrier, the capture's assists, the team overlay in team games (`CG_DrawTeamOverlay`: each of the team's players with the place it is at, the nearest `target_location` in its PVS, its health and armour in the colour of how it fares, its gun and its powerups), the medals of a capture, an assist and a defence over the head and on the HUD with the announcer's "assist" and "defense" (OpenArena's pictures and voice), the capturelimit (the page's *Captures*), the announcer's team sounds, the flags' state beside
the HUD's scores, and bots ordered as `BotCTFOrders` orders them (who defends the base, who gets the flag and who goes with the carrier by how the two flags stand, the team's size and a strategy that may turn after four minutes without a capture; new orders three seconds after the flags change, the player told its part), that fetch the flag and bring it home, a carrier always retreating home as it fights: `npm run test:ctf`);
the tournament (`GT_TOURNAMENT`: two play and the rest wait as spectators in the
order they came, "waiting for players" and the countdown when both are there, wins and losses, the
loser to the back of the queue and the arena restarted for the next: `npm run test:tourney`); bots
joining and leaving mid-game (`addbot` at a skill and `kick` from the page's menus: `G_AddBot`,
`ClientDisconnect`, the goodbye of `BotChat_ExitGame`), talking to the bots (a *Say* line: orders to the team and
questions, matched to botlib's intents by meaning with EmbeddingGemma 2's embeddings, the cosine similarity a join
in SQL: `sql/chat.sql`, `npm run test:chat`) a bot led by a language model (Claude with the player's API key decides every five seconds
what the bot goes after, SQL writes the situation, carries out the answer and keeps the model's memory, its
decisions with what followed and its notes, as rows: `bot_llm_state`, `bot_llm_apply`,
`src/llm.js`, `npm run test:llm`; an open model on the player's own Ollama or LM Studio can take Claude's place,
and a small one in the browser is an experiment that chose no better than a fixed answer) key binding (the Controls menu's actions, each bound to keys, mouse buttons or the wheel in the page's *Keys* panel:
`src/binds.js`), the gun for the distance (what each gun does at each distance in a bot's hands, measured in self-play: `bot_wdps`,
`bot_pick_weapon`, the page's *Bot guns*; choosing by it played no better than botlib's favourite gun) and their learned fight moves (not Quake III's: six moves chosen by a
network trained offline from self-play with Double DQN and CQL, its forward pass in SQL or in LiteRT.js on the page (`src/litert.js`, `bot_nn_ask`, `bot_nn_answer`: the same moves, a way in for larger networks), or by a Q table learned in
SQL: `bot_rl_move`, `bot_nn_best`, the page's *Bot AI*, `npm run test:rl`), demos (`record`, `demo`: every snapshot kept as rows, the
entities delta-compressed against the last, played back into the tables the frame reads with the game not
running, saved to a file and loaded back, paused (P), seeked (a slider, ← and →: `demo_seek`) and played at ¼× to 4×
(`timescale`): `sql/demo.sql`, `npm run test:demo`), save games (Quake II's, which
Quake III dropped: the tables play changes to a file or the browser's storage, F5 and F9, and back on a fresh
arena: `sql/save.sql`, `npm run test:save`), the bots' activate goals (`BotGetActivateGoal`: a door
opened by a button or a trigger elsewhere is an edge of the graph marked with it, taken when nothing else leads
there; a bot at a shut one goes and presses the button, or waits in the trigger: q3dm7's red armour, rockets and
shells under the floor plate, `npm run test:bots:dm7`; a button with `health` is shot, not touched, as
`SP_func_button` and `G_Damage` have it, and a bot shoots one from where it sees it, the activate goal's `shoot`:
oa_dm2's, in `npm run test:maps`; a button the map marks `notbot` is left alone), swimming with its
bubbles (shots and rockets in water, `CG_BubbleTrail`), the view's wave and the muffled sound with the
head under (the demo's arenas have lava only, a registered pak's have water), crouching (`PM_CheckDuck`, the crouch animations, the
smoothed eye; the bots crouch in their fights, `BotAttackMove`'s `MOVE_CROUCH`); the first-person view's kick away from a hit, landing dips by the
fall, the run's lean and the step bob, the gun's sway; the zoom to 22.5 degrees with the slower mouse; the view's hand playing the switch and the attack from
the torso's frames (`CG_MapTorsoToWeaponFrame`), the bots' new gun coming up; the bots' chat from their own chat files (botlib's random strings, variables
and characteristics: level start and end, joining, deaths, kills, suicides, hits, idle talk; no synonyms,
no replies; typed for two seconds first, standing with the balloon up, as is the player's while typing); the rewards (excellent for two frags in 3 s, impressive for two rail hits in a
row, gauntlet with "humiliation" for both), their medals on the HUD and over the earner's head and the
match's medals at the end; the countdown before the match ("prepare to fight", three, two, one, "fight!"); spectating (leaving the
match and joining again, free flight, following a bot through its eyes); doors with auto triggers, plats, buttons, trains,
bobbing, pendulum, rotating, static, timers, speakers; jump pads (`AimAtTarget`), teleporters, hurt
and multiple triggers, `G_UseTargets` with delays and relays, `target_give/kill/print/teleporter/
remove_powerups/score`; every item of `bg_itemlist` with its respawn, armour at 66 percent, the five
powerups and two holdables; the nine weapons with Quake III's spreads, speeds, damages and fire
times; accuracy as `FireWeapon` and `LogAccuracyHit` count it and the postgame medals at the intermission (accuracy,
impressive, excellent, gauntlet, frags, perfect); damage, knockback, gibs, obituaries; the body queue (8 corpses, each lying until its owner respawns,
5 s more, then sinking into the floor); the player model animation system with
`animation.cfg`, tags and skins, and every MD3's levels of detail picked by screen size (`R_ComputeLOD`); the HUD, scoreboard, announcer, lead state; the frag and time
limits with the time warnings and sudden death, the intermission at the map's intermission point,
the map rotation; bots with
five skill levels, weapon choice, strafing, health runs, item pickup, and the waypoint graph with pad
and teleporter edges; the PVS, frustum and back-face culling in SQL for the view actually painted, the area portals (a shut
door hides the areas behind it: `CM_AdjustAreaPortalState`, the areamask), frames interpolated
between tics with live mouse look and the local player predicted (extrapolated, clamped by a trace);
the impact marks (`CG_ImpactMark`, `R_MarkFragments`: bullet holes, the
lightning gun's holes, burns, the plasma's and the rail's energy marks, gibs' blood, clipped to the world's faces and
fading after 10 s); the rockets' and grenades' smoke trails (`CG_RocketTrail`) and the machinegun's and shotgun's
brass (`CG_MachineGunEjectBrass`, `CG_ShotgunEjectBrass`) bouncing on the floor; the dynamic lights
(`R_AddLightToScene`: rockets and BFG balls in flight, rocket and grenade explosions, the quad's carriers, the
muzzle flash) on the world as `ProjectDlightTexture` lights it and on the models as `R_SetupEntityLighting` does;
the models' shaders stage by stage in the WebGL painter (78 of the demo's model surfaces name a script: the chrome under the armour's skin and over the health's cross and bubble, the plasma gun's glass, the lightning gun's glowing coil, a skin lit by the light grid with `rgbGen lightingDiffuse` and its glow added by a wave: Sarge's cigar, the stripes of the daemia and krusade skins);
the shader features the demo's arenas use most: `tcGen environment` (the chrome of `pewter_shiney` all over
q3dm17 and q3tourney2, under the pewter picture, and the lamps), `deformVertexes autoSprite` (the lamp flares)
and `deformVertexes wave` and `move` (the lava, the banners, the bobbing lamps); the fog volumes (the `fogs` lump
and `fogparms`: q3dm7's red pit and orange ground fog, q3tourney2's hell fogs) as `RB_CalcFogTexCoords` and
`R_FogFactor` have them; the portal (q3dm7's teleporter shows its camera's view, `R_MirrorViewBySurface`, fogged
over in 256 units by `alphaGen portal`); the blob shadow under every player and under the player itself
(`CG_PlayerShadow`, `cg_shadows 1`); the rail's core and rings (`cg_oldRail 1`) fading over 400 ms and the lightning
gun's four crossed ribbons; the powerups' shells on players and on our own gun (quad, regeneration, battle suit,
invisibility) and the haste's smoke;
lightmaps with the overbright
shift, the light grid for models, sky cloud layers, blend/add/filter surfaces, scroll/scale/turb
tcMods, animMap, two-sided surfaces; the software and WebGL painters; positional sound, loops,
speakers, music; touch controls; the SQL console.
