// team-test.mjs – team deathmatch (GT_TEAM): the teams picked and coloured, no friendly fire, the bots
// leave their teammates alone, the team scores, the announcer, the fraglimit and the time limit by team,
// the team leader, its orders and the bots accompanying a teammate (ai_team.c).
//
//   node scripts/team-test.mjs [map]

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
await loadMap(db, pak, res, mapName, { skill: 3, bots: 4, gametype: 3, team: 1 });
const q = async (s) => (await db.query(s)).rows;
const tic = (n = 1) => db.query(`SELECT * FROM q3_tic(${n}, 0, 0, 0, 0, 0, 0, 1, 0)`).then((r) => r.rows[0]);
const pe = (await q('SELECT ent_id e FROM player'))[0].E;
await db.exec(`UPDATE ents SET flags = BIN_OR(flags, 16) WHERE id = ${pe}`);   // we watch, invulnerable
const sounds = async (since) => (await q(`SELECT snd FROM sound_events WHERE id > ${since} ORDER BY id`)).map((r) => r.SND.trim());
const lastSound = async () => (await q('SELECT COALESCE(MAX(id), 0) m FROM sound_events'))[0].M;

// the teams: we asked for red; the bots by PickTeam: the smaller team, and on a tie the one behind, else
// blue: blue, blue, red, blue, so 2 against 3
const all = await q("SELECT id, classname, bot, pteam, pskin FROM ents WHERE classname IN ('player', 'bot') ORDER BY id");
const red = all.filter((e) => e.PTEAM === 1), blue = all.filter((e) => e.PTEAM === 2);
assert(all.find((e) => e.ID === pe).PTEAM === 1 && red.length === 2 && blue.length === 3,
  `the teams: red ${red.map((e) => e.BOT ?? 'You').join(', ')}; blue ${blue.map((e) => e.BOT).join(', ')}`);
assert(all.every((e) => e.PSKIN.trim() === (e.PTEAM === 1 ? 'red' : 'blue')), 'everyone wears the team\'s skin');
let s = await tic();
assert(s.GAMETYPE === 3 && s.TEAM === 1 && s.RED_SCORE === 0 && s.BLUE_SCORE === 0, 'the tic says the game type, our team and the team scores');
const mate = red.find((e) => e.CLASSNAME === 'bot');

// the friend marker (CG_PlayerSprites, cg_drawFriend): a living teammate's row in the frame carries its bit, an
// enemy's does not; the teammate is stood before our eyes for it
{
  const [me] = await q(`SELECT x, y, z, yaw FROM ents WHERE id = ${pe}`);
  const [was] = await q(`SELECT x, y, z FROM ents WHERE id = ${mate.ID}`);
  const foe = all.find((e) => e.CLASSNAME === 'bot' && e.PTEAM !== 1);
  const [fwas] = await q(`SELECT x, y, z FROM ents WHERE id = ${foe.ID}`);
  const rad = me.YAW * Math.PI / 180;
  await db.exec(`UPDATE ents SET x = ${me.X + Math.cos(rad) * 80 - Math.sin(rad) * 20}, y = ${me.Y + Math.sin(rad) * 80 + Math.cos(rad) * 20}, z = ${me.Z} WHERE id = ${mate.ID}`);
  await db.exec(`UPDATE ents SET x = ${me.X + Math.cos(rad) * 80 + Math.sin(rad) * 20}, y = ${me.Y + Math.sin(rad) * 80 - Math.cos(rad) * 20}, z = ${me.Z} WHERE id = ${foe.ID}`);
  for (const id of [mate.ID, foe.ID]) await db.exec(`EXECUTE PROCEDURE link_ent(${id})`);
  const ents = async () => (await db.query('SELECT * FROM frame_all(0, 2147483647, 2147483647, 0)', [], { rowMode: 'array' })).rows.filter((r) => r[0] === 2);
  const bit = (rows, id) => { const r = rows.find((x) => x[1] === id); return r ? (r[5] & 8388608 ? 1 : 0) : -1; };
  const rows = await ents();
  await db.exec('EXECUTE PROCEDURE set_spectator(1)');
  const watching = await ents();
  await db.exec('EXECUTE PROCEDURE set_spectator(0)');
  assert(bit(rows, mate.ID) === 1 && bit(rows, foe.ID) === 0 && bit(watching, mate.ID) !== 1,
    `the friend marker: our teammate's row in the frame has its bit (${bit(rows, mate.ID)}), an enemy's has not (${bit(rows, foe.ID)}), and a spectator sees none (${bit(watching, mate.ID)})`);
  await db.exec(`UPDATE ents SET x = ${was.X}, y = ${was.Y}, z = ${was.Z} WHERE id = ${mate.ID}`);
  await db.exec(`UPDATE ents SET x = ${fwas.X}, y = ${fwas.Y}, z = ${fwas.Z} WHERE id = ${foe.ID}`);
  for (const id of [mate.ID, foe.ID]) await db.exec(`EXECUTE PROCEDURE link_ent(${id})`);
}

// the team overlay (TeamplayInfoMessage, Team_GetLocation): the frame has a row a teammate, ours among them,
// with the place it is at: the nearest target_location in its PVS, looked up once a second
{
  const frame = async () => (await db.query('SELECT * FROM frame_all(0, 2147483647, 2147483647, 0)', [], { rowMode: 'array' })).rows.filter((r) => r[0] === 14);
  const locs = await q('SELECT id, x, y, z, message FROM locations ORDER BY id');
  const names = new Set(locs.map((l) => l.MESSAGE.trim()));
  const place = (row) => String(row[15]).split('\t');
  const put = async (id, l) => { await db.exec(`UPDATE ents SET x = ${l.X}, y = ${l.Y}, z = ${l.Z}, vx = 0, vy = 0, vz = 0 WHERE id = ${id}`); await db.exec(`EXECUTE PROCEDURE link_ent(${id})`); };
  let rows = await frame();
  const me = rows.find((r) => r[1] === pe), it = rows.find((r) => r[1] === mate.ID);
  assert(locs.length > 0 && rows.length === red.length && me && it && place(it)[0] === mate.BOT.trim() && me[2] > 0 && it[2] > 0 && it[4] > 0
    && rows.every((r) => r[7] === Math.max(...locs.map((l) => l.MESSAGE.trim().length)) && (place(r)[1] === '' || names.has(place(r)[1]))),
    `the team overlay: ${locs.length} places on the map, and a row for each of the ${rows.length} of us (${rows.map((r) => `${place(r)[0]} at ${place(r)[1] || 'unknown'}, ${r[2]}/${r[3]}`).join('; ')})`);
  const a = locs[0], b = locs.find((l) => l.MESSAGE.trim() !== a.MESSAGE.trim());
  await tic(21);
  await put(mate.ID, a);
  const atA = place((await frame()).find((r) => r[1] === mate.ID))[1];
  await put(mate.ID, b);
  const soon = place((await frame()).find((r) => r[1] === mate.ID))[1];
  await tic(21);
  await put(mate.ID, b);
  const atB = place((await frame()).find((r) => r[1] === mate.ID))[1];
  const blueOnly = (await q(`SELECT team_location(${blue[0].ID}) l FROM rdb$database`))[0].L;
  assert(atA === a.MESSAGE.trim() && soon === atA && atB === b.MESSAGE.trim() && (blueOnly === null || locs.some((l) => l.ID === blueOnly)),
    `a teammate standing at "${atA}" is there; moved to "${b.MESSAGE.trim()}" it is still said to be at "${soon}" within the second, and at "${atB}" after it`);
}
const foe = blue[0], foe2 = blue[1];

// no friendly fire: a teammate's rocket knocks, it does not hurt; the enemy's hurts
{
  await db.exec(`UPDATE ents SET health = 100, armor = 0, vx = 0, vy = 0, vz = 0 WHERE id IN (${mate.ID}, ${foe.ID})`);
  await db.exec(`EXECUTE PROCEDURE t_damage(${mate.ID}, ${pe}, ${pe}, 50, 50, 0, 7)`);
  await db.exec(`EXECUTE PROCEDURE t_damage(${foe.ID}, ${pe}, ${pe}, 50, 50, 0, 7)`);
  const [m, f] = [(await q(`SELECT health, vx, vy, vz FROM ents WHERE id = ${mate.ID}`))[0], (await q(`SELECT health FROM ents WHERE id = ${foe.ID}`))[0]];
  assert(m.HEALTH === 100 && Math.hypot(m.VX, m.VY, m.VZ) > 100 && f.HEALTH === 50, `no friendly fire: the teammate is knocked (${Math.hypot(m.VX, m.VY, m.VZ).toFixed(0)}) and keeps ${m.HEALTH}, the enemy drops to ${f.HEALTH}`);
}

// the bots: a teammate in full view is no enemy, an enemy is; a teammate in the line of fire holds it
// (BotCheckAttack). On a line through our spot that is clear for 320 units: us at 0, then 150 and 300 out
{
  await db.exec("UPDATE ents SET nextthink = 1e9, enemy_id = NULL WHERE classname = 'bot'");
  for (const e of all.filter((e) => e.CLASSNAME === 'bot' && ![mate.ID, foe.ID, foe2.ID].includes(e.ID))) await db.exec(`UPDATE ents SET st = 'dead', deadflag = 1, health = 0, solid = 0, respawn_time = 1e9 WHERE id = ${e.ID}`);
  // (our own spot, or else a spawn point with such a line: the spawns are random, and one may be in a corner
  // or have another player in the way)
  let spot = null, dir = null;
  const spots = [...await q(`SELECT x, y, z FROM ents WHERE id = ${pe}`), ...await q("SELECT x, y, z + 25 z FROM ents WHERE classname = 'info_player_deathmatch' ORDER BY id")];
  for (const sp of spots) {
    for (let yaw = 0; yaw < 360 && !dir; yaw += 22.5) {
      const c = Math.cos(yaw * Math.PI / 180), sn = Math.sin(yaw * Math.PI / 180);
      const t = (await q(`SELECT fraction f, startsolid ss FROM trace_move(${sp === spots[0] ? pe : "NULL"}, -15,-15,-24,15,15,32, ${sp.X}, ${sp.Y}, ${sp.Z}, ${sp.X + c * 330}, ${sp.Y + sn * 330}, ${sp.Z}, 65537)`))[0];
      if (t.F >= 1 && !t.SS) dir = [c, sn, yaw];
    }
    if (dir) { spot = sp; break; }
  }
  if (spot !== spots[0]) { await db.exec(`UPDATE ents SET x = ${spot.X}, y = ${spot.Y}, z = ${spot.Z}, vx = 0, vy = 0, vz = 0 WHERE id = ${pe}`); await db.exec(`EXECUTE PROCEDURE link_ent(${pe})`); }
  const place = async (id, d) => {
    await db.exec(`UPDATE ents SET x = ${spot.X + dir[0] * d}, y = ${spot.Y + dir[1] * d}, z = ${spot.Z}, vx = 0, vy = 0, vz = 0, yaw = ${(dir[2] + 180) % 360},
                   health = 100, deadflag = 0, solid = 3, takedamage = 2, st = 'run', respawn_time = 1e9, enemy_id = NULL WHERE id = ${id}`);
    await db.exec(`EXECUTE PROCEDURE link_ent(${id})`);
  };
  const far = async (id) => { await db.exec(`UPDATE ents SET solid = 0, z = z - 10000 WHERE id = ${id}`); await db.exec(`EXECUTE PROCEDURE link_ent(${id})`); };
  await place(mate.ID, 150); await far(foe.ID); await far(foe2.ID);
  const mateSees = (await q(`SELECT bot_find_target(${mate.ID}) t FROM rdb$database`))[0].T;
  await place(foe.ID, 300);
  const foeSees = (await q(`SELECT bot_find_target(${foe.ID}) t FROM rdb$database`))[0].T;
  assert(dir && mateSees !== pe && foeSees === mate.ID, `a bot never picks a teammate (red ${mate.BOT} facing us: ${mateSees ?? 'nobody'}; blue ${foe.BOT} behind it: ${foeSees === mate.ID ? mate.BOT : foeSees})`);
  // blue at 300 aims at us: with red between it fires (the rocket finds the red one first, as it may);
  // with a blue teammate between it holds its fire
  await db.exec(`UPDATE ents SET enemy_id = ${pe}, weapons = BIN_OR(weapons, 16), weapon = 16, ammo5 = 20 WHERE id = ${foe.ID}`);
  const rockets = async () => (await q("SELECT COUNT(*) n FROM ents WHERE classname = 'rocket'"))[0].N;
  const r0 = await rockets();
  await db.exec(`EXECUTE PROCEDURE bot_fire(${foe.ID})`);
  const r1 = await rockets();
  await db.exec("DELETE FROM ents WHERE classname = 'rocket'");
  await far(mate.ID); await place(foe2.ID, 150);
  await db.exec(`EXECUTE PROCEDURE bot_fire(${foe.ID})`);
  const r2 = await rockets();
  assert(r1 === r0 + 1 && r2 === 0, `a bot fires with an enemy in the way (${r1 - r0} rocket), not through a teammate (${r2}) (BotCheckAttack; the line: yaw ${dir[2]} from ${spot === spots[0] ? 'our spot' : 'a spawn'})`);
  await db.exec("DELETE FROM ents WHERE classname = 'rocket'");
  await place(mate.ID, 200);
  await db.exec("UPDATE ents SET respawn_time = 0, health = 1 WHERE classname = 'bot' AND deadflag = 1");
}

// the scores: a frag is the team's too, a teammate's or one's own costs one; the announcer calls the lead
{
  const s0 = await lastSound();
  await db.exec('UPDATE player SET frags = 0 WHERE id = 1');
  await db.exec("UPDATE ents SET frags = 0 WHERE classname = 'bot'");
  await db.exec('UPDATE game SET red_score = 0, blue_score = 0, team_lead = 0 WHERE id = 1');
  await db.exec(`EXECUTE PROCEDURE score_frag(${pe}, ${foe.ID}, 7)`);          // red +1: red leads
  const a = (await q('SELECT red_score r, blue_score b FROM game'))[0];
  await db.exec(`EXECUTE PROCEDURE score_frag(${foe.ID}, ${mate.ID}, 7)`);     // blue +1: tied
  await db.exec(`EXECUTE PROCEDURE score_frag(${foe2.ID}, ${pe}, 7)`);         // blue +1: blue leads
  await db.exec(`EXECUTE PROCEDURE score_frag(${foe.ID}, ${foe2.ID}, 7)`);     // a teammate: blue -1, tied again
  await db.exec(`EXECUTE PROCEDURE score_frag(NULL, ${mate.ID}, 13)`);         // a fall: red -1, blue leads
  const b = (await q('SELECT red_score r, blue_score b FROM game'))[0];
  const bf = (await q(`SELECT frags f FROM ents WHERE id = ${foe.ID}`))[0].F;
  const said = (await sounds(s0)).filter((x) => /leads|tied/.test(x)).map((x) => x.replace(/.*\//, '').replace('.wav', ''));
  assert(a.R === 1 && a.B === 0 && b.R === 0 && b.B === 1 && bf === 0, `the team scores follow the frags (red 1 : blue 0, then 0 : 1; ${foe.BOT} +1 then -1 for its teammate: ${bf})`);
  assert(said.join(',') === 'redleads,teamstied,blueleads,teamstied,blueleads', `the announcer: ${said.join(', ')}`);
}

// the fraglimit is the team's
{
  await db.exec('UPDATE game SET fraglimit = 5, red_score = 4, blue_score = 1 WHERE id = 1');
  await db.exec(`EXECUTE PROCEDURE score_frag(${mate.ID}, ${foe.ID}, 7)`);
  const g = (await q('SELECT match_over, winner FROM game'))[0];
  const msg = (await q('SELECT msg FROM player'))[0].MSG;
  assert(g.MATCH_OVER === 1 && g.WINNER.trim() === 'Red team' && msg === 'Red hit the fraglimit.', `red reaches 5 first: "${msg}", ${g.WINNER.trim()} wins`);
  s = await tic();
  const board = await q('SELECT * FROM scoreboard');
  assert(board.every((r, i) => i === 0 || r.TEAM >= board[i - 1].TEAM) && board.filter((r) => r.TEAM === 1).length === 2, `the scoreboard lists the teams, red first (${board.map((r) => `${r.NAME.trim()}:${r.TEAM}`).join(' ')})`);
}

// the time limit: a tie by team is sudden death; the next frag ends it
{
  await db.exec('UPDATE game SET match_over = 0, winner = NULL, fraglimit = 0, timelimit = 1, warmup_end = 0, time_warnings = 0, red_score = 3, blue_score = 3, time_ = 70 WHERE id = 1');
  await db.exec("UPDATE ents SET nextthink = 1e9 WHERE classname = 'bot'");
  for (let i = 0; i < 4; i++) s = await tic();
  const still = (await q('SELECT match_over m FROM game'))[0].M;
  await db.exec(`EXECUTE PROCEDURE score_frag(${foe.ID}, ${mate.ID}, 7)`);
  s = await tic();
  const g = (await q('SELECT match_over, winner FROM game'))[0];
  assert(still === 0 && g.MATCH_OVER === 1 && g.WINNER.trim() === 'Blue team', `past the time limit with the teams tied it plays on; blue's frag ends it (${g.WINNER})`);
}

// a minute of play: frags, and every team's score is the sum of its members' frags (nothing slipped past AddScore)
{
  await loadMap(db, pak, res, mapName, { skill: 3, bots: 4, gametype: 3 });
  await db.exec(`UPDATE ents SET flags = BIN_OR(flags, 16 + 64) WHERE id = (SELECT ent_id FROM player)`);
  for (let i = 0; i < 400; i++) s = await tic(2);
  const sums = (await q(`SELECT
      (SELECT COALESCE(SUM(e.frags), 0) FROM ents e WHERE e.classname = 'bot' AND e.pteam = 1) + (SELECT IIF(o.pteam = 1, p.frags, 0) FROM player p JOIN ents o ON o.id = p.ent_id) r,
      (SELECT COALESCE(SUM(e.frags), 0) FROM ents e WHERE e.classname = 'bot' AND e.pteam = 2) + (SELECT IIF(o.pteam = 2, p.frags, 0) FROM player p JOIN ents o ON o.id = p.ent_id) b,
      g.red_score rs, g.blue_score bs FROM game g`))[0];
  const deaths = (await q("SELECT SUM(deaths) d FROM ents WHERE classname = 'bot'"))[0].D;
  assert(deaths > 0 && sums.R === sums.RS && sums.B === sums.BS, `40 seconds of team play: ${deaths} deaths, red ${sums.RS} = its members' ${sums.R}, blue ${sums.BS} = ${sums.B}`);
  console.log('scores', (await q('SELECT * FROM scoreboard')).map((r) => `${r.NAME.trim()}(${r.TEAM === 1 ? 'red' : 'blue'}) ${r.FRAGS}/${r.DEATHS}`).join(', '));
}

// the team leader (BotTeamAI): red has us, so we lead it; blue's bots ask who leads, one takes the lead,
// and orders the team (BotTeamOrders, three: the second accompanies the first, the third roams)
{
  await loadMap(db, pak, res, mapName, { skill: 3, bots: 4, gametype: 3, team: 1 });
  // (ClientSpawn: in team play the machinegun comes with 50 bullets, not 100)
  const mg = (await q("SELECT (SELECT bullets FROM player) p, MIN(ammo2) lo, MAX(ammo2) hi FROM ents WHERE classname = 'bot'"))[0];
  assert(mg.P === 50 && mg.LO === 50 && mg.HI === 50, `in team play everyone starts with 50 bullets (the player ${mg.P}, the bots ${mg.LO} to ${mg.HI})`);
  const me = (await q('SELECT ent_id e FROM player'))[0].E;
  await db.exec(`UPDATE ents SET flags = BIN_OR(flags, 16 + 64) WHERE id = ${me}`);
  const team = async (tm) => (await q(`SELECT id, bot FROM ents WHERE classname IN ('player', 'bot') AND pteam = ${tm} ORDER BY IIF(classname = 'player', 0, 1), id`));
  const blues = await team(2);
  let g, accs = [];
  for (let i = 0; i < 160; i++) {
    for (let k = 0; k < 5; k++) await tic(2);
    g = (await q('SELECT red_leader r, blue_leader b, time_ t FROM game'))[0];
    accs = await q(`SELECT id, acc_id, acc_by FROM ents WHERE pteam = 2 AND classname = 'bot' ORDER BY id`);
    if (accs.some((a) => a.ACC_ID !== null)) break;
  }
  const [b0, b1, b2] = blues;
  const acc = (id) => accs.find((a) => a.ID === id);
  assert(g.R === me && blues.some((b) => b.ID === g.B) && acc(b1.ID).ACC_ID === b0.ID && acc(b1.ID).ACC_BY === g.B && acc(b0.ID).ACC_ID === null && acc(b2.ID).ACC_ID === null,
    `the leaders: we lead red, ${blues.find((b) => b.ID === g.B)?.BOT} leads blue and orders at ${g.T.toFixed(1)} s: ${b1.BOT} accompanies ${b0.BOT} (${accs.map((a) => `${a.ID}->${a.ACC_ID}`).join(' ')})`);

  // we join blue (four: two pairs, we first; its leader stays, BotValidTeamLeader): our partner comes to us and says it is at our service, to us
  // alone ("[Name]: …"); the team's chat is heard by the team ("(Name): …"), not by the other team
  const red = (await team(1)).filter((e) => e.ID !== me);
  await db.exec(`UPDATE ents SET pteam = 2 WHERE id = ${me}`);
  for (const r of red) await db.exec(`UPDATE ents SET flags = BIN_OR(flags, 64), nextthink = 1e9 WHERE id = ${r.ID}`);
  await db.exec(`UPDATE ents SET acc_id = NULL WHERE classname = 'bot'`);
  await db.exec(`EXECUTE PROCEDURE bot_team_ai(${b0.ID})`);
  const hl = (await q('SELECT blue_leader b FROM game'))[0].B;
  await db.exec(`EXECUTE PROCEDURE bot_team_orders(${b2.ID})`);
  const now = await q(`SELECT id, acc_id FROM ents WHERE pteam = 2 AND classname = 'bot' ORDER BY id`);
  const of = (id) => now.find((a) => a.ID === id)?.ACC_ID;
  assert(hl === g.B && of(b0.ID) === me && of(b1.ID) === null && of(b2.ID) === b1.ID,
    `we join blue; ${blues.find((b) => b.ID === hl)?.BOT ?? hl} still leads it (a valid leader stays); four make two pairs: ${b0.BOT} accompanies us, ${b2.BOT} ${b1.BOT}`);
  const heard = new Set();
  let arrived = 0;
  for (let i = 0; i < 120 && !arrived; i++) {
    for (let k = 0; k < 5; k++) await tic(2);
    for (const r of await q('SELECT msg FROM messages')) heard.add(r.MSG);
    arrived = (await q(`SELECT acc_arrived a FROM ents WHERE id = ${b0.ID}`))[0].A;
  }
  for (const r of await q('SELECT msg FROM messages')) heard.add(r.MSG);
  const d = (await q(`SELECT vlen(a.x - b.x, a.y - b.y, a.z - b.z) d FROM ents a, ents b WHERE a.id = ${b0.ID} AND b.id = ${me}`))[0].D;
  const told = [...heard].filter((m) => m.startsWith(`[${b0.BOT}]: `) || m.startsWith(`[${b0.BOT}] (`));   // (with the place it is at, where the map names places)
  // (once, or again when the leader's next orders reset its arrival, as BotTeamOrders' do in Quake III)
  assert(arrived === 1 && d < 160 && told.length >= 1 && told.length <= 3, `${b0.BOT} comes to us (${d.toFixed(0)} away) and tells us: ${told.join(' / ')}`);

  // standing by us (LTG_TEAMACCOMPANY): it looks at us the first 2 s, then about for enemies (BotRoamGoal); and
  // walked into by us looking its way, it backs off. (Its thinks run by hand, nothing else moving: our body
  // and the bot held where they are, no enemy in sight)
  {
    await db.exec(`UPDATE ents SET flags = BIN_OR(flags, 64) WHERE classname IN ('bot', 'player') AND id <> ${b0.ID}`);
    const think = async () => { await db.exec(`UPDATE ents SET nextthink = 0, enemy_id = NULL WHERE id = ${b0.ID}`); await db.exec(`EXECUTE PROCEDURE bot_think(${b0.ID})`); };
    const look = async () => (await q(`SELECT e.yaw, ATAN2(m.y - e.y, m.x - e.x) * 57.29578 toward FROM ents e, ents m WHERE e.id = ${b0.ID} AND m.id = ${me}`))[0];
    const off = (l) => Math.abs((((l.YAW - l.TOWARD) % 360) + 540) % 360 - 180);
    await db.exec(`UPDATE ents SET acc_arrive_t = (SELECT time_ FROM game) WHERE id = ${b0.ID}`);
    for (let i = 0; i < 12; i++) await think();
    const atUs = off(await look());
    await db.exec(`UPDATE ents SET acc_arrive_t = (SELECT time_ - 3 FROM game) WHERE id = ${b0.ID}`);
    // (and it has nothing to say meanwhile: a bot typing a line stands still until the clock, which stands, says two seconds)
    await db.exec(`EXECUTE PROCEDURE bot_talk_done(${b0.ID}, 0)`);
    await db.exec(`UPDATE ents SET last_chat = (SELECT time_ FROM game) WHERE id = ${b0.ID}`);
    const heads = new Set();
    // (the leader's next orders may reset its arrival in these thinks: arrived again, it would look at us for 2 s
    // of a clock that stands still here, so the arrival is kept 3 s old)
    for (let i = 0; i < 80; i++) {
      await db.exec(`UPDATE ents SET acc_arrive_t = (SELECT time_ - 3 FROM game) WHERE id = ${b0.ID} AND acc_arrive_t IS NOT NULL`);
      await think(); heads.add(Math.round((await look()).YAW / 10));
    }
    // walked into: our box against its (4 to spare), we face it
    const [bp] = await q(`SELECT x, y, z FROM ents WHERE id = ${b0.ID}`);
    await db.exec(`UPDATE ents SET x = ${bp.X - 32}, y = ${bp.Y}, z = ${bp.Z}, yaw = 0, vx = 0, vy = 0, vz = 0 WHERE id = ${me}`);
    await db.exec(`EXECUTE PROCEDURE link_ent(${me})`);
    await think();
    const [ap] = await q(`SELECT x, y FROM ents WHERE id = ${b0.ID}`);
    assert(atUs < 30 && heads.size >= 3 && ap.X - bp.X > 4,
      `${b0.BOT} by us looks at us after arriving (${atUs.toFixed(0)} degrees off), then about (${heads.size} headings in 8 s); walked into, it backs off ${(ap.X - bp.X).toFixed(0)} units`);
    await db.exec(`UPDATE ents SET flags = BIN_AND(flags, BIN_NOT(64)) WHERE classname IN ('bot', 'player') AND id <> ${b0.ID}`);
  }
  await db.exec(`EXECUTE PROCEDURE bot_say(${b1.ID}, 'iamteamleader', NULL, NULL, NULL, NULL, NULL, NULL, -1, 0)`);
  const t1 = (await q('SELECT FIRST 1 msg FROM messages ORDER BY id DESC'))[0].MSG;
  await db.exec(`EXECUTE PROCEDURE bot_say(${red[0].ID}, 'iamteamleader', NULL, NULL, NULL, NULL, NULL, NULL, -1, 0)`);
  const t2 = (await q('SELECT FIRST 1 msg FROM messages ORDER BY id DESC'))[0].MSG;
  // (G_Say: the line says where its speaker is, the nearest target_location in its sight)
  const places = (await q('SELECT message m FROM locations')).map((l) => l.M.trim());
  const at = /^\(\w+\) \((.+)\): /.exec(t1)?.[1];
  assert((places.length ? places.includes(at) && t1 === `(${b1.BOT}) (${at}): I'm the team leader` : t1 === `(${b1.BOT}): I'm the team leader`) && t2 === t1, `the team's chat: "${t1}"; red's is not heard on blue`);

  // TossClientItems in team play: the gun falls, the powerups do not
  const last = (await q('SELECT MAX(id) m FROM ents'))[0].M;
  await db.exec(`UPDATE ents SET weapons = BIN_OR(weapons, 64), weapon = 64, ammo7 = 10, quad_finished = (SELECT time_ + 10 FROM game) WHERE id = ${b2.ID}`);
  await db.exec(`EXECUTE PROCEDURE bot_die(${b2.ID}, ${red[0].ID}, 17)`);
  const fell = (await q(`SELECT TRIM(item) i FROM ents WHERE classname = 'item' AND think = 'remove' AND id > ${last}`)).map((r) => r.I);
  assert(fell.join() === 'weapon_railgun', `a bot killed in team play drops its gun but not its quad (${fell.join(', ')})`);
}

// the model played in a team game: the model changes, the skin stays the team's; the next arena spawns it
{
  await db.exec("EXECUTE PROCEDURE set_player_model('visor', 'default')");
  const [now] = await q('SELECT TRIM(pmodel) m, TRIM(pskin) s FROM ents WHERE id = player_ent()');
  await loadMap(db, pak, res, mapName, { skill: 3, bots: 2, gametype: 3, team: 2 });
  const [next] = await q('SELECT TRIM(pmodel) m, TRIM(pskin) s FROM ents WHERE id = player_ent()');
  await loadMap(db, pak, res, mapName, { skill: 3, bots: 2, gametype: 0 });
  const [ffa] = await q('SELECT TRIM(pmodel) m, TRIM(pskin) s FROM ents WHERE id = player_ent()');
  assert(now.M === 'visor' && now.S === 'red' && next.M === 'visor' && next.S === 'blue' && ffa.M === 'visor' && ffa.S === 'default',
    `the model chosen keeps the team's colours (${now.M}/${now.S}, then ${next.M}/${next.S}) and its own skin out of team play (${ffa.M}/${ffa.S})`);
}

await db.close();
console.log(failed ? `${failed} FAILED` : 'all good');
process.exit(failed ? 1 : 0);
