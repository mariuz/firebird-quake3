# Notes for the next agent

Quake III Arena simulated in Firebird 6 (WASM) and painted in the browser. Read
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) before touching the SQL; [docs/ROADMAP.md](docs/ROADMAP.md)
is the list of what is still missing against the real engine, in the order a player feels it. The
README is the public tour. Sibling projects by the same author: `../firebird-quake2`,
`../firebird-quake`, `../firebird-doom` (same architecture, each README links the next).

## The one rule

**Game logic goes in SQL, JavaScript only loads, forwards input and paints.** A feature that needs
state belongs in a table and a PSQL procedure; `src/scene.js` may keep cosmetic state (particles,
explosion sprites, beams) and nothing else. The renderers never query the database directly.

## Working on it

- `npm run check` compiles every SQL file into a fresh engine; run it after every SQL edit. It prints
  Firebird's error with the statement head; "Column unknown X" inside a procedure means a local used
  in a query without its colon.
- `npm test` (q3dm1 smoke), `npm run test:dm17` (jump pads), `npm run test:bots` (bots and the
  waypoint hunt), `npm run test:bots:dm17` (bots on the pads), `npm run test:bots:dm7` (bots pressing q3dm7's button), `npm run test:chat` (what the player says to the bots), `npm run test:rl` (the bots' learned fight moves), `npm run test:llm` (a bot led by a language model, no model asked), `npm run test:demo` (a demo recorded and played back), `npm run test:save` (a game saved and loaded), `npm run test:pmove` (the movement against Quake III's
  `bg_pmove.c`), `npm run test:team` (team deathmatch, the team leader and its orders), `npm run test:tourney` (the tournament), `npm run test:ctf` (capture the flag on OpenArena's ps9ctf; needs `npm run fetch-maps`), `npm run test:maps` (every hosted OpenArena and Community Map-Pack
  arena on the demo pak; needs `npm run fetch-maps`), `npm run test:view` (the first-person
  view, the impact marks' clipping, the trails, the brass, the dynamic lights, the shader features, the fog, the portal's view, the shadows, the rail and lightning beams and the powerup shells, seconds, no engine). All run against the real WASM engine in
  Node; CI runs all of them before deploying. Each takes one to two minutes.
- The pak is `public/pak/pak0.pk3`, fetched by `npm run fetch-pak` (gitignored; behind a proxy run it as
  `NODE_USE_ENV_PROXY=1 npm run fetch-pak`, Node's `fetch` ignores `HTTPS_PROXY`; only the gwdg mirror still has it). Four arenas:
  q3dm1 (the default, indoor, stairs), q3dm7 (big, many levels), q3dm17 (platforms over the void,
  every jump pad), q3tourney2.
- Headless pictures: `node scripts/screenshot.mjs <map> <prefix> --at=x,y,z,yaw --bright=4` then
  Read the PNGs. The live-site screenshot in the README was taken from the user's Chrome.
- Browser checks: the Claude desktop app's built-in browser pane cannot start Firebird WASM (it
  hangs at "Starting Firebird 6"). Use the user's Chrome (Claude-in-Chrome tools) against
  `PORT=8085 node scripts/build.mjs --serve` (the engine is the build without threads, so no `--coi` is
  needed; `FB_THREADS=1` builds the threaded one, which wants `--coi`); 8080 and 8081 are usually busy. A background tab
  throttles the loop to about one frame a second, so override `document.hidden` and, for anything
  heavy, run SQL through the page's console (`#sql`, `#run-sql`, `#sql-out`). Close the tab and stop
  the server (it is a `node scripts/build.mjs --serve` process) when done. The server serves `dist/`, built
  when it starts: restart it after editing `src/` or `sql/`, or the page runs the old code. Without Chrome, headless
  Chromium runs the page, WebGL and Firebird WASM included: `playwright-core` with
  `executablePath` the `headless_shell` under `/opt/pw-browsers/chromium_headless_shell-*` and
  `--use-angle=swiftshader --enable-unsafe-swiftshader`; seed `localStorage` (`firebird-quake3:settings`)
  with `addInitScript` to pick the renderer.
- Scratch files go in `.prof/` (gitignored): `wp.mjs` (graph stats and timing per map), `wpdiag.mjs`
  (graph components and the failed edges between them), `hunt.mjs` (a bot's route following tick by
  tick), `pad2.mjs` (every pad's flight), `fair.mjs` (how fast each skill kills a standing player).
  They are not in git; recreate from `scripts/bots-test.mjs` if missing.
- Tool quirk: long Python patches in a Bash heredoc have failed to parse twice in this environment
  (quotes in the body). Write the patch script with the Write tool into `.prof/` and run
  `python .prof/x.py`. Python 3 is on the PATH; `pkill` is not (use PowerShell `Stop-Process`).
- Commits: `git -c user.name="mariuz" -c user.email="mapopa@gmail.com" commit`, message in the
  style of `git log` (a title, then why and what, in prose), ending with the `Co-Authored-By:`
  trailer for the model doing the work (the session's system prompt gives it). Push to `main` deploys to
  https://mariuz.github.io/firebird-quake3/ through `.github/workflows/pages.yml` (about four minutes;
  `gh run watch <id> --exit-status`). Nothing is committed without the tests passing locally.

## Where things are

| Want to change | Look in |
| --- | --- |
| a table or column | `sql/schema.sql` (and `TABLES` in `src/loader.js` for the bulk-loaded ones) |
| collision, traces, slide/step moves | `sql/physics.sql` |
| the player's movement (substeps, gravity, `PM_CmdScale`) | `player_think` in `sql/player.sql`; `scripts/pmove-test.mjs` holds it against `bg_pmove.c` |
| movers, triggers, targets, items, damage, projectiles, map spawning | `sql/game.sql` (the dead's dropped gun and powerups: `toss_client_items`, `drop_item`) |
| weapons, the player's think, respawn | `sql/player.sql` |
| corpses (the body queue, sinking) | `body_queue`, `body_release`, `body_sink` in `sql/game.sql`; made in `player_die`/`bot_die`, released by the respawns |
| bot behaviour, skill characteristics (`bot_char`), the characters' own (`bot_cv`, read by `src/botchat.js`) | `sql/bots.sql` |
| the bots' item goals (weights, timing), their favourite guns | `src/itemweights.js` (the botfiles' `*_i.c` and `*_w.c` into `bot_iw` rows), `loadItemRespawns` (`items.c` into `item_defs.bot_respawn`); `bot_avoid_item`, `bot_goal_reached`, `bot_inv`, `bot_item_weight`, `bot_choose_ltg` (its travel times: `wp_travel`, `wp_travel_cached` and the `wp_tcache` table in `sql/waypoints.sql`), `bot_choose_nbg` (the nearby goal on the way, `ents.nbg_id`), `bot_avoid` and `bot_best_weapon` in `sql/bots.sql` |
| doors opened by a button or a trigger (the bots' activate goals) | `wp_link_doors` in `sql/waypoints.sql` (`wp_edges.door_id`, `act_id`; `wp_route` takes them last); `bot_act_spot`, the door check and the shot at a button with `health` in `bot_follow_route` in `sql/bots.sql` (`ents.act_id`, `act_until`); tested on q3dm7 by `npm run test:bots:dm7`, the shot on oa_dm2 by `scripts/maps-test.mjs` |
| talking to the bots (orders, questions) | `sql/chat.sql` (`player_say` (its `tsay` 1: a line to the team alone, the *Say to the team* key), `say_match`, `bot_take_order`; `ents.get_id`, `def_id` for a place to defend, done in `bot_think`'s roam branch; `game.not_leader`; an order is kept through `bot_respawn`); the intents and their phrases in `src/intents.js`, their embeddings in `src/intentvecs.js` (regenerate with `scripts/embed-intents.mjs` after changing a phrase: it needs `npm i --no-save @huggingface/transformers` and downloads the model; it also rewrites `scripts/say-fixtures.json`, the test's lines); `src/chat.js` loads EmbeddingGemma 2 on the page (WebGPU only) |
| a bot led by a language model (Claude with the player's API key, an open model on the player's own server, a small one in the browser) | `bot_llm_lead`, `llm_guns`, `bot_llm_state` (the situation as text), `bot_llm_apply` (get, hunt, ambush, roam, a line to say, a note to keep) at the end of `sql/chat.sql`; `ents.llm`, `llm_plan`; its memory: `bot_llm_log` (each decision and what followed), `bot_llm_notes`, read back by `llm_outcome`, `bot_llm_memory`, `bot_llm_ask` (what the model is sent), kept in the browser by `exportMemory`/`importMemory` in `src/llm.js` and `keepLlmMemory` in `src/main.js`; `src/llm.js` (`Strategist`: the system prompt, the answer's JSON schema, the models offered; Anthropic's SDK is `dist/anthropic-sdk.js`, built by `scripts/build.mjs`); the open models: `ServerStrategist` (Ollama, LM Studio: OpenAI's chat API, the same question) and `LocalStrategist` (Transformers.js on WebGPU in a Worker; `bot_llm_offer` and `bot_llm_pick` in `sql/chat.sql`, `bot_llm_choices`: one word, heal, arm, hunt or wait; experimental, no model small enough to download chose sensibly: the table in docs/ARCHITECTURE.md §6, so do not spend another day on prompts for them); `leadBots` and the *A model leads* controls in `src/main.js`; `scripts/llm-test.mjs` has a local server stand in for the API (no key here: never run against the real one) |
| the gun a bot fights with by the distance (measured, not learned) | `bot_pick_weapon` before `bot_fire` in `sql/bots.sql` (`bot_wband`, `mod_weapon`, `bot_w_shot`, `bot_w_damage` from `t_damage`); the `bot_wdps` table, shipped in `src/botw.js`; `game.bot_wsel` (0 botlib's favourite, 1 the favourite unless another gun does twice as much at the distance, 2 measuring), `ents.wsel` for one bot; `scripts/wsel-train.mjs` measures, merges and plays the table against botlib's choice (`--eval`; 16 matches are an hour and a half). Three rules were tried and none beat botlib's choice: the numbers are in docs/ARCHITECTURE.md §6 |
| the bots' network run by LiteRT.js on the page | `src/litert.js` (`BotNet`: the network written from `src/botnn.js`'s rows with the library's `author`, `fullyConnected`, `relu`; `denseLayers`, `forward`, `answerSql`); `bot_nn_request`, `bot_nn_answer`, `bot_nn_pick` and mode 4 in `bot_rl_move` in `sql/bots.sql` (`bot_nn_ask`, `bot_nn_out`); `startBotNet`, `answerBots`, `rlMode` in `src/main.js`; the library is `dist/litert-core.js` with its WebAssembly in `dist/litert/`, built by `scripts/build.mjs` from the `@litertjs/core` dev dependency. It runs in a browser only: `npm run test:rl` tests the hand-off with the pass written out standing in, and the real library is tried in headless Chromium (`.prof/lrtpage.cjs`: `botai: 4` in the settings, the stats line then shows `LiteRT.js`). `db.exec` splits on semicolons: no `EXECUTE BLOCK` through it |
| the bots' learned fight moves (reinforcement learning) | `bot_rl_state`, `bot_rl_learn`, `bot_nn_best`, `bot_rl_move` before `bot_think` in `sql/bots.sql`; the `bot_q` table, shipped in `src/botq.js`, and the network's weights, `bot_nn`, in `src/botnn.js`; `game.bot_rl` (0 off, 1 the table, 2 the table learning, 3 the network), `ents.rl` to override it for one bot; self-play and evaluation with `scripts/rl-train.mjs` (`LOG=1` writes the moves, `--eval` plays learned against Quake III's), the network trained from the logs by `scripts/rl-deep.mjs` (hours of CPU for a real change, and eight matches to see a difference at all; the reward counters `rl_given`/`rl_taken` are kept in `t_damage`) |
| retreat or chase, grenade avoidance | `bot_aggression`, `bot_retreat_goal`, `bot_avoid_grenade` in `sql/bots.sql`, used in `bot_think` |
| camping (`info_camp` spots, the camper characteristic) | `bot_wants_to_camp`, `bot_camp`, `bot_roam_yaw` before `bot_think` in `sql/bots.sql`; `ents.camp_id`, `camp_until`, `camp_time` |
| bot chat | `src/botchat.js` (the pak's botfiles into rows), `bot_say` and `bot_chat_event` at the top of `sql/bots.sql`; the typing (`AINode_Stand`): `bot_say`'s `hold`, `ents.talk_until`, `talk_find`, `talk_line`, `bot_talk_done`, `bot_chat_ok` and the stand in `bot_think`; the balloon is `effects` bit 4194304 (`EF_TALK`), the player's set by `player_talk` in `sql/chat.sql` from the *Say* line's focus, respected by `bot_find_target` (`easy_fragger`) |
| capture the flag (the flags, captures, the bots' flag play) | `sql/ctf.sql` (`ctf_touch_flag`, `ctf_drop_flag`, `flag_return`, `ctf_frag_bonus` and `ctf_hurt_carrier` from `t_damage`, the medals through `give_award` kinds 4 capture, 5 assist, 6 defend (counted in `ents.n_capture`, `n_assist`, `n_defend`; a new count goes wherever `n_gauntlet` is named: the tic's row, `demo_frames`, `demo_ents`, `demo_last`), `ctf_sound`, `ctf_status` and its kin, `bot_ctf_goals`; the bots' orders: `ctf_orders` (`BotCTFOrders`, the team taken by `ctf_base_travel`'s way to its base, kept in `ents.base_tt`: `ents.ctf_role` 1 defend, 2 get the flag, 3 go with the carrier), `ctf_team_ai` (when they are given, the strategy: `game.ctf_strat1`, `ctf_sig1`, `ctf_ord1`, `ctf_cap1` and the blue team's), `ctf_playing`; a carrier's retreat in `bot_aggression` and `bot_retreat_goal` in `sql/bots.sql`): a flag's state is read off the entities (a carrier's `effects` bits 131072 red and 262144 blue; a dropped flag is an item with an owner; the base's item is hidden meanwhile), so demos and saves need nothing more; `game.gametype` 4, `capturelimit`; the hooks: `item_touch`, `toss_client_items`, `select_spawn` and `spawn_map_ents` in `sql/game.sql`, `score_frag`, `add_score`, `spawn_bot` and `bot_think` in `sql/bots.sql`, `frame_all`'s kind 13 in `sql/render.sql`; the page: `ctfPak`, `isCtfMap`, `gameTypeFor` in `src/main.js`, the icons in `src/hud.js`, `flagTrail` and the carrier's light in `src/scene.js`; the flags' files and the eight arenas (`CTF_MAPS`) come from `scripts/fetch-maps.mjs` (`public/pak/ctf.pk3`, under the demo's pak: a pak's models are read once, when it is opened) |
| the team overlay (teammates' place, health, armour, gun) | `locations` and `team_locs` in `sql/schema.sql`, filled from `target_location` in `spawn_map_ents`; `team_location` (`Team_GetLocation`) and `team_loc_cached` (once a second) in `sql/game.sql`; `frame_all`'s kind 14 in `sql/render.sql`; `drawTeamOverlay`, `teamOverlayColumns`, `teamOverlayCorner`, `healthColor` in `src/hud.js`; `settings.teamoverlay` (0 none, 1 the upper right, 2 the lower right, 3 the lower left) and the *Team overlay* menu in `src/main.js`; the friend marker over a teammate: `frame_all`'s bit 8388608 in a kind 2 row's effects, drawn by `src/scene.js` from `sprites/foe2`; tested by `npm run test:team` and `npm run test:view` |
| team play (the leader, its orders, accompanying) | `bot_team_ai`, `bot_team_orders`, `bot_create_group`, `bot_accompany` before `bot_think` in `sql/bots.sql`; `team_member`, `team_mate_at` |
| bot navigation (nodes, edges, routing, incremental build) | `sql/waypoints.sql`, `bot_follow_route` in `sql/bots.sql`; the edge kinds' tests (`wp_walkable`, `wp_jump`, `wp_rocket_jump`, `wp_pad_steer`; the plats' and func_bobbings' rides in `build_waypoints` and `wp_link_chunk`, `wp_bob_gap`, `bob_under`, `bob_step`, tested on oa_dm7 and oa_dm2 by `scripts/maps-test.mjs`) |
| the tic entry point, think/physics dispatch, scoring, `init_map` | the end of `sql/bots.sql` |
| what a frame returns | `sql/render.sql` (`frame_all`), read in `src/scene.js` `FrameState.parse` |
| area portals (a shut door hides the areas behind it) | `area_flood`, `areas_connected`, `ent_areas`, `adjust_area_portal` in `sql/game.sql` (called by `door_go_up`/`door_hit_bottom`); `Bsp.boxAreas` in `src/bsp.js`; `mark_faces` in `sql/render.sql` |
| the WebGL picture's resolution, antialiasing, texture filtering | `fitCanvas`, `setResolution`, the context's options and `makeTexture` in `src/renderer-gl.js`; `settings.glres` and the *WebGL* menu in `src/main.js` (the HUD's overlay is always 640×480); the picture's shape: `setAspect`, `viewAspect`, `screenFov` and the *Screen* menu, the full screen (`toggleFullScreen`, `reshape`, `screenShape`; the `:fullscreen` rules in `public/style.css`), `wideFov` in `src/scene.js` (`viewcfg` gets the same shape and the widened fov: the frustum SQL culls by) |
| models on the graphics card, their animation between frames | `mesh` and `drawMd3` in `src/renderer-gl.js` (`MODEL_VS`: two frames' attributes, `uLerp`; a shell goes as floats, `uPacked` 0); `animLerp`, `lerpFrames`, `nearFrame` and the lerped `tagTransform` in `src/renderer.js`: a frame is a number or `{ a, b, t }` |
| a player's legs, torso and head turning apart (`CG_PlayerAngles`) | `swingAngle`, `movementDir`, `playerAngles`, `runLerpFrame` (the frames across a change of animation) and `FrameState.playerPose` (the state per player: the swings, the frames, the pain's twitch from the health; the velocity from the frames) in `src/scene.js`; `opts.angles` and `mulAxis` in `drawPlayer` in `src/renderer.js` |
| interpolation between tics, local prediction | `src/main.js`: `viewRow`, `interpolateFrame`, `poseOf`; the eye clamp in `view_setup` |
| view kicks, landing dips, bob, gun sway, zoom | `src/scene.js` `firstPersonView`, `zoomedFov`, `viewHandFrames` (the gun's drop, raise and kick between the hand's frames); the zoom key and sensitivity in `src/main.js` (tested by `npm run test:view`); the hit's source in `t_damage`, the fall's size in `impact` |
| a model's shader drawn stage by stage (the armour's chrome, the glows; WebGL only) | `modelPasses`, `modelStageColor` in `src/shader.js` (a look's `model`; `rgbGen lightingDiffuse` is `lit`, `entity` takes `opts.rgba`: the rail gun's, `railGunColor` and `otherRailColor` (another's, dimmed after its shot: `FrameState.railFired`) in `src/scene.js` from the player's `color1`, d9 of `frame_all`'s kind 2; `deforms`); the stage loop in `drawMd3` in `src/renderer-gl.js` (`MODEL_VS`: `uTcGen`, `uEyeM`, `uTcM0/1`; `MODEL_FS`: `uLit`, `uFogOn` 5); `.prof/mspage.cjs <map> <prefix> item,item` pictures items on the page |
| shader features (chrome, deforms, autosprite) | `surfaceLook`, `parseDeform`, `deformVertex`, `envTexCoords`, `specularAlpha` in `src/shader.js`; the world shaders in `src/renderer-gl.js`; `chromeFace` and `autospriteQuads` in `src/renderer.js` |
| portals (q3dm7's teleporter view), mirrors | `findPortals`, `portalView`, `mirrorView`, `cameraRoll`, `portalFade` in `src/scene.js`; `clipFace` in `src/renderer.js`, `uClip` in `src/renderer-gl.js` and its portal pass in `drawScene`; `portalFrame` in `src/main.js`; `FRAME_PORTAL` in `sql/render.sql`; `beginPortalView`/`endPortalView` in both painters |
| fog volumes | `fogparms` in `src/shader.js`, the fogs lump in `src/bsp.js`; `fogDefs`, `fogST`, `fogFactor`, `fogFace`, `polyFog`, `fogFade` in `src/renderer.js`, the world shader's fog and `spriteFog` (sprites, marks, beams) in `src/renderer-gl.js` |
| dynamic lights | `sceneLights`, `litByDlights` in `src/scene.js`; `setDlights` and the world shader's `dlights()` in `src/renderer-gl.js`, `dlightFace`/`dlightPoly`/`dlightSpans` in `src/renderer.js` |
| smoke trails, brass | `missileTrail`, `ejectBrass`, `moveBrass` in `src/scene.js` (brass collides through `Bsp.pointContents`); kind 17 from `fire_weapon` |
| the rail's core and rings, the lightning's ribbons and impact flare, the player's beam following the view | `drawRail`, `drawBolt`, `boltImpact`, `followBolt` and `followOtherBolt` (a bot's beam; through `Bsp.traceLine`, a point trace in `src/bsp.js`), `ringFlash`/`ringStages` (the rail's impact flash), `colorFromString` in `src/scene.js` (quads through `drawMark`); the shooter's colour `ents.color1`, sent by `fire_rail`, the player's by `set_player_color` and the *Rail* menu |
| powerup shells, the haste's smoke | `drawMd3Powered` in `src/renderer.js`, `shellMesh` in `src/shader.js` (`opts.shell` in both painters' `drawMd3`); `hasteTrail` in `src/scene.js`; the bots' powerups in `bot_item_touch`, `bot_think`, the EF bits in `frame_all` |
| blob shadows under players | `floorUnderBox`, `floorBelow`, `drawShadows` in `src/scene.js` (temporary marks through `impactMark`) |
| impact marks (bullet holes, burns, blood) | `FrameState.impactMark` and `drawMarks` in `src/scene.js`, `drawMark` in both painters; the hit's normal comes in the fx row (`x2..z2`), kind 16 is a mark alone |
| what gets drawn and how | `src/scene.js` (what), `src/renderer.js` and `src/renderer-gl.js` (how) |
| HUD, icons, scoreboard | `src/hud.js` |
| accuracy, the postgame medals | `acc_shots`/`acc_hits` counted in `fire_weapon` and at each weapon's hit (`log_accuracy_hit` in `sql/game.sql`); `postgameMedals` in `src/hud.js`, the career's six award counts `careerAfter` and their row `careerAwards` (shown by `showCareer` in `src/main.js`; the frags medal from the career's frags, `CAREER_FRAGS`, logged in `src/main.js` when a match ends) |
| sounds, music | `src/audio.js`; events are rows in `sound_events` written by `snd`/`snd_at` |
| demos (record, play back, save, load) | `sql/demo.sql` (`demo_record_start`, `demo_snap`, `demo_play_start`, `demo_play`, `demo_seek`; the tables after `messages` in `sql/schema.sql`, `game.demo_rec`, `demo_play`); the snapshot's frame row written at the end of `q3_tic`; the entity columns a snapshot carries are listed in `demo_snap`, add one there and in `demo_ents`/`demo_last` when the frame reads a new one; `src/demo.js` (the file); the *Record* and *Demos…* controls, `demoPlaying`, `seekDemo` and `demoSpeed` in `src/main.js`; the free camera: `demoCam`, `setDemoCam`, `flyDemoCam` there, `flyCamera` in `src/scene.js`, `frame_all`'s mode 2 and `view_setup`'s `vfree` in `sql/render.sql` (the eye as given, the player's own body drawn) |
| save games (to a file, F5 and F9) | `src/save.js` (`TABLES`: the tables a save carries; a new table play writes to goes there), `save_restored` in `sql/save.sql` (the sequences, the caches); `loadGame`, `quickSave` in `src/main.js` |
| the keys (which key does what) | `src/binds.js` (`ACTIONS`: Quake III's commands and their first keys; `makeBinds`, `bind`, `unbind`, `savedBinds`, `keyName`); `actionDown`/`actionUp` and the *Keys* panel (`showBinds`, `bound`) in `src/main.js`: `keys` holds the actions that are down, so `readInput` asks `k('forward')`, never a key code; a new input goes in as an action |
| the page, settings, input, the loop, the console | `src/main.js`, `public/index.html`, `public/style.css` |
| items, weapons, bot roster, player model | `src/gamedata.js`; the model played: `set_player_model` in `sql/bots.sql`, `player.model`/`skin`, the *Model* menu (`fillModelMenu`) in `src/main.js` |
| pak parsing, BSP, MD3, shaders, images | `src/pk3.js` (`Pk3`, and `PakSet`: several paks searched as one), `src/bsp.js`, `src/md3.js`, `src/shader.js`, `src/image.js` |
| OpenArena's and the Community Map-Pack's arenas | `scripts/fetch-maps.mjs` (one pk3 a map into `public/pak/maps/`, `index.json`), the page's `stackPaks`, `ensureMap`, `fillMapMenu` in `src/main.js`; `scripts/maps-test.mjs` |

## Gotchas that cost hours

- Procedures and functions must exist before anything that references them; `game.sql` opens with
  forward declarations (empty bodies). `SQL_FILES` order in `src/loader.js` is load order; a new file
  goes where its dependencies are already defined (`waypoints` sits after `game`, before `bots`).
- `FIRST 1 SKIP (:k)` needs the parentheses. `OVER`, `COUNT`, `WAIT`, `RANDOM`, `TIME`, `VALUE` are
  reserved. `CASE`/`IIF` over string literals pads with spaces: `TRIM()` the result.
- Procedures with outputs: `EXECUTE PROCEDURE p(...) RETURNING_VALUES a, b` in PSQL; functions are
  expressions. From the page or a test, a selectable procedure (with `SUSPEND`) runs only as
  `SELECT … FROM p(...)`; `db.exec('EXECUTE PROCEDURE p(...)')` of one silently does nothing. Calling a function that does DML from a `WHERE` is asking for trouble.
- Global temporary tables (`wp_visit`, `clip_planes`, `pushed`, `sel_faces`) are emptied between the
  statements the page sends.
- A `WHILE` that steps a coordinate must provably advance (see `wp_scan_column`); an infinite loop in
  a procedure hangs the engine with no output and every test with it. If a test prints nothing for
  minutes, that is what happened: kill the `node` process (PowerShell `Stop-Process`) and look for the
  loop.
- On the ground the player's velocity is rescaled to its speed after the plane clip (`PM_WalkMove`), so any
  vertical speed left over on the ground turns into horizontal speed: landings and the end of a walking
  tic clip the stored velocity by the floor. A test trace with a NULL pass-entity hits the player's own
  box; pass the player's ent id when probing where the player stands.
- Waypoint node heights are the point-trace floor + 25 (the box is only settled on slopes). A box
  dropped from above catches on railings and crate edges and puts nodes on top of them, which
  disconnects the graph (the symptom: "N of M nodes can reach the spawn" collapses).
- Player clip (`CONTENTS_PLAYERCLIP`, in the 65537 mask the box traces use) stops players, not shots:
  a node may stand on clip a rocket goes through, and curved patches are one-sided from below. A check
  that needs a floor a rocket hits traces with mask 1.
- A trace that starts inside a brush returns `startsolid`; `wp_drop` turns it into −99999 so the
  column scan continues below instead of ending the column.
- `move_step` never walks off an edge (Quake 2 monsters did not jump down); a bot following a drop
  edge is launched by `bot_follow_route` setting its velocity instead. The bots tests are
  randomised by the spawn points: run a failing one four times in parallel
  (`for i in 1 2 3 4; do (node scripts/bots-test.mjs q3dm17 > .prof/h$i.txt 2>&1) & done; wait`)
  before deciding it is fixed, and replay a stall with `.prof/hunt.mjs <map> bx by bz px py pz`.
- A leaf's contents live in three places: `brushes.contents` (what the traces clip), `leaves.contents`
  and the copies on the tree's nodes (`nodes.cc0`, `cc1`, which let `rhc` skip a leaf with nothing in
  the trace's mask). A test that changes contents (the smoke test turns lava into water) changes all three.
- Two players at one spot stand in each other for good: `select_spawn` picks among the free spots and
  `kill_box` telefrags at a spawn. A bot that never moves in a test, at the coordinates of another, is that.
- `trace_move(NULL, …)` clips against the world, brush models and bounding-box entities (`solid` 2,
  3, 4) only; triggers and items (`solid` 1) are not obstacles.
- The jump pad's `target_position` is the apex of the throw, not the landing; the landing is found by
  flying the arc past it.
- The software painter's scratch buffers can grow mid-frame; take the reference after the growth.
- WebGL refuses every draw while a texture the program samples is the framebuffer being drawn into: the
  portal pass unbinds the portal texture's unit first (the symptom was a black portal and no error).
- The WebGL and 2D contexts need separate canvases (`#screen`, `#glscreen`, `#overlay`); the input
  listens on the wrapper.
- The smoke test plays in god mode, and god mode returns from `t_damage` before anything is
  recorded: a check that needs real damage drops the flag for that tic (and holds the bots' fire),
  or calls `t_damage` with dflags 8, which goes through it.
- One statement may name tables at most 256 times ("Too many Contexts of Relation/Procedure/Views"):
  an `EXECUTE BLOCK` of INSERTs goes in blocks of 200.
- In CI the smoke test waits for the player to land (up to 60 tics) instead of counting tics; keep
  tests tolerant of timing, the engine is 10 to 20 percent slower there.
