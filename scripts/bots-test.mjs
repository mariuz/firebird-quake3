// bots-test.mjs – the bots: spawned, they find each other and the player,
// chase, shoot, pick things up, die and respawn; the score keeps up.
//
//   node scripts/bots-test.mjs [map]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FirebirdBrowser, DirectTransport } from 'firebird-wasm/browser';
import { Pk3 } from '../src/pk3.js';
import { createSchema, loadResources, loadMap, SQL_FILES } from '../src/loader.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mapName = process.argv[2] ?? 'q3dm1';
const sql = Object.fromEntries(SQL_FILES.map((n) => [n, fs.readFileSync(path.join(root, `sql/${n}.sql`), 'utf8')]));
let failed = 0;
const assert = (c, m) => { if (!c) { console.error(`FAIL: ${m}`); failed++; } else console.log(`ok   ${m}`); };
const db = new FirebirdBrowser('memory://quake3', { transport: new DirectTransport() });
await createSchema(db, sql);
const pak = new Pk3(fs.readFileSync(process.env.PAK ?? path.join(root, 'public/pak/pak0.pk3')).buffer);
const res = await loadResources(db, pak);
await loadMap(db, pak, res, mapName, { skill: 3, bots: 4 });
const q = async (s) => (await db.query(s)).rows;
const tic = (n = 1) => db.query(`SELECT * FROM q3_tic(${n}, 0, 0, 0, 0, 0, 0, 1, 0)`).then((r) => r.rows[0]);
const pe = (await q('SELECT ent_id e FROM player'))[0].E;
await db.exec(`UPDATE ents SET flags = BIN_OR(flags, 16) WHERE id = ${pe}`);   // we watch, invulnerable

// the graph serves the whole arena: every item can be reached from the spawn points and left again (the
// AAS's reachability over walks, steps, drops, jumps, pads, teleporters, rocket jumps, and the doors a button
// opens: q3dm7's red armour, rockets and shells under the floor plate its button opens)
{
  const nodes = await q('SELECT w.id, w.kind, e.item FROM waypoints w LEFT JOIN ents e ON e.id = w.ent_id');
  const fwd = new Map(), back = new Map();
  for (const e of await q('SELECT a, b FROM wp_edges')) { (fwd.get(e.A) ?? fwd.set(e.A, []).get(e.A)).push(e.B); (back.get(e.B) ?? back.set(e.B, []).get(e.B)).push(e.A); }
  const bfs = (starts, adj) => { const seen = new Set(starts), st = [...starts]; while (st.length) { const n = st.pop(); for (const m of adj.get(n) ?? []) if (!seen.has(m)) { seen.add(m); st.push(m); } } return seen; };
  const spawns = nodes.filter((n) => n.KIND === 1).map((n) => n.ID);
  const there = bfs(spawns, fwd), back_ = bfs(spawns, back);
  const items = nodes.filter((n) => n.KIND === 2), left = items.filter((n) => !(there.has(n.ID) && back_.has(n.ID)));
  assert(items.length > 0 && left.length === 0,
    `every item is on the bots' graph, from the spawns and back: ${items.length - left.length} of ${items.length}${left.length ? ` (left out: ${left.map((n) => n.ITEM.trim()).join(', ')})` : ''}`);
}

const bots = await q("SELECT id, bot, pmodel FROM ents WHERE classname = 'bot'");
assert(bots.length === 4, `four bots joined (${bots.map((b) => b.BOT).join(', ')})`);

// a bot sees the player: put one in front of us, on a floor (on q3dm17 straight ahead may be the void)
const b = bots[0].ID;
const p = (await q(`SELECT x, y, z, yaw FROM ents WHERE id = ${pe}`))[0];
let spot = null;
for (const d of [200, 150, 100, 64]) {
  for (const turn of [0, 45, -45, 90, -90]) {
    const a = ((p.YAW + turn) * Math.PI) / 180, x = p.X + Math.cos(a) * d, y = p.Y + Math.sin(a) * d;
    const c = (await q(`SELECT point_contents(${x}, ${y}, ${p.Z}) here, point_contents(${x}, ${y}, ${p.Z - 32}) below FROM rdb$database`))[0];
    if (c.HERE === 0 && (c.BELOW & 65537) !== 0) { spot = [x, y]; break; }
  }
  if (spot) break;
}
spot ??= [p.X + Math.cos((p.YAW * Math.PI) / 180) * 200, p.Y + Math.sin((p.YAW * Math.PI) / 180) * 200];
// (facing us: BotFindEnemy's field of view is 90 degrees up close)
const faceUs = (Math.atan2(p.Y - spot[1], p.X - spot[0]) * 180) / Math.PI;
// (the other bots held still and unnoticed meanwhile: on q3dm7 a fight with one of them could take the bot out
// of sight of everyone for the whole check)
await db.exec(`UPDATE ents SET flags = BIN_OR(flags, 64), nextthink = 1e9 WHERE classname = 'bot' AND id <> ${b}`);
await db.exec(`UPDATE ents SET x = ${spot[0]}, y = ${spot[1]}, z = ${p.Z}, vx = 0, vy = 0, vz = 0, enemy_id = NULL, yaw = ${faceUs}, ideal_yaw = ${faceUs} WHERE id = ${b}`);
await db.exec(`EXECUTE PROCEDURE link_ent(${b})`);
// (we have just spawned, and the bots let one just arrived be for 3 s: BotFindEnemy's lastteleport_time)
await db.exec('UPDATE game SET tele_time = NULL WHERE id = 1');
// (and we look at it: the spot may be off to our side, and BotFindEnemy lets one be that is not looking at the
// bot when the bot would rather not fight, as one with the machine gun alone would not. Nor is the bot typing:
// one that types its line on entering stands and looks about only once a second)
await db.exec(`UPDATE ents SET yaw = ${(Math.atan2(spot[1] - p.Y, spot[0] - p.X) * 180) / Math.PI} WHERE id = ${pe}`);
await db.exec(`EXECUTE PROCEDURE bot_talk_done(${b}, 0)`);
await db.exec(`UPDATE ents SET last_chat = (SELECT time_ FROM game WHERE id = 1) WHERE id = ${b}`);
// (noticed at any tic: the fight that follows may kill it before the 70 are up; its shots counted from the
// first tic, since a sound event lasts 40 tics and the fight may be over, the enemy out of sight, by the 70th)
const fired = async () => (await q("SELECT COUNT(*) n FROM sound_events WHERE snd LIKE 'sound/weapons/%' AND ent_id <> " + pe))[0].N;
let found = null, shots = 0;
for (let i = 0; i < 70; i++) {
  await tic();
  found ??= (await q(`SELECT enemy_id FROM ents WHERE id = ${b}`))[0].ENEMY_ID;
  shots = Math.max(shots, await fired());
}
let s = (await q(`SELECT enemy_id, st, attack_finished, weapon FROM ents WHERE id = ${b}`))[0];
assert(found !== null, `the bot found an enemy (${found}; now ${s.ST.trim()})`);
// (seen once in CI and never here in sixty runs: what the bot and the game were at, for the next time)
if (found === null) {
  console.log('the bots and the player', JSON.stringify(await q(`SELECT id, classname, st, health, deadflag, nextthink, talk_until, talk_find, flags, x, y, z, yaw, last_health, solid FROM ents WHERE classname IN ('bot', 'player')`)));
  console.log('the game', JSON.stringify(await q('SELECT time_, tele_time, tele_x, tele_y, tele_z, warmup_end, match_over FROM game')), 'the spot', JSON.stringify(spot), 'in sight', JSON.stringify(await q(`SELECT visible(${b}, ${pe}) v FROM rdb$database`)));
}
// (the fight may take a while to start: the reaction time, a turn, a run for an item first)
for (let i = 0; i < 200 && shots === 0; i++) { await tic(); shots = await fired(); }
if (shots === 0) {
  // (it has happened, rarely, and never where it could be looked at: what the bot is at, and once more from the start)
  console.log('no shot yet:', JSON.stringify((await q(`SELECT TRIM(e.st) st, e.health hp, e.enemy_id en, e.weapon w, e.ammo2 a2, e.attack_finished af, e.nextthink nt, e.flags f, e.goal_id g, e.camp_id c,
    CAST(e.x AS INTEGER) x, CAST(e.y AS INTEGER) y, CAST(e.z AS INTEGER) z, visible(e.id, ${pe}) vis, (SELECT g.time_ FROM game g WHERE g.id = 1) t FROM ents e WHERE e.id = ${b}`))[0]));
  await db.exec(`UPDATE ents SET x = ${spot[0]}, y = ${spot[1]}, z = ${p.Z}, vx = 0, vy = 0, vz = 0, health = 100, enemy_id = NULL, goal_id = NULL, camp_id = NULL, yaw = ${faceUs}, ideal_yaw = ${faceUs}, nextthink = 0 WHERE id = ${b}`);
  await db.exec(`EXECUTE PROCEDURE link_ent(${b})`);
  for (let i = 0; i < 200 && shots === 0; i++) { await tic(); shots = await fired(); }
}
assert(shots > 0, `the bots fired (${shots} shots)`);
await db.exec(`UPDATE ents SET flags = BIN_AND(flags, BIN_NOT(64)), nextthink = (SELECT time_ FROM game) WHERE classname = 'bot' AND id <> ${b}`);

// a bot dies and respawns (alive for it: the fight above may have killed it already)
if ((await q(`SELECT deadflag FROM ents WHERE id = ${b}`))[0].DEADFLAG) await db.exec(`EXECUTE PROCEDURE bot_respawn(${b})`);
// (its armour and battle suit gone: picked up in the fight, they would take most of the blow)
await db.exec(`UPDATE ents SET armor = 0, enviro_finished = 0 WHERE id = ${b}`);
const hpBefore = (await q(`SELECT health FROM ents WHERE id = ${b}`))[0].HEALTH;
await db.exec(`EXECUTE PROCEDURE t_damage(${b}, ${pe}, ${pe}, ${hpBefore + 20}, 50, 0, 17)`);
s = (await q(`SELECT st, deadflag, respawn_time FROM ents WHERE id = ${b}`))[0];
assert(s.DEADFLAG === 1 && s.ST.trim() === 'dead', `the bot died (hp was ${hpBefore})`);
const frags = (await q('SELECT frags FROM player'))[0].FRAGS;
assert(frags === 1, `we were credited the frag (${frags})`);
// (the obituary, among the last lines: the dying bot may have said something after it)
const obit = (await q('SELECT FIRST 4 msg FROM messages ORDER BY id DESC')).map((m) => m.MSG).find((m) => m.includes('railed'));
assert(obit, `the obituary reads "${obit}"`);
const corpses = (await q("SELECT COUNT(*) n FROM ents WHERE classname = 'corpse'"))[0].N;
assert(corpses >= 1, `a corpse was left (${corpses})`);
// (watched tic by tic: back in the fight, it can die again before the six seconds are up)
for (let i = 0; i < 120; i++) {
  await tic();
  s = (await q(`SELECT st, deadflag, health, cluster FROM ents WHERE id = ${b}`))[0];
  if (s.DEADFLAG === 0 && s.HEALTH > 0) break;
}
assert(s.DEADFLAG === 0 && s.HEALTH > 0 && s.CLUSTER !== null, `the bot respawned (hp ${s.HEALTH})`);

// the body queue (CopyToBodyQue, BodySink): a corpse waits for its owner to respawn, lies 5 s more, then sinks
// a unit every 100 ms and is gone 6.5 s after the respawn; 8 bodies at most
{
  const released = await q("SELECT id, nextthink - ltime wait FROM ents WHERE classname = 'corpse' AND think = 'body_sink'");
  const waiting = (await q("SELECT COUNT(*) n FROM ents c JOIN ents o ON o.id = c.body_of WHERE c.classname = 'corpse' AND (c.think IS NOT NULL OR o.deadflag = 0)"))[0].N;
  assert(released.length >= 1 && released.every((r) => Math.abs(r.WAIT - 5) < 1e-6) && waiting === 0,
    `a respawn leaves its body 5 s more (${released.length} released); a body whose owner is still dead waits`);
  const c = released[0]?.ID ?? -1;
  const z0 = (await q(`SELECT z FROM ents WHERE id = ${c}`))[0].Z;
  await db.exec(`UPDATE ents SET ltime = (SELECT now_() FROM rdb$database) - 5, nextthink = (SELECT now_() FROM rdb$database) WHERE id = ${c}`);
  for (let i = 0; i < 10; i++) await tic();
  const sunk = z0 - ((await q(`SELECT z FROM ents WHERE id = ${c}`))[0]?.Z ?? z0);
  await db.exec(`UPDATE ents SET ltime = (SELECT now_() FROM rdb$database) - 6.6 WHERE id = ${c}`);
  for (let i = 0; i < 3; i++) await tic();
  const gone = (await q(`SELECT COUNT(*) n FROM ents WHERE id = ${c}`))[0].N === 0;
  assert(sunk >= 4 && sunk <= 6 && gone, `half a second into its sinking the body is ${sunk} units down; 6.5 s after the respawn it is gone`);
  const made = [];
  for (let i = 0; i < 9; i++) {
    const id = (await q("SELECT id FROM spawn_ent('corpse', 0, 0, -9000)"))[0].ID;
    await db.exec(`EXECUTE PROCEDURE body_queue(${id}, ${pe})`);
    made.push(id);
  }
  const left = await q("SELECT id FROM ents WHERE classname = 'corpse' ORDER BY id");
  assert(left.length === 8 && !left.some((r) => r.ID === made[0]), `the queue holds 8 bodies, the oldest making room (${left.length})`);
  await db.exec(`DELETE FROM ents WHERE id IN (${made.join(',')})`);
}

// a bot picks up a weapon: drop it on one
const item = (await q("SELECT FIRST 1 e.id, e.x, e.y, e.z, d.bit FROM ents e JOIN item_defs d ON d.cls = e.item WHERE d.kind = 'W' AND e.solid = 1 ORDER BY e.id"))[0];
if (item) {
  await db.exec(`UPDATE ents SET x = ${item.X}, y = ${item.Y}, z = ${item.Z + 2}, weapons = 3, vx = 0, vy = 0, vz = 0 WHERE id = ${b}`);
  await db.exec(`EXECUTE PROCEDURE link_ent(${b})`);
  await db.exec(`EXECUTE PROCEDURE touch_triggers(${b})`);
  s = (await q(`SELECT weapons FROM ents WHERE id = ${b}`))[0];
  assert((s.WEAPONS & item.BIT) !== 0, `the bot picked up weapon bit ${item.BIT} (weapons ${s.WEAPONS})`);
  const taken = (await q(`SELECT solid, nextthink FROM ents WHERE id = ${item.ID}`))[0];
  assert(taken.SOLID === 0 && taken.NEXTTHINK > 0, 'the weapon is gone until it respawns');
}

// the bot hunts us out of sight: from the farthest spawn, over the waypoint graph (sql/waypoints.sql)
{
  const wp = (await q('SELECT COUNT(*) n, (SELECT COUNT(*) FROM wp_edges) e FROM waypoints'))[0];
  assert(wp.N > 20 && wp.E > wp.N, `the waypoint graph has ${wp.N} nodes and ${wp.E} edges`);
  // we stand on a spawn point (the earlier play may have knocked us into q3dm17's void, god mode or not: the
  // trigger_hurt goes through it, and a dead player is no enemy to hunt)
  if ((await q(`SELECT deadflag FROM ents WHERE id = ${pe}`))[0].DEADFLAG || (await q(`SELECT health FROM ents WHERE id = ${pe}`))[0].HEALTH <= 0) await db.exec('EXECUTE PROCEDURE player_respawn');
  const home = (await q("SELECT FIRST 1 e.x, e.y, e.z FROM ents e WHERE e.classname = 'info_player_deathmatch' ORDER BY e.id"))[0];
  await db.exec(`UPDATE ents SET x = ${home.X}, y = ${home.Y}, z = ${home.Z + 9}, vx = 0, vy = 0, vz = 0 WHERE id = ${pe}`);
  await db.exec(`EXECUTE PROCEDURE link_ent(${pe})`);
  await tic(2);
  const me = (await q(`SELECT x, y, z FROM ents WHERE id = ${pe}`))[0];
  const far = (await q(`SELECT FIRST 1 e.id, e.x, e.y, e.z FROM ents e WHERE e.classname = 'info_player_deathmatch' ORDER BY (e.x - ${me.X}) * (e.x - ${me.X}) + (e.y - ${me.Y}) * (e.y - ${me.Y}) DESC`))[0];
  // the other bots sit this one out, and what they fired goes (a grenade lying about moves the hunter off its spot)
  await db.exec("DELETE FROM ents WHERE classname IN ('rocket', 'grenade', 'plasma', 'bfg')");
  await db.exec(`UPDATE ents SET st = 'dead', deadflag = 1, health = 0, solid = 0, respawn_time = 1e9, enemy_id = NULL WHERE classname = 'bot' AND id <> ${b}`);
  // the hunter alive (it may have died in the fighting before: a dead one would respawn under us, its enemy forgotten)
  if ((await q(`SELECT deadflag FROM ents WHERE id = ${b}`))[0].DEADFLAG) await db.exec(`EXECUTE PROCEDURE bot_respawn(${b})`);
  // the hunter holds its fire (a rocket would knock us off the ledge). It carries the quad: BotWantsToChase
  // would not have it chase with the machinegun alone, hurt, or after an enemy 200 above (q3dm17's
  // spawns), and the quad outweighs all of them (BotAggression 70)
  await db.exec(`UPDATE ents SET x = ${far.X}, y = ${far.Y}, z = ${far.Z}, vx = 0, vy = 0, vz = 0, enemy_id = ${pe}, search_time = 1e9, goal_id = NULL, health = 100, st = 'run', attack_finished = 1e9, quad_finished = 1e9 WHERE id = ${b}`);
  await db.exec(`EXECUTE PROCEDURE link_ent(${b})`);
  const d0 = Math.hypot(far.X - me.X, far.Y - me.Y, far.Z - me.Z);
  let best = d0, n = 0, died = null;
  for (; n < 600; n++) {
    await tic();
    const r = (await q(`SELECT e.x - p.x dx, e.y - p.y dy, e.z - p.z dz, e.health hp FROM ents e CROSS JOIN ents p WHERE e.id = ${b} AND p.id = ${pe}`))[0];
    const d = Math.hypot(r.DX, r.DY, r.DZ);
    if (d < best) best = d;
    if (d < 350) break;     // in sight and in range it circle-strafes instead of closing in
    if (r.HP <= 0 && died === null) died = n;
  }
  const st = (await q(`SELECT e.st, e.health, e.enemy_id, CAST(e.x AS INTEGER) x, CAST(e.y AS INTEGER) y, CAST(e.z AS INTEGER) z, r.path, (SELECT CAST(p.x AS INTEGER) || ',' || CAST(p.y AS INTEGER) || ',' || CAST(p.z AS INTEGER) FROM ents p WHERE p.id = ${pe}) me FROM ents e LEFT JOIN bot_routes r ON r.ent_id = e.id WHERE e.id = ${b}`))[0];
  const last = (await q('SELECT FIRST 2 msg FROM messages ORDER BY id DESC')).map((m) => m.MSG).join(' / ');
  assert(best < Math.max(350, d0 * 0.5), `the bot hunted us from ${d0.toFixed(0)} away down to ${best.toFixed(0)} in ${n} tics (route ${st.PATH ?? 'none'}; now ${st.ST.trim()} hp ${st.HEALTH} enemy ${st.ENEMY_ID} at ${st.X},${st.Y},${st.Z}, we at ${st.ME}${died !== null ? `; died at tic ${died}: ${last}` : ''})`);
  await db.exec(`UPDATE ents SET respawn_time = 0, health = 1, quad_finished = 0 WHERE classname = 'bot' AND id <> ${b}`);
  await db.exec(`UPDATE ents SET quad_finished = 0 WHERE id = ${b}`);
}

// BotAggression: keen with a good gun and its health, not with the machinegun alone, hurt, or the enemy far above;
// the quad makes up for a poor gun. And a bot keeps 160 units off a grenade (BotCheckSnapshot's avoid spot)
{
  const set = (sql) => db.exec(`UPDATE ents SET ${sql} WHERE id = ${b}`);
  const aggr = async () => (await q(`SELECT bot_aggression(${b}, ${pe}) a FROM rdb$database`))[0].A;
  const me = (await q(`SELECT z FROM ents WHERE id = ${pe}`))[0];
  await set(`health = 100, armor = 0, weapons = 3, quad_finished = 0, z = ${me.Z}`);
  const mg = await aggr();
  await set('weapons = 3 + 64, ammo7 = 3'); const dry = await aggr();   // (a railgun with 3 slugs is no railgun to fight with)
  await set('weapons = 3 + 64, ammo2 = 100, ammo3 = 50, ammo4 = 50, ammo5 = 50, ammo6 = 100, ammo7 = 50, ammo8 = 100, ammo9 = 50'); const rail = await aggr();
  await set('health = 70'); const hurt = await aggr();
  await set('armor = 50'); const armoured = await aggr();
  await set('health = 50'); const low = await aggr();
  await set(`weapons = 3, health = 100, quad_finished = 1e9, weapon = 2`); const quad = await aggr();
  assert(mg === 0 && dry === 0 && rail === 95 && hurt === 0 && armoured === 95 && low === 0 && quad === 70,
    `aggression: machinegun ${mg}, railgun with 3 slugs ${dry}, railgun ${rail}, at 70 health ${hurt} (with 50 armour ${armoured}), at 50 ${low}, quad ${quad}`);
  await set('quad_finished = 0, health = 100, armor = 0');
  // the retreat's goal is an item in sight; a health item first when hurt (the bot stands on one)
  const hi = (await q("SELECT FIRST 1 e.x, e.y, e.z FROM ents e JOIN item_defs d ON d.cls = e.item WHERE d.kind = 'H' AND e.solid = 1 ORDER BY e.id"))[0];
  await set(`health = 30, x = ${hi.X}, y = ${hi.Y}, z = ${hi.Z}`);
  const goal = (await q(`SELECT i.kind FROM ents g JOIN item_defs i ON i.cls = g.item WHERE g.id = bot_retreat_goal(${b})`))[0];
  assert(goal?.KIND.trim() === 'H', `hurt, a retreating bot runs for the health item it sees (${goal?.KIND})`);
  await set('health = 100');
  // a grenade lying 60 units off: the bot steps away from it (on a spawn point with room on the far side: the
  // bots never step off a ledge)
  let away = null, none = null;
  for (const sp of await q("SELECT FIRST 6 x, y, z FROM ents WHERE classname = 'info_player_deathmatch' ORDER BY id")) {
    for (const [gx, gy] of [[60, 0], [-60, 0], [0, 60], [0, -60]]) {
      await set(`x = ${sp.X}, y = ${sp.Y}, z = ${sp.Z + 1}, vx = 0, vy = 0, vz = 0, flags = BIN_OR(flags, 512)`);
      await db.exec(`EXECUTE PROCEDURE link_ent(${b})`);
      const g = (await q(`SELECT id FROM spawn_ent('grenade', ${sp.X + gx}, ${sp.Y + gy}, ${sp.Z + 1})`))[0].ID;
      const stepped = (await q(`SELECT bot_avoid_grenade(${b}, 20) s FROM rdb$database`))[0].S;
      const p = (await q(`SELECT x, y FROM ents WHERE id = ${b}`))[0];
      await db.exec(`DELETE FROM ents WHERE id = ${g}`);
      if (stepped === 1) { away = Math.hypot(p.X - sp.X - gx, p.Y - sp.Y - gy) - 60; none = (await q(`SELECT bot_avoid_grenade(${b}, 20) s FROM rdb$database`))[0].S; break; }
    }
    if (away !== null) break;
  }
  assert(away > 5 && none === 0, `a grenade 60 units off: the bot steps ${away?.toFixed(0)} further from it; without it, nothing`);
}

// the powerups on a bot: it takes them all but flight; regeneration counts its health up and health over the
// maximum counts down (ClientTimerActions); the battle suit halves damage and ignores splash; an invisible bot
// that is not shooting goes unnoticed (BotFindEnemy)
{
  const bset = (id, sql) => db.exec(`UPDATE ents SET ${sql} WHERE id = ${id}`);
  const b2 = bots[1].ID;
  for (const id of [b, b2]) if ((await q(`SELECT deadflag FROM ents WHERE id = ${id}`))[0].DEADFLAG) await db.exec(`EXECUTE PROCEDURE bot_respawn(${id})`);
  const me = (await q(`SELECT x, y, z FROM ents WHERE id = ${pe}`))[0];
  // a spot away from us with room ahead: a spawn point, the other bot 100 units along its facing
  let spot = null;
  for (const sp of await q("SELECT x, y, z, yaw FROM ents WHERE classname = 'info_player_deathmatch' ORDER BY id")) {
    if (Math.hypot(sp.X - me.X, sp.Y - me.Y) < 400) continue;
    const a = (sp.YAW * Math.PI) / 180;
    await bset(b, `x = ${sp.X}, y = ${sp.Y}, z = ${sp.Z + 9}, yaw = ${sp.YAW}, vx = 0, vy = 0, vz = 0, health = 100, armor = 0, invis_finished = 0, attack_finished = 1e9`);
    await bset(b2, `x = ${sp.X + Math.cos(a) * 100}, y = ${sp.Y + Math.sin(a) * 100}, z = ${sp.Z + 9}, vx = 0, vy = 0, vz = 0, health = 100, invis_finished = 0, attack_finished = 0`);
    for (const id of [b, b2]) await db.exec(`EXECUTE PROCEDURE link_ent(${id})`);
    if ((await q(`SELECT visible(${b}, ${b2}) v, bot_find_target(${b}) t FROM rdb$database`))[0].T === b2) { spot = sp; break; }
  }
  assert(spot, 'a bot notices another 100 units in front of it');
  await bset(b2, 'invis_finished = 1e9');
  const hidden = (await q(`SELECT bot_find_target(${b}) t FROM rdb$database`))[0].T;
  await bset(b2, 'attack_finished = 1e9');
  const shooting = (await q(`SELECT bot_find_target(${b}) t FROM rdb$database`))[0].T;
  assert(hidden !== b2 && shooting === b2, `an invisible bot goes unnoticed (${hidden}) until it shoots (${shooting})`);
  await bset(b2, 'invis_finished = 0, attack_finished = 0');

  // the character's own fighting values (bots/NAME_c.c at its skill, bounded as Characteristic_BFloat bounds
  // them), and BotFindEnemy's field of view: 90 degrees up close, so another 100 units off to the side goes
  // unnoticed until the bot turns to it
  const cv = (await q(`SELECT bot_cv(${b}, 'reactiontime', -1) rt, bot_cv(${b}, 'aim_accuracy', -1) aa, bot_cv(${b}, 'alertness', -1) al, bot_cv(${b}, 'view_maxchange', -1) vm, yaw_speed ys FROM ents WHERE id = ${b}`))[0];
  await bset(b, `yaw = ${spot.YAW + 90}`);
  const side = (await q(`SELECT bot_find_target(${b}) t FROM rdb$database`))[0].T;
  await bset(b, `yaw = ${spot.YAW}`);
  const ahead = (await q(`SELECT bot_find_target(${b}) t FROM rdb$database`))[0].T;
  assert([cv.RT, cv.AA, cv.AL].every((v) => v >= 0 && v <= 1) && cv.VM >= 1 && Math.abs(cv.YS - Math.max(240, cv.VM) / 10) < 1e-6 && side !== b2 && ahead === b2,
    `its character: reaction ${cv.RT}, aim ${cv.AA}, alertness ${cv.AL}, turning ${cv.VM}°/s (${cv.YS} a think: 240 a second at least, BotChangeViewAngles); the other bot at its side unnoticed (${side}), ahead noticed`);

  // BotFindEnemy's "check if we can avoid this enemy": the other 140 units ahead with its back turned, not
  // shooting; a bot that would retreat from it (a machinegun, BotAggression 0) lets it be, one with a railgun
  // (95) goes for it, and so does the weak one when the other faces it. And one shooting is noticed behind
  {
    const a = (spot.YAW * Math.PI) / 180;
    await bset(b2, `x = ${spot.X + Math.cos(a) * 140}, y = ${spot.Y + Math.sin(a) * 140}, yaw = ${spot.YAW}, attack_finished = 0`);
    await db.exec(`EXECUTE PROCEDURE link_ent(${b2})`);
    await bset(b, `yaw = ${spot.YAW}, enemy_id = NULL, weapons = 3, weapon = 2, health = 100, last_health = 100, armor = 0, quad_finished = 0`);
    const find = async () => (await q(`SELECT bot_find_target(${b}) t FROM rdb$database`))[0].T;
    if ((await q(`SELECT visible(${b}, ${b2}) v FROM rdb$database`))[0].V === 1) {
      const weak = await find();
      await bset(b, 'weapons = 67, ammo2 = 100, ammo3 = 50, ammo4 = 50, ammo5 = 50, ammo6 = 100, ammo7 = 50, ammo8 = 100, ammo9 = 50');
      const armed = await find();
      await bset(b, 'weapons = 3');
      await bset(b2, `yaw = ${spot.YAW + 180}`);
      const seen = await find();
      await bset(b2, `yaw = ${spot.YAW}`);
      await bset(b, `yaw = ${spot.YAW + 180}`);
      const behind = await find();
      await bset(b2, 'attack_finished = 1e9');
      const shot = await find();
      assert(weak !== b2 && armed === b2 && seen === b2 && behind !== b2 && shot === b2,
        `a bot that would retreat lets a turned back be (${weak}), armed it goes for it (${armed}), and when it is seen (${seen}); behind unnoticed (${behind}) until it shoots (${shot})`);
      await bset(b2, 'attack_finished = 0');
      // BotFindEnemy's healthdecrease: hurt since it last looked, it looks all round and lets nobody be; once
      // (the health remembered)
      await bset(b, 'health = 80');
      const hurtBehind = await find();
      const again = await find();
      await bset(b, `yaw = ${spot.YAW}`);
      await bset(b, 'health = 60');
      const hurtWeak = await find();
      assert(hurtBehind === b2 && again !== b2 && hurtWeak === b2,
        `hurt, it turns on one behind it (${hurtBehind}; not again unhurt: ${again}) and on a turned back it would let be (${hurtWeak})`);
      // the last teleport arrival (EV_PLAYER_TELEPORT_IN): whoever is within 70 units of it is let be for 3 s
      await bset(b2, `yaw = ${spot.YAW + 180}`);
      const [o] = await q(`SELECT x, y, z FROM ents WHERE id = ${b2}`);
      await db.exec(`UPDATE game SET tele_time = time_ - 1, tele_x = ${o.X + 30}, tele_y = ${o.Y}, tele_z = ${o.Z} WHERE id = 1`);
      const fresh = await find();
      await db.exec('UPDATE game SET tele_time = time_ - 3.5 WHERE id = 1');
      const later = await find();
      assert(fresh !== b2 && later === b2, `one just arrived by teleport is let be (${fresh}), 3 s on it is not (${later})`);
      await bset(b, 'health = 100, last_health = 100');
      await bset(b, `yaw = ${spot.YAW}`);
    } else console.log('(no sight 140 units ahead of the spawn: the avoidance check skipped)');
    await bset(b2, `x = ${spot.X + Math.cos(a) * 100}, y = ${spot.Y + Math.sin(a) * 100}`);
    await db.exec(`EXECUTE PROCEDURE link_ent(${b2})`);
  }

  // accuracy (FireWeapon's accuracy_shots, LogAccuracyHit's accuracy_hits): the bot shoots the other, both
  // holding still; a bullet that hits, one that misses, a shotgun blast (one hit for the pattern), a gauntlet
  // swing at nothing (no shot), a rocket in the face (its splash not counted again)
  {
    const pos = (await q(`SELECT e.x, e.y, e.z, o.x ox, o.y oy, o.z oz FROM ents e CROSS JOIN ents o WHERE e.id = ${b} AND o.id = ${b2}`))[0];
    await db.exec(`UPDATE ents SET nextthink = 1e9, health = 1000 WHERE id IN (${b}, ${b2})`);
    await bset(b, 'acc_shots = 0, acc_hits = 0');
    // (the target put back each time: the shots knock it away)
    const fire = async (w, sign = 1) => {
      await db.exec(`UPDATE ents SET x = ${pos.OX}, y = ${pos.OY}, z = ${pos.OZ}, vx = 0, vy = 0, vz = 0 WHERE id = ${b2}`);
      await db.exec(`EXECUTE PROCEDURE link_ent(${b2})`);
      return fireAt(w, sign);
    };
    const fireAt = (w, sign = 1) => db.exec(`EXECUTE PROCEDURE fire_weapon(${b}, ${w}, ${pos.X}, ${pos.Y}, ${pos.Z + 10}, ${sign * (pos.OX - pos.X)}, ${sign * (pos.OY - pos.Y)}, 0, 1)`);
    const acc = async () => { const r = (await q(`SELECT acc_shots s, acc_hits h FROM ents WHERE id = ${b}`))[0]; return `${r.S}/${r.H}`; };
    const seen = [];
    await fire(2); seen.push(await acc());
    await fire(2, -1); seen.push(await acc());
    await fire(4); seen.push(await acc());
    await fire(1, -1); seen.push(await acc());
    await fire(16);
    for (let i = 0; i < 10 && (await q("SELECT COUNT(*) n FROM ents WHERE classname = 'rocket'"))[0].N > 0; i++) await tic();
    seen.push(await acc());
    assert(seen.join(' ') === '1/1 2/1 3/2 3/2 4/3', `accuracy shots/hits: a hit, a miss, a shotgun blast, a gauntlet swing, a rocket (${seen.join(' ')})`);
    await db.exec(`UPDATE ents SET nextthink = (SELECT now_() FROM rdb$database), health = 100 WHERE id IN (${b}, ${b2})`);
  }

  // Touch_Item: a haste is taken, a flight is not
  const touch = async (cls) => {
    const g = (await q(`SELECT id FROM spawn_ent('item', ${spot.X}, ${spot.Y}, ${spot.Z})`))[0].ID;
    await db.exec(`UPDATE ents SET item = '${cls}', solid = 1 WHERE id = ${g}`);
    await db.exec(`EXECUTE PROCEDURE bot_item_touch(${g}, ${b})`);
    const taken = (await q(`SELECT solid FROM ents WHERE id = ${g}`))[0].SOLID === 0;
    await db.exec(`DELETE FROM ents WHERE id = ${g}`);
    return taken;
  };
  const haste = await touch('item_haste'), hasteLeft = (await q(`SELECT haste_finished - (SELECT now_() FROM rdb$database) h FROM ents WHERE id = ${b}`))[0].H;
  const flight = await touch('item_flight');
  assert(haste && hasteLeft > 25 && !flight, `a bot takes the haste (${hasteLeft.toFixed(0)} s) and leaves the flight`);

  // a second of regeneration: 15 health; and without it, a point off health over the maximum
  const think = async (sql) => { await bset(b, `${sql}, health_tick = 0, attack_finished = 1e9`); await db.exec(`EXECUTE PROCEDURE bot_think(${b})`); return (await q(`SELECT health FROM ents WHERE id = ${b}`))[0].HEALTH; };
  const regen = await think('health = 50, regen_finished = 1e9');
  const decay = await think('health = 150, regen_finished = 0');
  assert(regen === 65 && decay === 149, `regeneration: 50 health to ${regen} in a second; 150 counts down to ${decay}`);

  // the battle suit: no splash, half the rest
  await bset(b, 'health = 100, armor = 0, enviro_finished = 1e9');
  await db.exec(`EXECUTE PROCEDURE t_damage(${b}, ${pe}, ${pe}, 40, 0, 1, 7)`);
  const afterSplash = (await q(`SELECT health FROM ents WHERE id = ${b}`))[0].HEALTH;
  await db.exec(`EXECUTE PROCEDURE t_damage(${b}, ${pe}, ${pe}, 40, 0, 0, 7)`);
  const afterHit = (await q(`SELECT health FROM ents WHERE id = ${b}`))[0].HEALTH;
  assert(afterSplash === 100 && afterHit === 80, `the battle suit: splash ignored (${afterSplash}), a hit of 40 takes ${100 - afterHit}`);
  await bset(b, 'health = 100, enviro_finished = 0, haste_finished = 0, regen_finished = 0, attack_finished = 0');
}

// the long-term goal (BotChooseLTGItem) by the bot's item weights (its *_i.c over fw_items.c): armour and health
// weigh by what it has, a gun by whether it holds it; and an item it took is timed (the avoid goal): a goal
// again only when the trip is longer than the wait
{
  const set = (sql) => db.exec(`UPDATE ents SET ${sql} WHERE id = ${b}`);
  const w = async (cls) => (await q(`SELECT bot_item_weight(${b}, '${cls}') w FROM rdb$database`))[0].W;
  await set('health = 30, armor = 0, weapons = 3'); const hurt = await w('item_health'), bare = await w('item_armor_body'), noRl = await w('weapon_rocketlauncher');
  await set('health = 100, armor = 150, weapons = 3 + 16'); const fine = await w('item_health'), clad = await w('item_armor_body'), rl = await w('weapon_rocketlauncher');
  const rows = (await q(`SELECT COUNT(*) n FROM bot_iw WHERE bot = (SELECT bot FROM ents WHERE id = ${b})`))[0].N;
  assert(rows > 100 && hurt > fine && bare > clad && noRl > rl && rl <= 1,
    `item weights from the botfiles (${rows} rows): health hurt ${hurt} / fine ${fine}, red armour bare ${bare} / at 150 ${clad}, rocket launcher ${noRl} / held ${rl}`);
  // the timing, on a quad 48 units off, every other item never seen (botlib's level items with no entity)
  const me = (await q(`SELECT x, y, z FROM ents WHERE id = ${b}`))[0];
  const seen = (await q("SELECT id FROM ents WHERE classname = 'item' AND item_seen = 1")).map((r) => r.ID);
  if (seen.length) await db.exec(`UPDATE ents SET item_seen = 0 WHERE id IN (${seen.join(',')})`);
  await db.exec(`DELETE FROM bot_avoid WHERE ent_id = ${b}`);
  const quad = (await q(`SELECT id FROM spawn_ent('item', ${me.X + 48}, ${me.Y}, ${me.Z})`))[0].ID;
  await db.exec(`UPDATE ents SET item = 'item_quad', solid = 1 WHERE id = ${quad}`);
  const ltg = async () => (await q(`SELECT bot_choose_ltg(${b}) g FROM rdb$database`))[0].G;
  const reached = async () => (await q(`SELECT bot_goal_reached(${b}, ${quad}) r FROM rdb$database`))[0].R;
  const notYet = await ltg();
  await db.exec(`UPDATE ents SET item_seen = 1 WHERE id = ${quad}`);
  const present = await ltg(), there = await reached();
  await db.exec(`EXECUTE PROCEDURE bot_item_touch(${quad}, ${b})`);
  const avoid = (await q(`SELECT avoid_until - (SELECT now_() FROM rdb$database) a FROM bot_avoid WHERE ent_id = ${b} AND item_id = ${quad}`))[0]?.A;
  const taken = await ltg();
  await db.exec(`UPDATE bot_avoid SET avoid_until = (SELECT now_() FROM rdb$database) + 0.1 WHERE ent_id = ${b} AND item_id = ${quad}`);
  const timed = await ltg();
  await db.exec(`DELETE FROM bot_avoid WHERE ent_id = ${b} AND item_id = ${quad}`);
  const unknown = await ltg(), empty = await reached();
  assert(notYet === null && present === quad && there === 0 && Math.abs(avoid - 60) < 1 && taken === null && timed === quad && unknown === quad && empty === 3,
    `a quad 48 off: no goal before it has come (${notYet}), then the goal (${present === quad}, not reached: ${there}); taken, avoided for botlib's 60 s (${avoid?.toFixed(0)}) and no goal (${taken}); back in 0.1 s, a goal again (${timed === quad}); taken by another, still a goal (${unknown === quad}) until its place is seen empty (${empty})`);
  // choosing a goal avoids it for its respawn time too (BotChooseLTGItem's BotAddToAvoidGoals): a bot thinking
  // with no goal takes the quad, and would not choose it again
  await db.exec(`UPDATE ents SET solid = 1 WHERE id = ${quad}`);
  // (not camping: with the railgun picked up above a camper on q3dm7, which has info_camp spots, may be, and
  // a camping bot chooses no item)
  await db.exec(`UPDATE ents SET x = ${me.X}, y = ${me.Y}, z = ${me.Z}, goal_id = NULL, nbg_id = NULL, nbg_check = 1e9, enemy_id = NULL, camp_id = NULL, camp_until = NULL WHERE id = ${b}`);
  await db.exec(`EXECUTE PROCEDURE link_ent(${b})`);
  // (nobody to fight meanwhile: the others notarget)
  await db.exec(`UPDATE ents SET flags = BIN_OR(flags, 64) WHERE classname IN ('bot', 'player') AND id <> ${b}`);
  // (the goal can be dropped in the same think when the quad is off the graph, q3dm17's void, or taken at once:
  // the avoid goal it left is what choosing it did)
  const avoided = async () => (await q(`SELECT COUNT(*) n FROM bot_avoid WHERE ent_id = ${b} AND item_id = ${quad}`))[0].N > 0;
  let chose = null;
  for (let i = 0; i < 40 && chose === null; i++) {
    await db.exec(`UPDATE ents SET nextthink = 0 WHERE id = ${b}`); await db.exec(`EXECUTE PROCEDURE bot_think(${b})`);
    // (still there, or taken by this bot on the way: its quad running)
    if (await avoided()) chose = (await q(`SELECT IIF(g.solid = 1 OR e.quad_finished > now_(), g.id, NULL) g FROM ents g, ents e WHERE g.id = ${quad} AND e.id = ${b}`))[0].G;
  }
  await db.exec(`UPDATE ents SET flags = BIN_AND(flags, BIN_NOT(64)) WHERE classname IN ('bot', 'player') AND id <> ${b}`);
  const chosenAvoid = (await q(`SELECT avoid_until - (SELECT now_() FROM rdb$database) a FROM bot_avoid WHERE ent_id = ${b} AND item_id = ${quad}`))[0]?.A;
  assert(chose === quad && Math.abs(chosenAvoid - 60) < 1 && (await ltg()) === null,
    `going for it (${chose} = ${quad}), the bot avoids it for 60 s (${chosenAvoid?.toFixed(0)}): not chosen again on the way (${await ltg()})`);
  await db.exec(`UPDATE ents SET goal_id = NULL, nbg_check = NULL WHERE id = ${b}`);
  await db.exec(`DELETE FROM bot_avoid WHERE ent_id = ${b}`);
  await db.exec(`DELETE FROM ents WHERE id = ${quad}`);
  if (seen.length) await db.exec(`UPDATE ents SET item_seen = 1 WHERE id IN (${seen.join(',')})`);
  await set('health = 100, armor = 0, weapons = 3, quad_finished = 0');

  // the travel time is the graph's (the AAS's travel time to the goal's area, AAS_AreaTravelTimeToGoalArea): an
  // item the graph does not reach is no goal however near it is (BotChooseLTGItem skips one with no travel
  // time). The bot a node away from an item it wants, every other item avoided: chosen; the edges into the
  // item's node cut: not; back: chosen again
  {
    const items = await q(`SELECT e.id, TRIM(e.item) item, w.id node FROM ents e JOIN waypoints w ON w.ent_id = e.id AND w.kind = 2
                            WHERE e.classname = 'item' AND e.solid = 1 AND e.item_seen = 1 ORDER BY e.id`);
    let it = null, from = null;
    for (const i of items) {
      if ((await w(i.ITEM)) <= 0) continue;
      [from] = await q(`SELECT FIRST 1 w.id, w.x, w.y, w.z FROM wp_edges e JOIN waypoints w ON w.id = e.a WHERE e.b = ${i.NODE} AND w.kind = 0 AND e.door_id IS NULL ORDER BY w.id`);
      if (from) { it = i; break; }
    }
    if (it) {
      await db.exec(`UPDATE ents SET x = ${from.X}, y = ${from.Y}, z = ${from.Z}, vx = 0, vy = 0, vz = 0 WHERE id = ${b}`);
      await db.exec(`EXECUTE PROCEDURE link_ent(${b})`);
      await db.exec(`DELETE FROM bot_avoid WHERE ent_id = ${b}`);
      await db.exec(`INSERT INTO bot_avoid (ent_id, item_id, avoid_until) SELECT ${b}, e.id, 1e9 FROM ents e WHERE e.classname = 'item' AND e.id <> ${it.ID}`);
      const near = await ltg();
      const cut = await q(`SELECT a, b, len, kind, door_id, act_id FROM wp_edges WHERE b = ${it.NODE}`);
      await db.exec(`DELETE FROM wp_edges WHERE b = ${it.NODE}`);
      await db.exec('DELETE FROM wp_tcache');
      const unreached = await ltg();
      for (const e of cut) await db.query('INSERT INTO wp_edges (a, b, len, kind, door_id, act_id) VALUES (?, ?, ?, ?, ?, ?)', [e.A, e.B, e.LEN, e.KIND, e.DOOR_ID, e.ACT_ID]);
      await db.exec('DELETE FROM wp_tcache');
      const back = await ltg();
      // (and the graph's way is what is weighed: from here, the item the graph puts farthest past its straight line)
      const [far] = (await db.query(`EXECUTE BLOCK RETURNS (item VARCHAR(40), straight DOUBLE PRECISION, route DOUBLE PRECISION) AS DECLARE src INTEGER; BEGIN
        src = ${from.ID}; EXECUTE PROCEDURE wp_travel_cached(src, 0);
        FOR SELECT TRIM(e.item), vlen(e.x - ${from.X}, e.y - ${from.Y}, e.z - ${from.Z}), c.dist FROM waypoints w JOIN ents e ON e.id = w.ent_id
             JOIN wp_tcache c ON c.src = :src AND c.rj = 0 AND c.node = w.id WHERE w.kind = 2 ORDER BY c.dist / MAXVALUE(vlen(e.x - ${from.X}, e.y - ${from.Y}, e.z - ${from.Z}), 1) DESC ROWS 1
          INTO item, straight, route DO SUSPEND; END`)).rows;
      await db.exec(`DELETE FROM bot_avoid WHERE ent_id = ${b}`);
      assert(near === it.ID && unreached === null && back === it.ID,
        `the travel time is the graph's: the ${it.ITEM} a node away chosen (${near === it.ID}), its node cut off not (${unreached}), back again (${back === it.ID}); from there the ${far?.ITEM} is ${far?.STRAIGHT.toFixed(0)} away in a straight line, ${far?.ROUTE.toFixed(0)} by the graph`);
    }
  }

  // BotChooseBestFightWeapon: with every gun, the one its character weighs the most (bots/NAME_w.c); the
  // lightning gun weighs a tenth past 768 across
  await set(`weapons = 511, ammo2 = 100, ammo3 = 50, ammo4 = 50, ammo5 = 50, ammo6 = 100, ammo7 = 50, ammo8 = 100, ammo9 = 50, enemy_id = ${pe}`);
  const gw = [];
  for (let bit = 1; bit <= 256; bit *= 2) gw.push([bit, (await q(`SELECT bot_item_weight(${b}, 'weapon:${bit}') w FROM rdb$database`))[0].W]);
  const fav = gw.reduce((a, c) => (c[1] > a[1] ? c : a));
  const chosen = (await q(`SELECT bot_best_weapon(${b}, 300) w FROM rdb$database`))[0].W;
  const pp = (await q(`SELECT x, y, z FROM ents WHERE id = ${pe}`))[0];
  await set(`x = ${pp.X + 300}, y = ${pp.Y}`); const lgNear = (await q(`SELECT bot_item_weight(${b}, 'weapon:32') w FROM rdb$database`))[0].W;
  await set(`x = ${pp.X + 1000}, y = ${pp.Y}`); const lgFar = (await q(`SELECT bot_item_weight(${b}, 'weapon:32') w FROM rdb$database`))[0].W;
  assert(chosen === fav[0] && fav[1] > 0 && lgNear > 0 && Math.abs(lgFar - Math.trunc(lgNear * 0.1)) < 1e-6,
    `the favourite gun (${gw.map(([k, v]) => `${k}:${v}`).join(' ')}): ${chosen}; the lightning gun ${lgNear} near, ${lgFar} far`);

  // its ammunition (ps.ammo): the favourite gun emptied weighs nothing (fw_weap.c's weights count the ammunition)
  // and another is chosen; empty it does not fire (PM_Weapon's EV_NOAMMO), loaded a shot uses one; an ammunition
  // box adds its quantity (Pickup_Ammo), the map's gun only what is short of its quantity, or one (Pickup_Weapon)
  {
    const ak = { 2: 2, 4: 3, 8: 4, 16: 5, 32: 6, 64: 7, 128: 8, 256: 9 }[chosen];
    if (ak) {
      const ammo = async (k) => (await q(`SELECT ammo${k} n FROM ents WHERE id = ${b}`))[0].N;
      const shots = async () => (await q(`SELECT acc_shots n FROM ents WHERE id = ${b}`))[0].N;
      await set(`ammo${ak} = 0, weapon = ${chosen}`);
      const emptyW = (await q(`SELECT bot_item_weight(${b}, 'weapon:${chosen}') w FROM rdb$database`))[0].W;
      const other = (await q(`SELECT bot_best_weapon(${b}, 300) w FROM rdb$database`))[0].W;
      let s0 = await shots();
      await db.exec(`EXECUTE PROCEDURE bot_fire(${b})`);
      const dryShot = (await shots()) - s0;
      await set(`ammo${ak} = 2`);
      s0 = await shots();
      await db.exec(`EXECUTE PROCEDURE bot_fire(${b})`);
      const shot = (await shots()) - s0, left = await ammo(ak);
      const touch = async (cls) => {
        const [it] = await q(`SELECT id FROM spawn_item('${cls}', ${pp.X + 3000}, ${pp.Y}, ${pp.Z + 3000}, 1, 0, 0)`);
        await db.exec(`EXECUTE PROCEDURE bot_item_touch(${it.ID}, ${b})`);
        await db.exec(`DELETE FROM ents WHERE id = ${it.ID}`);
      };
      await set('ammo5 = 3'); await touch('ammo_rockets'); const box = await ammo(5);
      await touch('weapon_rocketlauncher'); const shortOf = await ammo(5);
      await set('ammo5 = 20'); await touch('weapon_rocketlauncher'); const one = await ammo(5);
      await set('ammo5 = 198'); await touch('ammo_rockets'); const capped = await ammo(5);
      assert(emptyW === 0 && other !== chosen && dryShot === 0 && shot === 1 && left === 1 && box === 8 && shortOf === 10 && one === 21 && capped === 200,
        `out of ammunition its gun weighs ${emptyW} and it takes another (${other}), fires none (${dryShot}); loaded a shot uses one (${shot}, ${left} left); rockets 3 + a box: ${box}, + the launcher: ${shortOf}; 20 + the launcher: ${one}; at most 200 (${capped})`);
    } else console.log(`(the favourite gun ${chosen} uses no ammunition: the ammunition check skipped)`);
  }

  // the holdables: a bot takes one when it has none (BG_CanItemBeGrabbed), weighs a second at nothing
  // (fw_items.c reads INVENTORY_MEDKIT), and in a fight uses the medkit under 60 health (the maximum + 25) and
  // the personal teleporter under 40 (to a spawn point) (BotBattleUseItems)
  {
    const hold = async () => (await q(`SELECT hold_item h, health hp, x, y FROM ents WHERE id = ${b}`))[0];
    const touch = async (cls) => {
      const [it] = await q(`SELECT id FROM spawn_item('${cls}', ${pp.X + 3000}, ${pp.Y}, ${pp.Z + 3000}, 1, 0, 0)`);
      await db.exec(`EXECUTE PROCEDURE bot_item_touch(${it.ID}, ${b})`);
      const left = (await q(`SELECT solid s FROM ents WHERE id = ${it.ID}`))[0].S;
      await db.exec(`DELETE FROM ents WHERE id = ${it.ID}`);
      return left;
    };
    const use = async () => (await q(`SELECT bot_use_items(${b}) u FROM rdb$database`))[0].U;
    await set('hold_item = 0, health = 100');
    const wNone = (await q(`SELECT bot_item_weight(${b}, 'holdable_medkit') w FROM rdb$database`))[0].W;
    await touch('holdable_medkit');
    const kit = (await hold()).H;
    const wHeld = (await q(`SELECT bot_item_weight(${b}, 'holdable_medkit') w, bot_inv(${b}, 'INVENTORY_MEDKIT') i FROM rdb$database`))[0];
    const stays = await touch('holdable_teleporter');
    await set('health = 70'); await use(); const at70 = await hold();
    await set('health = 50'); await use(); const healed = await hold();
    await touch('holdable_teleporter');
    await set('health = 30'); const before = await hold();
    const went = await use(); const after = await hold();
    assert(kit === 2 && wHeld.I === 1 && wHeld.W === 0 && stays === 1 && at70.H === 2 && at70.HP === 70 && healed.H === 0 && healed.HP === 125
      && went === 1 && after.H === 0 && Math.hypot(after.X - before.X, after.Y - before.Y) > 1,
      `holdables: the medkit taken (${kit}), a second weighs ${wHeld.W} (${wNone} with none) and the teleporter is left (${stays}); at 70 health the medkit kept (${at70.H}), at 50 used: ${healed.HP}; the teleporter at 30 health: ${went ? 'teleported' : 'stayed'} ${Math.hypot(after.X - before.X, after.Y - before.Y).toFixed(0)} units`);
    await set(`hold_item = 0, health = 100, x = ${pp.X + 1000}, y = ${pp.Y}, z = ${pp.Z}`);
  }
  await set(`weapons = 3, enemy_id = NULL, x = ${me.X}, y = ${me.Y}, z = ${me.Z}`);
  await db.exec(`EXECUTE PROCEDURE link_ent(${b})`);
}

// a rocket jump (BotTravel_RocketJump): up to a ledge the walk does not reach, from a rocket-jump edge's
// start, with a target on its end; bot_follow_route drives it each think
{
  const hops = (p) => (p ? p.split(',').length - 2 : null);
  const edges = (await q('SELECT e.a, e.b, a.x ax, a.y ay, a.z az, b.x bx, b.y by_, b.z bz, wp_route(e.a, e.b, 0) walk FROM wp_edges e JOIN waypoints a ON a.id = e.a JOIN waypoints b ON b.id = e.b WHERE e.kind = 4 ORDER BY e.a'))
    .filter((e) => e.WALK === null || hops(e.WALK) > 13);
  if (!edges.length) console.log('(no rocket jump here the bots would take)');
  else {
    const e = edges[0];
    await db.exec(`UPDATE ents SET st = 'dead', deadflag = 1, health = 0, solid = 0, respawn_time = 1e9, enemy_id = NULL WHERE classname = 'bot' AND id <> ${b}`);
    await db.exec(`UPDATE ents SET flags = BIN_OR(flags, 64) WHERE id = ${pe}`);   // notarget: nothing to fight
    const tgt = (await q(`SELECT id FROM spawn_ent('info_notnull', ${e.BX}, ${e.BY_}, ${e.BZ})`))[0].ID;
    await db.exec(`UPDATE ents SET x = ${e.AX + 20}, y = ${e.AY + 10}, z = ${e.AZ - 1}, vx = 0, vy = 0, vz = 0, health = 100, armor = 0, weapons = BIN_OR(weapons, 16), ammo5 = 50, quad_finished = 0,
                   nextthink = 1e9, flags = BIN_OR(flags, 512), enemy_id = NULL, st = 'run' WHERE id = ${b}`);
    await db.exec(`EXECUTE PROCEDURE link_ent(${b})`);
    await db.exec(`DELETE FROM bot_routes WHERE ent_id = ${b}`);
    const can = (await q(`SELECT bot_can_rj(${b}) c FROM rdb$database`))[0].C;
    let arrived = null, top = -1e9, hp = 100;
    for (let i = 0; i < 100 && arrived === null; i++) {
      if (i % 2 === 0 && ((await q(`SELECT flags FROM ents WHERE id = ${b}`))[0].FLAGS & 512)) await q(`SELECT moved FROM bot_follow_route(${b}, ${tgt}, 32)`);
      await tic();
      const r = (await q(`SELECT x, y, z, health, flags FROM ents WHERE id = ${b}`))[0];
      top = Math.max(top, r.Z); hp = r.HEALTH;
      if ((r.FLAGS & 512) && Math.hypot(r.X - e.BX, r.Y - e.BY_) < 48 && Math.abs(r.Z - (e.BZ - 1)) < 30) arrived = i;
    }
    assert(can === 1 && arrived !== null && top - e.AZ > 150 && hp < 100,
      `a bot rocket-jumps up ${(e.BZ - e.AZ).toFixed(0)} to a ledge ${hops(e.WALK) === null ? 'no walk reaches' : `a ${hops(e.WALK)}-node walk away`} (up ${(top - e.AZ).toFixed(0)}, there in ${arrived} tics, its own rocket half as hard: ${hp} health)`);
    // and it would not with less than 60 health (BotCanAndWantsToRocketJump)
    await db.exec(`UPDATE ents SET health = 50 WHERE id = ${b}`);
    assert((await q(`SELECT bot_can_rj(${b}) c FROM rdb$database`))[0].C === 0, 'with 50 health it would rather walk');
    await db.exec(`UPDATE ents SET flags = BIN_AND(flags, BIN_NOT(64)) WHERE id = ${pe}`);
    await db.exec(`UPDATE ents SET respawn_time = 0, health = 1 WHERE classname = 'bot' AND id <> ${b}`);
    await db.exec(`UPDATE ents SET nextthink = 0, health = 100 WHERE id = ${b}`);
    await db.exec(`DELETE FROM ents WHERE id = ${tgt}`);
  }
}

// a jump across a gap (TRAVEL_JUMP, BotTravel_Jump): from a jump edge's start, with a target on its end, the
// widest level gap the map has; the bot runs onto the start and jumps, in the air from the edge to the landing
{
  const edges = await q('SELECT e.a, e.b, a.x ax, a.y ay, a.z az, b.x bx, b.y by_, b.z bz FROM wp_edges e JOIN waypoints a ON a.id = e.a JOIN waypoints b ON b.id = e.b WHERE e.kind = 5');
  // (a level one first; q3dm1's are all across and down a ledge)
  const level = (u) => (u.BZ > u.AZ - 48 ? 0 : 1);
  edges.sort((u, v) => level(u) - level(v) || Math.hypot(v.BX - v.AX, v.BY_ - v.AY) - Math.hypot(u.BX - u.AX, u.BY_ - u.AY));
  if (!edges.length) console.log('(no jump across a gap here)');
  else {
    const e = edges[0];
    await db.exec(`UPDATE ents SET st = 'dead', deadflag = 1, health = 0, solid = 0, respawn_time = 1e9, enemy_id = NULL WHERE classname = 'bot' AND id <> ${b}`);
    await db.exec(`UPDATE ents SET flags = BIN_OR(flags, 64) WHERE id = ${pe}`);   // notarget: nothing to fight
    const tgt = (await q(`SELECT id FROM spawn_ent('info_notnull', ${e.BX}, ${e.BY_}, ${e.BZ})`))[0].ID;
    await db.exec(`UPDATE ents SET x = ${e.AX}, y = ${e.AY}, z = ${e.AZ - 1}, vx = 0, vy = 0, vz = 0, health = 100, nextthink = 1e9, flags = BIN_OR(flags, 512), enemy_id = NULL, st = 'run' WHERE id = ${b}`);
    await db.exec(`EXECUTE PROCEDURE link_ent(${b})`);
    await db.exec(`DELETE FROM bot_routes WHERE ent_id = ${b}`);
    // (BotFinishTravel_Jump's air control: knocked 12 degrees off its line on its first tic in the air, it
    // steers back for the far node)
    let arrived = null, air = 0, steered = 0;
    for (let i = 0; i < 60 && arrived === null; i++) {
      const f = (await q(`SELECT flags FROM ents WHERE id = ${b}`))[0].FLAGS;
      if (!(f & 512)) {
        if (air++ === 0) await db.exec(`UPDATE ents SET vx = vx * COS(0.2094) - vy * SIN(0.2094), vy = vx * SIN(0.2094) + vy * COS(0.2094) WHERE id = ${b}`);
        const [rt] = await q(`SELECT r.rj_x, r.rj_y, r.rj_until - now_() left_ FROM bot_routes r WHERE r.ent_id = ${b}`);
        if (rt && rt.LEFT_ > 0 && Math.hypot(rt.RJ_X - e.BX, rt.RJ_Y - e.BY_) < 1) steered++;
      } else if (i % 2 === 0) await q(`SELECT moved FROM bot_follow_route(${b}, ${tgt}, 32)`);
      await tic();
      const r = (await q(`SELECT x, y, z, flags FROM ents WHERE id = ${b}`))[0];
      if ((r.FLAGS & 512) && Math.hypot(r.X - e.BX, r.Y - e.BY_) < 48 && Math.abs(r.Z - (e.BZ - 1)) < 30) arrived = i;
    }
    const d = Math.hypot(e.BX - e.AX, e.BY_ - e.AY);
    assert(arrived !== null && air >= 5 && steered >= air - 1, `a bot jumps a ${d.toFixed(0)}-unit gap (${(e.BZ - e.AZ).toFixed(0)} up), knocked 12 degrees off on the way: ${air} tics in the air steering for the landing (${steered}), across in ${arrived}`);
    await db.exec(`UPDATE ents SET flags = BIN_AND(flags, BIN_NOT(64)) WHERE id = ${pe}`);
    await db.exec(`UPDATE ents SET respawn_time = 0, health = 1 WHERE classname = 'bot' AND id <> ${b}`);
    await db.exec(`UPDATE ents SET nextthink = 0 WHERE id = ${b}`);
    await db.exec(`DELETE FROM ents WHERE id = ${tgt}`);
  }
}

// a pad that throws straight up, steered in the air to a place it would not land on (AAS_Reachability_JumpPad,
// BotFinishTravel_JumpPad): on q3dm17 the centre pad to the red armour's ledge, the farthest such edge
{
  const edges = await q('SELECT e.a, e.b, a.x ax, a.y ay, a.z az, b.x bx, b.y by_, b.z bz FROM wp_edges e JOIN waypoints a ON a.id = e.a JOIN waypoints b ON b.id = e.b WHERE e.kind = 6');
  edges.sort((u, v) => Math.hypot(v.BX - v.AX, v.BY_ - v.AY) - Math.hypot(u.BX - u.AX, u.BY_ - u.AY));
  if (!edges.length) console.log('(no pad here that wants steering)');
  else {
    const e = edges[0];
    await db.exec(`UPDATE ents SET st = 'dead', deadflag = 1, health = 0, solid = 0, respawn_time = 1e9, enemy_id = NULL WHERE classname = 'bot' AND id <> ${b}`);
    await db.exec(`UPDATE ents SET flags = BIN_OR(flags, 64) WHERE id = ${pe}`);   // notarget: nothing to fight
    const tgt = (await q(`SELECT id FROM spawn_ent('info_notnull', ${e.BX}, ${e.BY_}, ${e.BZ})`))[0].ID;
    await db.exec(`UPDATE ents SET x = ${e.AX}, y = ${e.AY}, z = ${e.AZ - 1}, vx = 0, vy = 0, vz = 0, health = 100, nextthink = 1e9, flags = BIN_OR(flags, 512), enemy_id = NULL, st = 'run' WHERE id = ${b}`);
    await db.exec(`EXECUTE PROCEDURE link_ent(${b})`);
    await db.exec(`DELETE FROM bot_routes WHERE ent_id = ${b}`);
    let arrived = null, top = -1e9;
    for (let i = 0; i < 100 && arrived === null; i++) {
      if (i % 2 === 0 && ((await q(`SELECT flags FROM ents WHERE id = ${b}`))[0].FLAGS & 512)) {
        await q(`SELECT moved FROM bot_follow_route(${b}, ${tgt}, 32)`);
        await db.exec(`EXECUTE PROCEDURE touch_triggers(${b})`);   // (bot_think's, which launches it off the pad)
      }
      await tic();
      const r = (await q(`SELECT x, y, z, flags FROM ents WHERE id = ${b}`))[0];
      top = Math.max(top, r.Z);
      if ((r.FLAGS & 512) && Math.hypot(r.X - e.BX, r.Y - e.BY_) < 48 && Math.abs(r.Z - (e.BZ - 1)) < 30) arrived = i;
    }
    const d = Math.hypot(e.BX - e.AX, e.BY_ - e.AY);
    assert(arrived !== null && top - e.AZ > 150, `a bot steers a pad's throw ${d.toFixed(0)} across to a floor ${(e.BZ - e.AZ).toFixed(0)} up (up ${(top - e.AZ).toFixed(0)}, there in ${arrived} tics)`);
    await db.exec(`UPDATE ents SET flags = BIN_AND(flags, BIN_NOT(64)) WHERE id = ${pe}`);
    await db.exec(`UPDATE ents SET respawn_time = 0, health = 1 WHERE classname = 'bot' AND id <> ${b}`);
    await db.exec(`UPDATE ents SET nextthink = 0 WHERE id = ${b}`);
    await db.exec(`DELETE FROM ents WHERE id = ${tgt}`);
  }
}

// a sloping pad's throw steered for its landing (BotFinishTravel_JumpPad, every pad's): the shortest, knocked 6
// degrees off its line as it leaves the pad, the bot steers once over the landing's height or coming down, and lands there
{
  const edges = await q(`SELECT e.a, e.b, a.x ax, a.y ay, a.z az, b.x bx, b.y by_, b.z bz FROM wp_edges e JOIN waypoints a ON a.id = e.a JOIN waypoints b ON b.id = e.b
                         JOIN ents p ON p.id = a.ent_id WHERE e.kind = 1 AND p.p1x * p.p1x + p.p1y * p.p1y > 10000
                         ORDER BY (b.x - a.x) * (b.x - a.x) + (b.y - a.y) * (b.y - a.y)`);
  if (!edges.length) console.log('(no sloping pad here)');
  else {
    const e = edges[0];
    await db.exec(`UPDATE ents SET st = 'dead', deadflag = 1, health = 0, solid = 0, respawn_time = 1e9, enemy_id = NULL WHERE classname = 'bot' AND id <> ${b}`);
    await db.exec(`UPDATE ents SET flags = BIN_OR(flags, 64) WHERE id = ${pe}`);   // notarget: nothing to fight
    const tgt = (await q(`SELECT id FROM spawn_ent('info_notnull', ${e.BX}, ${e.BY_}, ${e.BZ})`))[0].ID;
    await db.exec(`UPDATE ents SET x = ${e.AX}, y = ${e.AY}, z = ${e.AZ - 1}, vx = 0, vy = 0, vz = 0, health = 100, nextthink = 1e9, flags = BIN_OR(flags, 512), enemy_id = NULL, st = 'run' WHERE id = ${b}`);
    await db.exec(`EXECUTE PROCEDURE link_ent(${b})`);
    await db.exec(`DELETE FROM bot_routes WHERE ent_id = ${b}`);
    let arrived = null, air = 0, steer = null, landed = null;
    for (let i = 0; i < 100 && arrived === null; i++) {
      const f = (await q(`SELECT flags FROM ents WHERE id = ${b}`))[0].FLAGS;
      if (!(f & 512)) {
        if (air++ === 0) await db.exec(`UPDATE ents SET vx = vx * COS(0.1047) - vy * SIN(0.1047), vy = vx * SIN(0.1047) + vy * COS(0.1047) WHERE id = ${b}`);
        steer ??= (await q(`SELECT r.rj_x, r.rj_y FROM bot_routes r WHERE r.ent_id = ${b} AND r.rj_until > now_()`))[0] ?? null;
      } else if (i % 2 === 0) {
        await q(`SELECT moved FROM bot_follow_route(${b}, ${tgt}, 32)`);
        await db.exec(`EXECUTE PROCEDURE touch_triggers(${b})`);   // (bot_think's, which launches it off the pad)
      }
      await tic();
      const r = (await q(`SELECT x, y, z, flags FROM ents WHERE id = ${b}`))[0];
      if ((r.FLAGS & 512) && air > 0 && landed === null) landed = Math.hypot(r.X - e.BX, r.Y - e.BY_);
      if ((r.FLAGS & 512) && Math.hypot(r.X - e.BX, r.Y - e.BY_) < 64 && Math.abs(r.Z - (e.BZ - 1)) < 30) arrived = i;
    }
    // (unsteered, the knock puts it down 74 from the landing on q3dm17; steered, a few units)
    assert(arrived !== null && steer && Math.hypot(steer.RJ_X - e.BX, steer.RJ_Y - e.BY_) < 1 && landed < 32,
      `a sloping pad's throw ${Math.hypot(e.BX - e.AX, e.BY_ - e.AY).toFixed(0)} across, knocked 6 degrees off, is steered for its landing (${steer ? 'the landing' : 'nothing'}) and comes down ${landed?.toFixed(0)} from it (${arrived} tics)`);
    await db.exec(`UPDATE ents SET flags = BIN_AND(flags, BIN_NOT(64)) WHERE id = ${pe}`);
    await db.exec(`UPDATE ents SET respawn_time = 0, health = 1 WHERE classname = 'bot' AND id <> ${b}`);
    await db.exec(`UPDATE ents SET nextthink = 0 WHERE id = ${b}`);
    await db.exec(`DELETE FROM ents WHERE id = ${tgt}`);
  }
}

// BotChangeViewAngles: the view turns toward the aim by the character's view factor's share of the angle left,
// 240 a second at most at least; and FireWeapon shoots where the view looks. A bot facing 60 degrees off its
// enemy, its aim made perfect, fires a rail along its view, not at the enemy; its view then closes on the
// enemy a share at a time, and once on it the rail goes where it aims
{
  const [me] = await q(`SELECT e.bot, b.skill FROM ents e JOIN bot_defs b ON b.name = e.bot WHERE e.id = ${b}`);
  const b2 = bots[1].ID;
  for (const id of [b, b2]) if ((await q(`SELECT deadflag FROM ents WHERE id = ${id}`))[0].DEADFLAG) await db.exec(`EXECUTE PROCEDURE bot_respawn(${id})`);
  const node = (await q('SELECT FIRST 1 x, y, z FROM waypoints w WHERE EXISTS (SELECT 1 FROM waypoints o WHERE ABS(o.z - w.z) < 4 AND ABS(o.y - w.y) < 4 AND o.x - w.x BETWEEN 250 AND 350) ORDER BY id'))[0];
  if (!node) console.log('(no room for the view check)');
  else {
    const saved = (await q(`SELECT ckey, val FROM bot_chatchar WHERE bot = '${me.BOT.trim()}' AND skill = ${me.SKILL} AND ckey STARTING WITH 'aim_accuracy'`));
    await db.exec(`DELETE FROM bot_chatchar WHERE bot = '${me.BOT.trim()}' AND skill = ${me.SKILL} AND ckey STARTING WITH 'aim_accuracy'`);
    await db.exec(`INSERT INTO bot_chatchar (bot, skill, ckey, val) VALUES ('${me.BOT.trim()}', ${me.SKILL}, 'aim_accuracy', 1)`);
    await db.exec(`UPDATE ents SET x = ${node.X}, y = ${node.Y}, z = ${node.Z}, vx = 0, vy = 0, vz = 0, yaw = 60, ideal_yaw = 0, pitch = 0, ideal_pitch = 0, view_factor = 0.5, yaw_speed = 24,
                   weapons = BIN_OR(weapons, 64), weapon = 64, ammo7 = 20, enemy_id = ${b2}, health = 100, nextthink = 1e9 WHERE id = ${b}`);
    await db.exec(`UPDATE ents SET x = ${node.X + 300}, y = ${node.Y}, z = ${node.Z}, vx = 0, vy = 0, vz = 0, health = 1000, nextthink = 1e9 WHERE id = ${b2}`);
    for (const id of [b, b2]) await db.exec(`EXECUTE PROCEDURE link_ent(${id})`);
    const rail = async () => {
      const f0 = (await q('SELECT COALESCE(MAX(id), 0) m FROM fx_events'))[0].M;
      await db.exec(`EXECUTE PROCEDURE bot_fire(${b})`);
      const [r] = await q(`SELECT x, y, x2, y2 FROM fx_events WHERE id > ${f0} AND kind = 4`);
      return r ? (Math.atan2(r.Y2 - r.Y, r.X2 - r.X) * 180) / Math.PI : null;
    };
    const off = await rail();
    const yaws = [];
    for (let i = 0; i < 6; i++) { await db.exec(`EXECUTE PROCEDURE change_yaw(${b})`); yaws.push((await q(`SELECT yaw FROM ents WHERE id = ${b}`))[0].YAW); }
    const on = await rail();
    // (60 → 36, by the cap of 24 a think; then halves: 18, 9, 4.5 …)
    assert(off !== null && Math.abs(off - 60) < 1 && Math.abs(yaws[0] - 36) < 0.01 && Math.abs(yaws[1] - 18) < 0.01 && Math.abs(yaws[2] - 9) < 0.01 && Math.abs(on) < 2,
      `a bot's rail goes where it looks: 60 degrees off its enemy it fires at ${off?.toFixed(1)}; its view turns ${yaws.map((y) => y.toFixed(1)).join(', ')} (half the angle left a think, 24 at most), then the rail goes at ${on?.toFixed(1)}`);
    await db.exec(`DELETE FROM bot_chatchar WHERE bot = '${me.BOT.trim()}' AND skill = ${me.SKILL} AND ckey = 'aim_accuracy'`);
    for (const r of saved) await db.exec(`INSERT INTO bot_chatchar (bot, skill, ckey, val) VALUES ('${me.BOT.trim()}', ${me.SKILL}, '${r.CKEY.trim()}', ${r.VAL})`);
    await db.exec(`UPDATE ents SET nextthink = 0, enemy_id = NULL, health = 100, view_factor = COALESCE((SELECT c.val FROM bot_chatchar c WHERE c.bot = '${me.BOT.trim()}' AND c.skill = ${me.SKILL} AND c.ckey = 'view_factor'), 1) WHERE id IN (${b}, ${b2})`);
  }
}

// joining and leaving mid-game: addbot at a skill, one of each; kick, and nothing is left pointing at it
{
  const absent = (await q("SELECT name FROM bot_defs d WHERE NOT EXISTS (SELECT 1 FROM ents e WHERE e.classname = 'bot' AND e.bot = d.name) ORDER BY name"))[0].NAME.trim();
  await db.exec(`EXECUTE PROCEDURE add_bot('${absent}', 4)`);
  await db.exec(`EXECUTE PROCEDURE add_bot('${absent}', 4)`);
  await db.exec("EXECUTE PROCEDURE add_bot('Nobody', 4)");
  const added = await q(`SELECT e.id, e.health, e.cluster, d.skill FROM ents e JOIN bot_defs d ON d.name = e.bot WHERE e.classname = 'bot' AND e.bot = '${absent}'`);
  const n = (await q('SELECT num_bots n FROM game'))[0].N;
  assert(added.length === 1 && added[0].HEALTH > 0 && added[0].CLUSTER !== null && added[0].SKILL === 4 && n === bots.length + 1,
    `${absent} joins mid-game at skill 4, once (${n} bots now; an unknown name is nothing)`);
  // something of it for the kick to clear: a rocket in flight, a bot after it, our view on it
  const id = added[0].ID;
  await db.exec(`EXECUTE PROCEDURE launch_missile(${id}, 'rocket', 'models/ammo/rocket/rocket.md3', 0, 0, 2000, 1, 0, 0, 900, 100, 100, 120, 0, 10)`);
  await db.exec(`UPDATE ents SET enemy_id = ${id} WHERE id = ${bots[0].ID}`);
  await db.exec(`UPDATE player SET follow_id = ${id} WHERE id = 1`);
  await db.exec(`EXECUTE PROCEDURE kick_bot('${absent}')`);
  const left = (await q(`SELECT (SELECT COUNT(*) FROM ents WHERE id = ${id} OR owner_id = ${id}) e, (SELECT COUNT(*) FROM ents WHERE enemy_id = ${id}) en,
                         (SELECT follow_id FROM player) f, (SELECT num_bots FROM game) n FROM rdb$database`))[0];
  const said = (await q('SELECT FIRST 3 msg FROM messages ORDER BY id DESC')).map((m) => m.MSG);
  assert(left.E === 0 && left.EN === 0 && left.F === null && left.N === bots.length && said.includes(`${absent} was kicked.`),
    `${absent} is kicked: gone with its rocket, nobody's enemy or view (${said.join(' / ')})`);
  await tic();
}

// the chat files are in, and a line comes out whole (variables filled, random strings drawn, no marks left)
{
  const n = (await q('SELECT (SELECT COUNT(*) FROM bot_chat) c, (SELECT COUNT(*) FROM bot_rnd) r, (SELECT COUNT(*) FROM bot_chatchar) k FROM rdb$database'))[0];
  assert(n.C > 500 && n.R > 1000 && n.K > 100, `the bots' chat files are loaded (${n.C} lines, ${n.R} random strings, ${n.K} characteristics)`);
  const bot = (await q("SELECT FIRST 1 id, bot FROM ents WHERE classname = 'bot' ORDER BY id"))[0];
  const lines = [];
  for (const type of ['game_enter', 'level_start', 'kill_insult', 'death_praise', 'random_misc', 'random_insult', 'level_end_victory', 'hit_nokill']) {
    for (let i = 0; i < 4; i++) {
      await db.exec(`EXECUTE PROCEDURE bot_say(${bot.ID}, '${type}', 'Visor', 'Grunt', NULL, 'Major', 'Arena Gate', 'Railgun')`);
      lines.push((await q('SELECT FIRST 1 msg FROM messages ORDER BY id DESC'))[0].MSG);
    }
  }
  const bad = lines.filter((l) => !l.startsWith(bot.BOT.trim() + ': ') || /[{}~^]/.test(l));
  assert(bad.length === 0, `${lines.length} lines said whole, e.g. "${lines[0]}" (bad: ${bad.slice(0, 2).join(' | ') || 'none'})`);
}
// typing (AINode_Stand, EF_TALK): a bot with a line to say stands two seconds with the balloon over its head, and
// the line comes when they are over; and a bot that is no easy fragger lets one be who is typing
{
  const [me] = await q(`SELECT e.bot, b.skill FROM ents e JOIN bot_defs b ON b.name = e.bot WHERE e.id = ${b}`);
  const setChar = async (k, v) => {
    await db.exec(`DELETE FROM bot_chatchar WHERE bot = '${me.BOT.trim()}' AND skill = ${me.SKILL} AND ckey = '${k}'`);
    if (v !== null && v !== undefined) await db.exec(`INSERT INTO bot_chatchar (bot, skill, ckey, val) VALUES ('${me.BOT.trim()}', ${me.SKILL}, '${k}', ${v})`);
  };
  const saved = Object.fromEntries((await q(`SELECT ckey, val FROM bot_chatchar WHERE bot = '${me.BOT.trim()}' AND skill = ${me.SKILL} AND ckey IN ('enterexitgame', 'easy_fragger')`)).map((r) => [r.CKEY.trim(), r.VAL]));
  if ((await q(`SELECT deadflag FROM ents WHERE id = ${b}`))[0].DEADFLAG) await db.exec(`EXECUTE PROCEDURE bot_respawn(${b})`);
  // (two nodes 250 to 350 apart with nothing between their eyes, the first of them no place that carries one
  // off, a jump pad or a mover: a bot held there three tics stays; none such among those in sight fails below)
  let node = null, clear = 0;
  await db.exec("UPDATE ents SET nextthink = 1e9, flags = BIN_OR(flags, 64) WHERE classname = 'bot'");
  for (const c of await q('SELECT FIRST 40 w.x, w.y, w.z, o.x ox, o.y oy, o.z oz FROM waypoints w JOIN waypoints o ON ABS(o.z - w.z) < 4 AND ABS(o.y - w.y) < 4 AND o.x - w.x BETWEEN 250 AND 350 ORDER BY w.id, o.id')) {
    if ((await q(`SELECT fraction f FROM trace_move(NULL, 0,0,0,0,0,0, ${c.X}, ${c.Y}, ${c.Z + 26}, ${c.OX}, ${c.OY}, ${c.OZ + 26}, 1)`))[0].F !== 1) continue;
    clear++;
    await db.exec(`UPDATE ents SET x = ${c.X}, y = ${c.Y}, z = ${c.Z}, vx = 0, vy = 0, vz = 0 WHERE id = ${b}`);
    await db.exec(`EXECUTE PROCEDURE link_ent(${b})`);
    for (let i = 0; i < 3; i++) { await db.exec(`EXECUTE PROCEDURE touch_triggers(${b})`); await tic(); }
    const [at] = await q(`SELECT x, y, z, health FROM ents WHERE id = ${b}`);
    if (at.HEALTH > 0 && Math.hypot(at.X - c.X, at.Y - c.Y) < 1 && Math.abs(at.Z - c.Z) < 4) { node = c; break; }
    if (at.HEALTH <= 0) await db.exec(`EXECUTE PROCEDURE bot_respawn(${b})`);
  }
  const [was] = await q(`SELECT x, y, z, yaw, flags FROM ents WHERE id = ${pe}`);
  if (!node && clear) assert(false, `the typing check: none of ${clear} spots in sight of another keeps a held bot`);
  else if (!node) console.log('(no room for the typing check)');
  else {
    await db.exec("UPDATE ents SET nextthink = 1e9, flags = BIN_OR(flags, 64) WHERE classname = 'bot'");
    await db.exec(`UPDATE ents SET flags = BIN_OR(flags, 64), x = ${node.OX}, y = ${node.OY}, z = ${node.OZ}, yaw = 180, vx = 0, vy = 0, vz = 0 WHERE id = ${pe}`);
    await db.exec(`UPDATE ents SET x = ${node.X}, y = ${node.Y}, z = ${node.Z}, yaw = 0, ideal_yaw = 0, vx = 0, vy = 0, vz = 0, flags = BIN_OR(flags, 512), enemy_id = NULL, goal_id = NULL, health = 100,
                    last_chat = -100, quad_finished = 0, haste_finished = 0, invis_finished = 0, regen_finished = 0, enviro_finished = 0 WHERE id = ${b}`);
    for (const id of [b, pe]) await db.exec(`EXECUTE PROCEDURE link_ent(${id})`);
    await setChar('enterexitgame', 1);
    const m0 = (await q('SELECT COALESCE(MAX(id), 0) m FROM messages'))[0].M;
    await db.exec(`EXECUTE PROCEDURE bot_chat_event(${b}, 'game_enter', NULL, 0)`);
    const [s1] = await q(`SELECT BIN_AND(e.effects, 4194304) talk, e.talk_until - g.time_ left_, e.talk_line line, (SELECT COUNT(*) FROM messages m WHERE m.id > ${m0}) said FROM ents e, game g WHERE e.id = ${b}`);
    await db.exec(`UPDATE ents SET nextthink = 0 WHERE id = ${b}`);
    for (let i = 0; i < 12; i++) await tic();
    const [s2] = await q(`SELECT BIN_AND(e.effects, 4194304) talk, e.x, e.y, (SELECT COUNT(*) FROM messages m WHERE m.id > ${m0}) said FROM ents e WHERE e.id = ${b}`);
    const balloon = (await db.query('SELECT * FROM frame_all(0, 2147483647, 2147483647, 0)', [], { rowMode: 'array' })).rows.some((r) => r[0] === 2 && r[1] === b && (r[5] & 4194304));
    let line = null, tics = 12;
    for (; tics < 60 && !line; tics++) { await tic(); line = (await q(`SELECT FIRST 1 msg FROM messages WHERE id > ${m0} ORDER BY id`))[0]?.MSG.trim() ?? null; }
    const [s3] = await q(`SELECT BIN_AND(e.effects, 4194304) talk, e.talk_until u FROM ents e WHERE e.id = ${b}`);
    assert(s1.TALK && Math.abs(s1.LEFT_ - 2) < 0.01 && s1.SAID === 0 && s1.LINE?.startsWith(me.BOT.trim() + ': ') && s2.TALK && s2.SAID === 0 && Math.hypot(s2.X - node.X, s2.Y - node.Y) < 1
      && line === s1.LINE.trim() && tics >= 38 && tics <= 46 && !s3.TALK && s3.U === null,
      `a bot with a line to say stands typing, the balloon up${balloon ? ' (in the frame too)' : ''}, and says it ${tics} tics on: ${line}`);
    // we are typing, in its sight
    await db.exec(`UPDATE ents SET nextthink = 1e9, enemy_id = NULL, x = ${node.X}, y = ${node.Y}, z = ${node.Z}, yaw = 0 WHERE id = ${b}`);
    await db.exec(`EXECUTE PROCEDURE link_ent(${b})`);
    await db.exec(`UPDATE ents SET flags = BIN_AND(flags, BIN_NOT(64)) WHERE id = ${pe}`);
    const sees = (await q(`SELECT visible(${b}, ${pe}) v FROM rdb$database`))[0].V;
    const target = async () => (await q(`SELECT bot_find_target(${b}) t FROM rdb$database`))[0].T;
    await db.exec('EXECUTE PROCEDURE player_talk(1)');
    const up = (await q(`SELECT BIN_AND(effects, 4194304) talk FROM ents WHERE id = ${pe}`))[0].TALK;
    await setChar('easy_fragger', 0); const polite = await target();
    await setChar('easy_fragger', 1); const rude = await target();
    await db.exec('EXECUTE PROCEDURE player_talk(0)');
    await setChar('easy_fragger', 0); const done = await target();
    if (!sees) console.log('(the typing check: the bot does not see us there)');
    else assert(up && polite === null && rude === pe && done === pe,
      `we are typing, the balloon up: a bot that is no easy fragger lets us be (${polite}), an easy fragger does not (${rude}); the line sent, we are its enemy (${done})`);
    for (const k of ['enterexitgame', 'easy_fragger']) await setChar(k, saved[k] ?? null);
    await db.exec(`UPDATE ents SET x = ${was.X}, y = ${was.Y}, z = ${was.Z}, yaw = ${was.YAW}, flags = ${was.FLAGS} WHERE id = ${pe}`);
    await db.exec(`EXECUTE PROCEDURE link_ent(${pe})`);
    await db.exec(`UPDATE ents SET last_chat = -100, enemy_id = NULL WHERE id = ${b}`);
  }
}
// TossClientItems: a bot killed with the rocket launcher in hand and the quad running drops both; they fly,
// bounce and rest near where it died; the quad gives what it had left, and a dropped item taken is gone
{
  await db.exec("UPDATE ents SET nextthink = 1e9 WHERE classname = 'bot'");
  const t0 = (await q('SELECT time_ t FROM game'))[0].T;
  const last = (await q('SELECT MAX(id) m FROM ents'))[0].M;
  // (a spawn spot away from us and a facing with floor where both land, 100 to 250 out at the facing and 45 degrees off it:
  // over the void they fall, as they would in the game)
  let place = null;
  const us = (await q(`SELECT x, y FROM ents WHERE id = ${pe}`))[0];
  for (const sp of (await q("SELECT x, y, z FROM ents WHERE classname = 'info_player_deathmatch' ORDER BY id")).filter((sp) => Math.hypot(sp.X - us.X, sp.Y - us.Y) > 500)) {
    for (let yaw = 0; yaw < 360 && !place; yaw += 45) {
      let ok = true;
      for (const a of [yaw, yaw + 45]) for (const r of [100, 175, 250]) {
        const x = sp.X + Math.cos(a * Math.PI / 180) * r, y = sp.Y + Math.sin(a * Math.PI / 180) * r;
        const f = (await q(`SELECT fraction f, startsolid s FROM trace_move(NULL, 0,0,0,0,0,0, ${x}, ${y}, ${sp.Z + 30}, ${x}, ${y}, ${sp.Z - 60}, 1)`))[0];
        if (f.F >= 1 || f.S) ok = false;
      }
      if (ok) place = [sp.X, sp.Y, sp.Z + 9, yaw];
    }
    if (place) break;
  }
  if (place) { await db.exec(`UPDATE ents SET x = ${place[0]}, y = ${place[1]}, z = ${place[2]}, yaw = ${place[3]}, vx = 0, vy = 0, vz = 0 WHERE id = ${b}`); await db.exec(`EXECUTE PROCEDURE link_ent(${b})`); }
  await db.exec(`UPDATE ents SET weapons = BIN_OR(weapons, 16), weapon = 16, ammo5 = 10, quad_finished = ${t0 + 12.5}, haste_finished = 0, invis_finished = 0, regen_finished = 0, enviro_finished = 0, health = 100 WHERE id = ${b}`);
  const at = (await q(`SELECT x, y, z FROM ents WHERE id = ${b}`))[0];
  await db.exec(`EXECUTE PROCEDURE bot_die(${b}, ${pe}, 6)`);
  const thrown = await q(`SELECT id, TRIM(item) item, count_, vz, nextthink FROM ents WHERE classname = 'item' AND think = 'remove' AND id > ${last} ORDER BY id`);
  // (they settle in a second or two; one that falls to a floor below takes longer)
  for (let i = 0; i < 80; i++) {
    await tic();
    if (i >= 20 && i % 5 === 0 && (await q(`SELECT COUNT(*) n FROM ents WHERE classname = 'item' AND id > ${last} AND BIN_AND(flags, 512) = 0`))[0].N === 0) break;
  }
  const lie = await q(`SELECT id, TRIM(item) item, x, y, z, flags, solid FROM ents WHERE classname = 'item' AND id > ${last} ORDER BY id`);
  const gun = lie.find((r) => r.ITEM === 'weapon_rocketlauncher'), quad = lie.find((r) => r.ITEM === 'item_quad');
  const near = (r) => r && Math.hypot(r.X - at.X, r.Y - at.Y) < 300 && (r.FLAGS & 512) && r.SOLID === 1;
  assert(thrown.length === 2 && thrown.every((r) => r.VZ > 140 && Math.abs(r.NEXTTHINK - t0 - 30) < 0.2) && thrown.find((r) => r.ITEM === 'item_quad')?.COUNT_ === 12 && near(gun) && near(quad),
    `a dead bot drops its gun and its quad (12 s left): ${thrown.length} thrown${place ? '' : ' (no floor found)'}; ${lie.map((r) => `${r.ITEM} ${Math.hypot(r.X - at.X, r.Y - at.Y).toFixed(0)} away, ${r.FLAGS & 512 ? 'resting' : 'moving'}`).join('; ')}`);
  if (quad) {
    await db.exec(`UPDATE ents SET x = ${quad.X}, y = ${quad.Y}, z = ${quad.Z + 10} WHERE id = ${pe}`);
    await db.exec(`EXECUTE PROCEDURE link_ent(${pe})`);
    await tic(); await tic();
    const left = (await q('SELECT p.quad_finished - g.time_ l FROM player p, game g'))[0].L;
    const gone = (await q(`SELECT COUNT(*) n FROM ents WHERE id = ${quad.ID}`))[0].N;
    assert(left > 11 && left <= 12 && gone === 0, `we take the dropped quad: ${left.toFixed(1)} s of it, and it is gone (${gone === 0})`);
    await db.exec('UPDATE player SET quad_finished = 0');
  }
  // G_RunItem: one thrown into the void (a CONTENTS_NODROP brush, on the maps that have one) is gone when it gets there
  // (open air over it down into it: q3dm7's lies under the lava pit's floor, nothing falls in)
  const nd = (await q('SELECT FIRST 1 (minx + maxx) / 2 x, (miny + maxy) / 2 y, maxz z FROM brushes WHERE contents < 0 ORDER BY (maxx - minx) * (maxy - miny) DESC'))[0];
  const open = nd && (await q(`SELECT startsolid s, fraction f FROM trace_move(NULL, -15, -15, -15, 15, 15, 15, ${nd.X}, ${nd.Y}, ${nd.Z + 40}, ${nd.X}, ${nd.Y}, ${nd.Z - 8}, 1)`))[0];
  if (nd && open.S === 0 && open.F >= 1) {
    const holder = bots[1].ID;
    await db.exec(`UPDATE ents SET x = ${nd.X}, y = ${nd.Y}, z = ${nd.Z + 40}, vx = 0, vy = 0, vz = 0 WHERE id = ${holder}`);
    const last2 = (await q('SELECT MAX(id) m FROM ents'))[0].M;
    await db.exec(`EXECUTE PROCEDURE drop_item(${holder}, 'weapon_railgun', 0, 0)`);
    const made = (await q(`SELECT COUNT(*) n FROM ents WHERE classname = 'item' AND id > ${last2}`))[0].N;
    for (let i = 0; i < 20; i++) await tic();
    const left = (await q(`SELECT COUNT(*) n FROM ents WHERE classname = 'item' AND id > ${last2}`))[0].N;
    assert(made === 1 && left === 0, `a gun thrown over the void is removed in the nodrop brush below (${made} thrown, ${left} left)`);
    await db.exec(`EXECUTE PROCEDURE bot_respawn(${holder})`);
  }
  await db.exec("UPDATE ents SET nextthink = (SELECT time_ FROM game) WHERE classname = 'bot'");
}

// BotGetActivateGoal: a bot whose way to an item is through a door a button opens goes and presses the button,
// comes back through the door and takes the item (q3dm7: the shells, rockets and red armour under the floor
// plate, the button on the wall of the room above). Put by the plate (off it: the bot is to come back for it,
// not ride it down), the rest of the arena held still, the item its goal throughout
{
  const [de] = await q(`SELECT FIRST 1 e.a, e.door_id, e.act_id, w.x, w.y, w.z FROM wp_edges e JOIN waypoints w ON w.id = e.a JOIN ents a ON a.id = e.act_id
                         JOIN ents d ON d.id = e.door_id WHERE a.classname = 'func_button' AND e.kind = 3 AND w.z > d.z + d.maxz + 30 ORDER BY w.z, e.a`);
  if (de) {
    // the item: one the graph reaches from there only through the door
    const fwd = new Map();
    for (const e of await q('SELECT a, b FROM wp_edges WHERE door_id IS NULL')) (fwd.get(e.A) ?? fwd.set(e.A, []).get(e.A)).push(e.B);
    const seen = new Set([de.A]), st = [de.A];
    while (st.length) { const n = st.pop(); for (const m of fwd.get(n) ?? []) if (!seen.has(m)) { seen.add(m); st.push(m); } }
    const behind = (await q("SELECT w.id, w.ent_id, TRIM(e.item) item FROM waypoints w JOIN ents e ON e.id = w.ent_id WHERE w.kind = 2 AND e.solid = 1")).filter((n) => !seen.has(n.ID));
    const b = bots[0].ID, want = behind[0];
    await db.exec(`UPDATE ents SET nextthink = 1e9 WHERE classname = 'bot' AND id <> ${b}`);
    await db.exec(`UPDATE ents SET flags = BIN_OR(flags, 64) WHERE id = ${pe}`);
    await db.exec(`EXECUTE PROCEDURE bot_respawn(${b})`);
    await db.exec(`UPDATE ents SET x = ${de.X}, y = ${de.Y}, z = ${de.Z}, vx = 0, vy = 0, vz = 0, nextthink = (SELECT time_ FROM game) WHERE id = ${b}`);
    await db.exec(`EXECUTE PROCEDURE link_ent(${b})`);
    let went = false, pressed = -1, got = -1;
    for (let i = 0; i < 900 && got < 0; i++) {
      await db.exec(`UPDATE ents SET goal_id = ${want.ENT_ID}, nbg_id = NULL, nbg_check = 1e9, enemy_id = NULL, health = 100 WHERE id = ${b}`);
      await tic();
      const [s] = await q(`SELECT e.act_id, (SELECT mv_state FROM ents WHERE id = ${de.ACT_ID}) bst, (SELECT solid FROM ents WHERE id = ${want.ENT_ID}) isol FROM ents e WHERE e.id = ${b}`);
      if (s.ACT_ID === de.ACT_ID) went = true;
      if (pressed < 0 && s.BST !== 1) pressed = i;
      if (s.ISOL !== 1) got = i;
    }
    assert(went && pressed >= 0 && got > pressed,
      `a bot after the ${want.ITEM} behind door ${de.DOOR_ID} goes for its button (${went}), presses it (tic ${pressed}) and comes back for it (tic ${got})`);
    await db.exec(`UPDATE ents SET flags = BIN_AND(flags, BIN_NOT(64)) WHERE id = ${pe}`);
    await db.exec(`UPDATE ents SET nextthink = (SELECT time_ FROM game), goal_id = NULL WHERE classname = 'bot'`);
  }
}

// BotWantsToCamp, BotGoCamp: a camper with a rocket launcher goes to an info_camp within 1.5 s of it and stays
// there, looking about (BotRoamGoal) and crouching now and then; none without the gun, none for a spot too far
{
  const [me] = await q(`SELECT e.bot, b.skill FROM ents e JOIN bot_defs b ON b.name = e.bot WHERE e.id = ${b}`);
  const setChar = async (k, v) => {
    await db.exec(`DELETE FROM bot_chatchar WHERE bot = '${me.BOT.trim()}' AND skill = ${me.SKILL} AND ckey = '${k}'`);
    if (v !== null) await db.exec(`INSERT INTO bot_chatchar (bot, skill, ckey, val) VALUES ('${me.BOT.trim()}', ${me.SKILL}, '${k}', ${v})`);
  };
  const saved = Object.fromEntries((await q(`SELECT ckey, val FROM bot_chatchar WHERE bot = '${me.BOT.trim()}' AND skill = ${me.SKILL} AND ckey IN ('camper', 'croucher')`)).map((r) => [r.CKEY.trim(), r.VAL]));
  // a node 250 to 400 units from another, a walk of a few nodes away
  const pair = (await q(`SELECT FIRST 1 a.id a, a.x ax, a.y ay, a.z az, c.id c, c.x cx, c.y cy, c.z cz FROM waypoints a JOIN waypoints c ON c.id <> a.id
                          WHERE ABS(c.z - a.z) < 8 AND (c.x - a.x) * (c.x - a.x) + (c.y - a.y) * (c.y - a.y) BETWEEN 62500 AND 160000
                            AND wp_route(a.id, c.id, 0) IS NOT NULL ORDER BY a.id`))[0];
  if (!pair) console.log('(no pair of nodes for the camp test)');
  else {
    await db.exec(`UPDATE ents SET st = 'dead', deadflag = 1, health = 0, solid = 0, respawn_time = 1e9, enemy_id = NULL WHERE classname = 'bot' AND id <> ${b}`);
    await db.exec(`UPDATE ents SET flags = BIN_OR(flags, 64) WHERE id = ${pe}`);   // notarget: nothing to fight
    const spotId = (await q(`SELECT id FROM spawn_ent('info_camp', ${pair.CX}, ${pair.CY}, ${pair.CZ})`))[0].ID;
    await db.exec(`UPDATE ents SET solid = 0, model_id = NULL WHERE id = ${spotId}`);
    const place = async (weapons) => {
      if ((await q(`SELECT deadflag FROM ents WHERE id = ${b}`))[0].DEADFLAG) await db.exec(`EXECUTE PROCEDURE bot_respawn(${b})`);
      await db.exec(`UPDATE ents SET x = ${pair.AX}, y = ${pair.AY}, z = ${pair.AZ}, vx = 0, vy = 0, vz = 0, health = 100, armor = 0, weapons = ${weapons}, weapon = 2, ammo2 = 100, ammo5 = 50,
                     quad_finished = 0, nextthink = 0, flags = BIN_OR(flags, 512), enemy_id = NULL, st = 'run', goal_id = NULL, nbg_id = NULL, nbg_check = NULL,
                     camp_id = NULL, camp_time = -1e6, attack_crouch = NULL WHERE id = ${b}`);
      await db.exec(`EXECUTE PROCEDURE link_ent(${b})`);
      await db.exec(`DELETE FROM bot_routes WHERE ent_id = ${b}`);
    };
    await setChar('camper', 1); await setChar('croucher', 1);
    // without a good gun: no camping
    await place(3);
    for (let i = 0; i < 20; i++) await tic();
    const noGun = (await q(`SELECT camp_id FROM ents WHERE id = ${b}`))[0].CAMP_ID;
    // with the rocket launcher: there, and it stays
    await place(19);
    let chose = null, there = null, stayed = 0, crouchedThere = 0, away = 0;
    const yaws = new Set();
    for (let i = 0; i < 240; i++) {
      await tic();
      const r = (await q(`SELECT e.x, e.y, e.z, e.yaw, e.maxz, e.camp_id, e.camp_until - ${'now_()'} lft FROM ents e WHERE e.id = ${b}`))[0];
      chose ??= r.CAMP_ID === spotId ? i : null;
      const d = Math.hypot(r.X - pair.CX, r.Y - pair.CY, r.Z - pair.CZ);
      if (there === null && d < 60) there = i;
      else if (there !== null) {
        if (d < 60) { stayed++; yaws.add(Math.round(r.YAW)); if (r.MAXZ === 16) crouchedThere++; } else away++;
      }
    }
    const left = (await q(`SELECT camp_until - now_() l FROM ents WHERE id = ${b}`))[0].L;
    assert(noGun === null && chose !== null && chose < 20 && there !== null && stayed > 60 && away === 0 && left > 9e4,
      `a camper with the rocket launcher camps at an info_camp ${Math.hypot(pair.CX - pair.AX, pair.CY - pair.AY).toFixed(0)} away (not with the machinegun: ${noGun}; chose it at tic ${chose}, there at ${there}, stayed ${stayed} tics, left ${away}; for ever at camper 1)`);
    assert(yaws.size >= 3 && crouchedThere > 0, `camping, it looks about and crouches (${yaws.size} headings, crouched ${crouchedThere} tics)`);
    // a spot too far (over 1.5 s): not taken
    await db.exec(`UPDATE ents SET x = ${pair.AX + (pair.AX - pair.CX) * 3}, y = ${pair.AY + (pair.AY - pair.CY) * 3} WHERE id = ${spotId}`);
    await db.exec(`UPDATE ents SET camp_id = NULL, camp_time = -1e6 WHERE id = ${b}`);
    const far = (await q(`SELECT bot_wants_to_camp(${b}) c FROM rdb$database`))[0].C;
    await setChar('camper', 0.05);
    await db.exec(`UPDATE ents SET x = ${pair.CX}, y = ${pair.CY} WHERE id = ${spotId}`);
    const shy = (await q(`SELECT bot_wants_to_camp(${b}) c FROM rdb$database`))[0].C;
    assert(far === null && shy === null, `no camping for a spot over 1.5 s away (${far}) nor with a camper under 0.1 (${shy})`);
    await setChar('camper', saved.camper ?? null); await setChar('croucher', saved.croucher ?? null);
    await db.exec(`UPDATE ents SET camp_id = NULL, attack_crouch = NULL WHERE id = ${b}`);
    await db.exec(`DELETE FROM ents WHERE id = ${spotId}`);
    await db.exec(`UPDATE ents SET flags = BIN_AND(flags, BIN_NOT(64)) WHERE id = ${pe}`);
    await db.exec(`UPDATE ents SET respawn_time = 0, health = 1 WHERE classname = 'bot' AND id <> ${b}`);
  }
}

let chats = 0;
const talkers = new RegExp(`^(${bots.map((b) => b.BOT.trim()).join('|')}): `);
let lastMsg = 0;

// a minute of play: the bots keep fragging each other, nobody is stuck in the void
const padEdges = (await q('SELECT COUNT(*) n FROM wp_edges WHERE kind = 1'))[0].N;
let flew = 0, crouched = 0, crouchAnim = 0;
let t0 = performance.now();
for (let i = 0; i < 600; i++) {
  await tic(2);
  if (i % 3 === 0) for (const m of await q(`SELECT id, msg FROM messages WHERE id > ${lastMsg} ORDER BY id`)) { lastMsg = m.ID; if (talkers.test(m.MSG)) { chats++; if (chats <= 3) console.log('chat', m.MSG); } }
  if (padEdges && i % 2 === 0) flew += (await q("SELECT COUNT(*) n FROM ents WHERE classname = 'bot' AND health > 0 AND vz > 450 AND BIN_AND(flags, 512) = 0"))[0].N;
  if (i % 2 === 1) {
    const [c] = await q("SELECT COUNT(*) n, SUM(IIF(legs_anim IN (13, 23) AND viewheight = 12, 1, 0)) a FROM ents WHERE classname = 'bot' AND health > 0 AND maxz = 16");
    crouched += c.N; crouchAnim += c.A ?? 0;
  }
}
console.log(`1200 tics in ${(performance.now() - t0).toFixed(0)} ms`);
assert(chats > 0, `the bots talked during the minute (${chats} lines)`);
if (padEdges >= 6) assert(flew > 0, `the bots took the jump pads (${padEdges} pad edges, airborne with upward speed ${flew} times)`);
const board = await q('SELECT * FROM scoreboard');
console.log('scores', board.map((r) => `${r.NAME.trim()} ${r.FRAGS}/${r.DEATHS}`).join(', '));
const total = board.reduce((a, r) => a + r.FRAGS, 0);
assert(total !== 0 || board.some((r) => r.DEATHS > 0), 'frags were scored during a minute of play');
// BotAttackMove's MOVE_JUMP: the characters that jump (Daemia, Visor, Grunt …) hop in their fights
const jumpers = (await q("SELECT COUNT(*) n FROM ents e JOIN bot_defs b ON b.name = e.bot JOIN bot_chatchar c ON c.bot = e.bot AND c.skill = b.skill AND c.ckey = 'jumper' WHERE e.classname = 'bot' AND c.val >= 0.5"))[0].N;
const hopped = (await q("SELECT COUNT(*) n FROM ents WHERE classname = 'bot' AND attack_jump IS NOT NULL"))[0].N;
if (jumpers > 0 && total > 0) assert(hopped > 0, `the jumpers jumped in their fights (${hopped} of ${jumpers} jumping characters)`);
// and MOVE_CROUCH: the characters that crouch (a croucher of 0.3 or more) crouch in theirs, the box lowered, the crouched legs and eye
const crouchers = (await q("SELECT COUNT(*) n FROM ents e JOIN bot_defs b ON b.name = e.bot JOIN bot_chatchar c ON c.bot = e.bot AND c.skill = b.skill AND c.ckey = 'croucher' WHERE e.classname = 'bot' AND c.val >= 0.3"))[0].N;
if (crouchers > 0 && total > 0) assert(crouched > 0 && crouchAnim >= crouched * 0.8, `the crouchers crouched in their fights (${crouchers} crouching characters, crouched ${crouched} times, ${crouchAnim} with the crouched legs and eye)`);
else console.log(`(crouching: ${crouchers} crouching characters, crouched ${crouched} times)`);
// PM_Footsteps for the bots: their steps are heard as they run (sound events live 40 tics: the last ones)
const botSteps = (await q("SELECT COUNT(*) n FROM sound_events s JOIN ents e ON e.id = s.ent_id WHERE e.classname = 'bot' AND s.snd STARTING WITH 'sound/player/footsteps/'"))[0].N;
assert(botSteps > 0, `the bots' footsteps are heard (${botSteps} in the last two seconds)`);
const lost = (await q("SELECT COUNT(*) n FROM ents WHERE classname = 'bot' AND health > 0 AND cluster IS NULL"))[0].N;
assert(lost === 0, 'no living bot is outside the world');
const msgs = (await q('SELECT msg FROM messages ORDER BY id'));
console.log('console', msgs.map((m) => m.MSG));
await db.close();
console.log(failed ? `${failed} FAILED` : 'all good');
process.exit(failed ? 1 : 0);
