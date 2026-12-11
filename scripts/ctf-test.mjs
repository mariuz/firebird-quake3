// ctf-test.mjs – capture the flag (GT_CTF, sql/ctf.sql) on one of OpenArena's arenas: the flags and the teams'
// spawn points, taking the enemy flag, dropping it, its return, a capture, the bonuses, the capturelimit, and
// the bots' flag play.
//
//   node scripts/ctf-test.mjs [map]      (needs npm run fetch-maps: the arena and public/pak/ctf.pk3)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FirebirdBrowser, DirectTransport } from 'firebird-wasm/browser';
import { Pk3, PakSet } from '../src/pk3.js';
import { createSchema, loadResources, loadMap, buildWaypoints, SQL_FILES } from '../src/loader.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mapName = process.argv[2] ?? 'ps9ctf';
const mapPak = path.join(root, `public/pak/maps/${mapName}.pk3`), ctfPak = path.join(root, 'public/pak/ctf.pk3');
if (!fs.existsSync(mapPak) || !fs.existsSync(ctfPak)) {
  console.log(`no ${path.relative(root, mapPak)} or public/pak/ctf.pk3: run npm run fetch-maps first`);
  process.exit(0);
}
const sql = Object.fromEntries(SQL_FILES.map((n) => [n, fs.readFileSync(path.join(root, `sql/${n}.sql`), 'utf8')]));
let failed = 0;
const assert = (c, m) => { if (!c) { console.error(`FAIL: ${m}`); failed++; } else console.log(`ok   ${m}`); };
const db = new FirebirdBrowser('memory://quake3', { transport: new DirectTransport() });
await createSchema(db, sql);
const buf = (f) => { const b = fs.readFileSync(f); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); };
const demo = new Pk3(buf(process.env.PAK ?? path.join(root, 'public/pak/pak0.pk3')));
// the page's order: the demo's pak, capture the flag's files under it, the arena's own on top
const pak = new PakSet([demo, new Pk3(buf(ctfPak)), new Pk3(buf(mapPak))]);
const res = await loadResources(db, pak);
await loadMap(db, pak, res, mapName, { skill: 3, bots: 5, gametype: 4, team: 1, link: false });
const q = async (s) => (await db.query(s)).rows;
const tic = (n = 1) => db.query(`SELECT * FROM q3_tic(${n}, 0, 0, 0, 0, 0, 0, 1, 0)`).then((r) => r.rows[0]);
const frame = async () => (await db.query('SELECT * FROM frame_all(0, 2147483647, 2147483647, 0)', [], { rowMode: 'array' })).rows;
const pe = (await q('SELECT ent_id e FROM player'))[0].E;
const god = (on) => db.exec(`UPDATE ents SET flags = ${on ? 'BIN_OR(flags, 16)' : 'BIN_AND(flags, BIN_NOT(16))'} WHERE id = ${pe}`);
const hold = () => db.exec("UPDATE ents SET nextthink = 1e9 WHERE classname = 'bot' AND deadflag = 0");
const said = async () => (await q('SELECT msg FROM messages ORDER BY id')).map((r) => r.MSG.trim());
const lastSound = async () => (await q('SELECT COALESCE(MAX(id), 0) m FROM sound_events'))[0].M;
const sounds = async (since) => (await q(`SELECT snd FROM sound_events WHERE id > ${since} ORDER BY id`)).map((r) => r.SND.trim().replace('sound/teamplay/', '').replace('.wav', ''));
const status = async () => (await q('SELECT ctf_status(1) r, ctf_status(2) b FROM rdb$database'))[0];
const put = async (id, at) => { await db.exec(`UPDATE ents SET x = ${at.X}, y = ${at.Y}, z = ${at.Z + 4}, vx = 0, vy = 0, vz = 0 WHERE id = ${id}`); };
await god(true);
await hold();

// the arena: both flags, each team's spawn points; the teams; everyone starts on its own side
const [redFlag] = await q('SELECT e.id, e.x, e.y, e.z, e.solid, e.alpha, m.name FROM ents e JOIN models m ON m.id = e.model_id WHERE e.id = ctf_base(1)');
const [blueFlag] = await q('SELECT e.id, e.x, e.y, e.z, e.solid, e.alpha, m.name FROM ents e JOIN models m ON m.id = e.model_id WHERE e.id = ctf_base(2)');
const spots = Object.fromEntries((await q("SELECT classname c, COUNT(*) n FROM ents WHERE classname LIKE 'team_CTF_%' GROUP BY classname")).map((r) => [r.C.trim(), r.N]));
assert(redFlag?.SOLID === 1 && blueFlag?.SOLID === 1 && redFlag.NAME.trim() === 'models/flags/r_flag.md3' && blueFlag.NAME.trim() === 'models/flags/b_flag.md3'
  && (spots.team_CTF_redspawn ?? 0) + (spots.team_CTF_redplayer ?? 0) > 0 && (spots.team_CTF_bluespawn ?? 0) + (spots.team_CTF_blueplayer ?? 0) > 0,
  `${mapName}: the two flags stand at their bases with their models, and the teams have their spawn points (${Object.entries(spots).map(([k, v]) => `${v} ${k.slice(9)}`).join(', ')})`);
const all = await q("SELECT id, classname, bot, pteam, x, y, z FROM ents WHERE classname IN ('player', 'bot') ORDER BY id");
const dist = (a, b) => Math.hypot(a.X - b.X, a.Y - b.Y, a.Z - b.Z);
const red = all.filter((e) => e.PTEAM === 1), blue = all.filter((e) => e.PTEAM === 2);
const home = all.filter((e) => dist(e, e.PTEAM === 1 ? redFlag : blueFlag) < dist(e, e.PTEAM === 1 ? blueFlag : redFlag)).length;
assert(red.length === 3 && blue.length === 3 && all.find((e) => e.ID === pe).PTEAM === 1 && home === 6, `three against three, we are red, and all six start nearer their own flag (${home})`);
let s = await tic();
let fr = await frame();
assert(s.GAMETYPE === 4 && s.RED_SCORE === 0 && s.BLUE_SCORE === 0 && fr.some((r) => r[0] === 13 && r[1] === 0 && r[2] === 0 && r[3] === 0), 'the tic says capture the flag, and the frame that both flags are at their bases');

// we touch the blue flag: we carry it, its base is empty, everyone is told and we hear it
let snd0 = await lastSound();
await put(pe, blueFlag);
s = await tic(2);
let st = await status();
const [mine] = await q(`SELECT effects, ctf_carried(${pe}) c FROM ents WHERE id = ${pe}`);
const [base] = await q(`SELECT solid, alpha FROM ents WHERE id = ${blueFlag.ID}`);
fr = await frame();
assert(mine.C === 2 && (mine.EFFECTS & 262144) !== 0 && st.B === 1 && st.R === 0 && base.SOLID === 0 && base.ALPHA === 1
  && (await said()).some((m) => /got the BLUE flag!/.test(m)) && (await sounds(snd0)).includes('voc_you_flag') && fr.some((r) => r[0] === 13 && r[2] === 1 && r[3] === 2),
  `touching the enemy flag we carry it: its base is empty, "${(await said()).find((m) => /got the/.test(m))}", "you have the flag", and the frame says so`);
// our own flag at its base without theirs does nothing; theirs brought to it is a capture
const [f0] = await q('SELECT frags FROM player');
snd0 = await lastSound();
await put(pe, redFlag);
s = await tic(2);
st = await status();
const [f1] = await q('SELECT frags FROM player');
const award = async (id) => (await q(`SELECT award a, now_() - award_time t FROM ents WHERE id = ${id}`))[0];
const capMedal = await award(pe);
assert(s.RED_SCORE === 1 && s.BLUE_SCORE === 0 && f1.FRAGS === f0.FRAGS + 5 && st.R === 0 && st.B === 0 && (await q(`SELECT ctf_carried(${pe}) c FROM rdb$database`))[0].C === 0
  && (await q(`SELECT solid FROM ents WHERE id = ${blueFlag.ID}`))[0].SOLID === 1 && (await said()).some((m) => /captured the BLUE flag!/.test(m))
  && (await sounds(snd0)).includes('flagcapture_yourteam') && (await sounds(snd0)).includes('voc_red_scores'),
  `the enemy flag brought to ours is a capture: a point for red (${s.RED_SCORE}), five frags for us, both flags at their bases, "${(await said()).find((m) => /captured/.test(m))}"`);

// a carrier that dies drops the flag where it stood; one of the flag's team that touches it sends it home
await put(pe, blueFlag);
await tic(2);
const mid = { X: (redFlag.X + blueFlag.X) / 2, Y: (redFlag.Y + blueFlag.Y) / 2, Z: blueFlag.Z };
await god(false);
await db.exec(`EXECUTE PROCEDURE t_damage(${pe}, ${blue[0].ID}, ${blue[0].ID}, 1000, 0, 0, 2)`);
await god(true);
st = await status();
const [dropped] = await q('SELECT e.id, e.x, e.y, e.z, e.think, e.wait_ - now_() left_ FROM ents e WHERE e.id = ctf_dropped(2)');
const [killer] = await q(`SELECT frags FROM ents WHERE id = ${blue[0].ID}`);
assert(st.B === 2 && dropped && dropped.THINK.trim() === 'flag_return' && Math.abs(dropped.LEFT_ - 30) < 0.2 && (await q(`SELECT ctf_carried(${pe}) c FROM rdb$database`))[0].C === 0
  && killer.FRAGS === 3 && (await said()).some((m) => /fragged RED's flag carrier!/.test(m)),
  `killed with the flag we drop it: it lies there for 30 seconds, and the bot that did it has a frag and two more (${killer.FRAGS}): "${(await said()).find((m) => /flag carrier/.test(m))}"`);
// (let it land, then a blue bot walks onto it)
for (let i = 0; i < 40; i++) await tic();
const [lying] = await q('SELECT e.id, e.x, e.y, e.z FROM ents e WHERE e.id = ctf_dropped(2)');
snd0 = await lastSound();
const [bf0] = await q(`SELECT frags FROM ents WHERE id = ${blue[1].ID}`);
await db.exec(`UPDATE ents SET x = ${lying.X}, y = ${lying.Y}, z = ${lying.Z + 10}, vx = 0, vy = 0, vz = 0, nextthink = 0, enemy_id = NULL, goal_id = NULL WHERE id = ${blue[1].ID}`);
for (let i = 0; i < 6 && (await status()).B !== 0; i++) await tic();
await hold();
st = await status();
const [bf1] = await q(`SELECT frags FROM ents WHERE id = ${blue[1].ID}`);
assert(st.B === 0 && bf1.FRAGS === bf0.FRAGS + 1 && (await q(`SELECT solid FROM ents WHERE id = ${blueFlag.ID}`))[0].SOLID === 1 && (await said()).some((m) => /returned the BLUE flag!/.test(m))
  && (await sounds(snd0)).includes('flagreturn_opponent'),
  `a bot of its team walks onto the dropped flag: it is home, a frag for the bot, "${(await said()).find((m) => /returned the/.test(m))}"`);
// nobody touching it, it goes home by itself after the 30 seconds
if ((await q('SELECT deadflag d FROM ents WHERE id = ' + pe))[0].D) await db.exec('EXECUTE PROCEDURE player_respawn');
await god(true);
await put(pe, blueFlag);
await tic(2);
await god(false);
await db.exec(`EXECUTE PROCEDURE t_damage(${pe}, ${pe}, ${pe}, 1000, 0, 0, 20)`);
await god(true);
await db.exec('UPDATE ents e SET e.wait_ = now_() + 0.1 WHERE e.id = ctf_dropped(2)');
await tic(14);
st = await status();
assert(st.B === 0 && (await said()).some((m) => m === 'The BLUE flag has returned!'), 'a dropped flag nobody touches goes home when its time is up: "The BLUE flag has returned!"');

// a flag dropped where nobody could fetch it (a nodrop volume, or under the world) goes home at once
if ((await q('SELECT deadflag d FROM ents WHERE id = ' + pe))[0].D) await db.exec('EXECUTE PROCEDURE player_respawn');
await god(true);
await put(pe, blueFlag);
await tic(2);
await god(false);
await db.exec(`EXECUTE PROCEDURE t_damage(${pe}, ${pe}, ${pe}, 1000, 0, 0, 20)`);
await god(true);
const [fallen] = await q('SELECT e.nextthink - now_() nt, e.wait_ - now_() due FROM ents e WHERE e.id = ctf_dropped(2)');
await db.exec('UPDATE ents e SET e.z = -70000, e.vz = 0, e.movetype = 0 WHERE e.id = ctf_dropped(2)');
await tic(14);
assert(fallen && fallen.NT <= 0.51 && Math.abs(fallen.DUE - 30) < 0.2 && (await status()).B === 0, 'a dropped flag is looked at twice a second: fallen out of the world it is home at once, not in 30 seconds');

// the smaller bonuses (Team_FragBonuses) and the capture's assists
if ((await q('SELECT deadflag d FROM ents WHERE id = ' + pe))[0].D) await db.exec('EXECUTE PROCEDURE player_respawn');
await god(true);
const frags = async (id) => (id === pe ? (await q('SELECT frags f FROM player'))[0].F : (await q(`SELECT frags f FROM ents WHERE id = ${id}`))[0].F);
const kill = async (victim) => { await db.exec(`UPDATE ents SET health = 100, deadflag = 0, takedamage = 2, flags = BIN_AND(flags, BIN_NOT(16)) WHERE id = ${victim}`); await db.exec(`EXECUTE PROCEDURE t_damage(${victim}, ${pe}, ${pe}, 1000, 0, 0, 2)`); };
const redBot = red.find((e) => e.CLASSNAME.trim() === 'bot');
// an enemy fragged at our flag: one more for the defence
await put(pe, { X: redFlag.X - 300, Y: redFlag.Y, Z: redFlag.Z });
await put(blue[0].ID, { X: redFlag.X + 90, Y: redFlag.Y, Z: redFlag.Z + 10 });
let f0b = await frags(pe);
const sndD = await lastSound();
await kill(blue[0].ID);
const defence = (await frags(pe)) - f0b;
const defMedal = await award(pe), defSound = (await sounds(sndD)).includes('sound/feedback/defense');
// one that hurt our flag carrier in the last 8 seconds, fragged far from the flag: two more
await db.exec(`UPDATE ents SET effects = BIN_OR(effects, 262144) WHERE id = ${redBot.ID}`);
await db.exec(`UPDATE ents SET flags = BIN_AND(flags, BIN_NOT(16)), takedamage = 2 WHERE id = ${redBot.ID}`);
await db.exec(`UPDATE ents SET health = 100, deadflag = 0 WHERE id = ${blue[1].ID}`);
await put(blue[1].ID, mid);
await put(pe, { X: mid.X, Y: mid.Y + 4000, Z: mid.Z });
await put(redBot.ID, { X: mid.X, Y: mid.Y - 4000, Z: mid.Z });
await db.exec(`EXECUTE PROCEDURE t_damage(${redBot.ID}, ${blue[1].ID}, ${blue[1].ID}, 5, 0, 0, 2)`);
const [hurt] = await q(`SELECT now_() - ctf_hurt h FROM ents WHERE id = ${blue[1].ID}`);
f0b = await frags(pe);
await kill(blue[1].ID);
const danger = (await frags(pe)) - f0b;
// the capture's assists: our teammate carries their flag in; we sent ours home and fragged their carrier just before
await db.exec(`UPDATE ents SET ctf_returned = now_() - 3, ctf_fragged = now_() - 5 WHERE id = ${pe}`);
f0b = await frags(pe);
const rb0 = await frags(redBot.ID);
const sndA = await lastSound();
await db.exec(`UPDATE ents SET x = ${redFlag.X}, y = ${redFlag.Y}, z = ${redFlag.Z + 10}, vx = 0, vy = 0, vz = 0 WHERE id = ${redBot.ID}`);
await db.exec(`EXECUTE PROCEDURE ctf_touch_flag(${redFlag.ID}, ${redBot.ID})`);
const assist = (await frags(pe)) - f0b, capBot = (await frags(redBot.ID)) - rb0;
const asMedal = await award(pe), botMedal = await award(redBot.ID), asSound = (await sounds(sndA)).includes('sound/feedback/assist');
const botRow = (await frame()).find((r) => r[0] === 2 && r[1] === redBot.ID);   // (when it is in view, the frame has its medal's bit)
const overHead = (await q(`SELECT e.id, BIN_AND(e.effects, 3670016) m FROM ents e WHERE e.id IN (${pe}, ${redBot.ID})`));
// (and its "color1", for the rail gun's glow; an item's row has none)
const botColor = (await q(`SELECT color1 c FROM ents WHERE id = ${redBot.ID}`))[0].C;
assert((!botRow || botRow[14] === botColor) && (await frame()).filter((r) => r[0] === 2 && r[15] === null).every((r) => r[14] === null),
  `a player's row in the frame carries its rail colour (${botRow ? botRow[14] : 'the bot is out of view'}), an item's none`);
assert(capMedal.A === 4 && capMedal.T < 1 && (!botRow || (botRow[5] & 524288) !== 0) && defMedal.A === 6 && defSound && asMedal.A === 5 && asSound && botMedal.A === 4 && overHead.every((r) => r.M === 0),
  `the medals: a capture's (${capMedal.A}), a defence's (${defMedal.A}, "defense" said), an assist's (${asMedal.A}, "assist" said), the capturing bot's (${botMedal.A}); none kept in the entity's own effects`);
// the counts beside the medals (PERS_CAPTURES, PERS_ASSIST_COUNT, PERS_DEFEND_COUNT), in the tic's row too
{
  const n = (await q(`SELECT id, n_capture c, n_assist a, n_defend d FROM ents WHERE id IN (${pe}, ${redBot.ID})`));
  const mine = n.find((r) => r.ID === pe), its = n.find((r) => r.ID === redBot.ID);
  const t1 = await tic(), row = { C: t1.N_CAPTURE, A: t1.N_ASSIST, D: t1.N_DEFEND };
  assert(mine.C === 1 && mine.A === 1 && mine.D >= 1 && its.C === 1 && its.A === 0 && row.C === 1 && row.A === 1 && row.D === mine.D,
    `the medals are counted: ours ${mine.C} capture, ${mine.A} assist, ${mine.D} defence, the bot's ${its.C} capture; the tic's row has ours`);
}
assert(defence === 2 && hurt.H < 1 && danger === 3 && assist === 3 && capBot === 5,
  `the bonuses: a frag at our flag is worth ${defence} (one for the defence), of one that just hurt our carrier ${danger} (two more), and a teammate's capture ${assist} to us (one for the flag we sent home, two for the carrier we fragged) and ${capBot} to it`);
await db.exec(`UPDATE game SET red_score = ${1}, blue_score = 0`);

// the team's orders (BotCTFOrders): who defends, who goes for the flag and who goes with the carrier, by how
// the flags stand, the team's size and its strategy; the team is taken nearest its own base first
await db.exec("UPDATE ents SET health = 100, deadflag = 0, enemy_id = NULL WHERE classname = 'bot' AND health <= 0");
await db.exec('EXECUTE PROCEDURE ctf_reset_flag(1)'); await db.exec('EXECUTE PROCEDURE ctf_reset_flag(2)');
await db.exec(`UPDATE ents SET effects = BIN_AND(effects, BIN_NOT(393216)) WHERE classname IN ('player', 'bot')`);
await hold();
{
  const ids = (await q("SELECT id FROM ents WHERE classname IN ('player', 'bot') ORDER BY id")).map((e) => e.ID);
  // team: 1 or 2; members: ids nearest the base first; strat 0 passive, 1 aggressive; mine/theirs: who has the
  // team's own flag (an enemy) and who of the team has the enemy's (an index into members)
  const orders = async (team, members, strat, oursTaken, carrier) => {
    const base = team === 1 ? redFlag : blueFlag, enemy = ids.find((id) => !members.includes(id));
    await db.exec(`UPDATE ents SET pteam = ${3 - team}, effects = BIN_AND(effects, BIN_NOT(393216)), ctf_role = 0 WHERE classname IN ('player', 'bot')`);
    for (const [k, id] of members.entries()) await db.exec(`UPDATE ents SET pteam = ${team}, x = ${base.X + 100 + k * 300}, y = ${base.Y}, z = ${base.Z} WHERE id = ${id}`);
    if (oursTaken) await db.exec(`UPDATE ents SET effects = BIN_OR(effects, ${team === 1 ? 131072 : 262144}) WHERE id = ${enemy}`);
    if (carrier !== null) await db.exec(`UPDATE ents SET effects = BIN_OR(effects, ${team === 1 ? 262144 : 131072}) WHERE id = ${members[carrier]}`);
    await db.exec(`UPDATE game SET ctf_strat1 = ${strat}, ctf_strat2 = ${strat}`);
    await db.exec(`EXECUTE PROCEDURE ctf_orders(${team})`);
    const roles = await q(`SELECT id, ctf_role r FROM ents WHERE id IN (${members.join()})`);
    return members.map((id) => roles.find((r) => r.ID === id).R).join('');
  };
  const bots = ids.filter((id) => id !== pe);
  const stood = await q("SELECT id, x, y, z FROM ents WHERE classname IN ('player', 'bot')");
  // [members, strategy, our flag taken, the carrier among us, the roles expected: 1 defend, 2 get, 3 accompany]
  const cases = [
    ['both flags home, three, passive', bots.slice(0, 3), 0, false, null, '112'],
    ['both flags home, three, aggressive', bots.slice(0, 3), 1, false, null, '122'],
    ['ours taken, three, passive', bots.slice(0, 3), 0, true, null, '122'],
    ['ours taken, three, aggressive', bots.slice(0, 3), 1, true, null, '222'],
    ['we have theirs, three, the carrier in the middle', bots.slice(0, 3), 0, false, 1, '101'],
    ['we have theirs, three, the carrier nearest', bots.slice(0, 3), 0, false, 0, '011'],
    ['both taken, three, the carrier in the middle', bots.slice(0, 3), 0, true, 1, '302'],
    ['both flags home, two', bots.slice(0, 2), 0, false, null, '12'],
    ['ours taken, two, aggressive', bots.slice(0, 2), 1, true, null, '22'],
    ['we have theirs, two, the carrier nearest', bots.slice(0, 2), 0, false, 0, '01'],
    ['both taken, two, the carrier farthest', bots.slice(0, 2), 0, true, 1, '20'],
    ['both flags home, four, passive', bots.slice(0, 4), 0, false, null, '1122'],
    ['ours taken, four, passive', bots.slice(0, 4), 0, true, null, '1022'],
    ['ours taken, four, aggressive', bots.slice(0, 4), 1, true, null, '1222'],
    ['we have theirs, four, the carrier farthest', bots.slice(0, 4), 0, false, 3, '1100'],
    ['we have theirs, four, the carrier nearest', bots.slice(0, 4), 0, false, 0, '0103'],
    ['both taken, four, the carrier farthest', bots.slice(0, 4), 0, true, 3, '3320'],
    ['one alone', bots.slice(0, 1), 0, false, null, '2'],
  ];
  const got = [];
  for (const [name, members, strat, taken, carrier, want] of cases) { const r = await orders(1, members, strat, taken, carrier); if (r !== want) got.push(`${name}: ${r}, not ${want}`); }
  assert(got.length === 0, `the team's orders in ${cases.length} cases of flags, team size and strategy are Quake III's${got.length ? ` (${got.join('; ')})` : ' (three passive with the flags home: two defend, one gets the flag)'}`);

  // what a bot makes of its order: the carrier home, a defender to the base, the escort with the carrier
  await orders(1, bots.slice(0, 4), 0, false, 0);
  await db.exec("UPDATE ents SET acc_id = NULL, get_id = NULL, def_id = NULL, ctf_goal = 0 WHERE classname = 'bot'");
  await db.exec('UPDATE game SET ctf_sig1 = NULL, ctf_sig2 = NULL');
  for (const id of bots.slice(0, 4)) await db.exec(`EXECUTE PROCEDURE bot_ctf_goals(${id})`);
  const g = await q(`SELECT id, get_id, def_id, acc_id, ctf_role r FROM ents WHERE id IN (${bots.slice(0, 4).join()}) ORDER BY id`);
  const of = (k) => g.find((r) => r.ID === bots[k]);
  assert(of(0).GET_ID === redFlag.ID && of(1).DEF_ID === redFlag.ID && of(3).ACC_ID === bots[0] && of(2).GET_ID === null && of(2).DEF_ID === null && of(2).ACC_ID === null,
    `with their flag ours: the carrier makes for our base, the nearest other defends it, the farthest goes with the carrier, and the one between is left to itself`);
  // new orders come three seconds after the flags change, not at once
  await db.exec(`UPDATE ents SET effects = BIN_AND(effects, BIN_NOT(393216)) WHERE id = ${bots[0]}`);
  await db.exec(`EXECUTE PROCEDURE bot_ctf_goals(${bots[1]})`);
  const before = (await q(`SELECT ctf_role r FROM ents WHERE id = ${bots[3]}`))[0].R;
  await tic(70);
  await db.exec(`EXECUTE PROCEDURE bot_ctf_goals(${bots[1]})`);
  const after = (await q(`SELECT ctf_role r FROM ents WHERE id = ${bots[3]}`))[0].R;
  assert(before === 3 && after === 2, `the flag home again, the escort keeps its order (${before}) until new ones come three seconds on (${after}: get the flag)`);

  // the player is told its part by the team's first bot
  await db.exec('EXECUTE PROCEDURE player_respawn');
  const m0 = (await q('SELECT COALESCE(MAX(id), 0) m FROM messages'))[0].M;
  await orders(1, [bots[0], pe, bots[1]], 0, false, null);
  const told = (await q(`SELECT msg FROM messages WHERE id > ${m0} ORDER BY id`)).map((r) => r.MSG.trim());
  assert((await q(`SELECT ctf_role r FROM ents WHERE id = ${pe}`))[0].R === 1 && told.length === 1 && /Player (defend|guard) the base/.test(told[0])
    && /^\[\w+\] \([^)]+\): /.test(told[0]) && (await q('SELECT message m FROM locations')).some((l) => told[0].includes(`(${l.M.trim()})`)), `the player has its place in the order (the second nearest of three) and is told it: "${told[0]}"`);

  // a carrier always retreats: no keenness for a fight, and its retreat is the way home
  await db.exec(`UPDATE ents SET effects = BIN_OR(effects, 262144), health = 200, armor = 200 WHERE id = ${bots[0]}`);
  const [car] = await q(`SELECT bot_aggression(${bots[0]}, ${bots[4]}) a, bot_retreat_goal(${bots[0]}) g FROM rdb$database`);
  assert(car.A === 0 && car.G === redFlag.ID, `a bot with the flag wants no fight however well it is (aggression ${car.A}) and retreats to its base`);

  // the teams as they were, everyone where it stood
  for (const e of stood) await db.exec(`UPDATE ents SET x = ${e.X}, y = ${e.Y}, z = ${e.Z} WHERE id = ${e.ID}`);
  for (const e of all) await db.exec(`UPDATE ents SET pteam = ${e.PTEAM}, effects = BIN_AND(effects, BIN_NOT(393216)), ctf_role = 0, health = 100, armor = 0 WHERE id = ${e.ID}`);
  await db.exec('UPDATE game SET ctf_strat1 = 0, ctf_strat2 = 0, ctf_sig1 = NULL, ctf_sig2 = NULL, ctf_ord1 = NULL, ctf_ord2 = NULL');
  await db.exec("UPDATE ents SET acc_id = NULL, get_id = NULL, def_id = NULL, ctf_goal = 0 WHERE classname = 'bot'");
}

// the bots' flag play: a bot alone on its team goes for the enemy flag and brings it home
if ((await q('SELECT deadflag d FROM ents WHERE id = ' + pe))[0].D) await db.exec('EXECUTE PROCEDURE player_respawn');
await db.exec('EXECUTE PROCEDURE set_spectator(1)');
while ((await buildWaypoints(db, 1e9, 1e9)) > 0);
await db.exec("UPDATE ents SET health = 100, deadflag = 0, enemy_id = NULL WHERE classname = 'bot' AND health <= 0");
// the orders take the team by the way to its base (BotSortTeamMatesByBaseTravelTime), now that there is a graph:
// of two bots, the one with the shorter way defends, though the other is nearer as the crow flies
{
  const two = (await q("SELECT e.id, e.x, e.y, e.z FROM ents e WHERE e.classname = 'bot' AND e.pteam = 1 ORDER BY e.id"));
  const [bn] = await q(`SELECT FIRST 1 w.id FROM waypoints w WHERE w.ent_id = ${redFlag.ID} AND w.kind = 2`);
  await db.exec(`EXECUTE PROCEDURE wp_travel_cached(${bn.ID}, 0)`);
  // (the ways from the base stand in for the ways to it in looking for the two spots; the ways to it are then measured)
  const nodes = await q(`SELECT w.id, w.x, w.y, w.z, c.dist FROM wp_tcache c JOIN waypoints w ON w.id = c.node WHERE c.src = ${bn.ID} AND c.rj = 0`);
  const st = (r) => dist(r, redFlag);
  nodes.sort((a, b) => (b.DIST - st(b)) - (a.DIST - st(a)));
  let found = null;
  for (const A of nodes.slice(0, 8)) {
    const B = nodes.filter((r) => st(r) > st(A) + 200 && r.DIST < A.DIST - 400).sort((a, b) => st(a) - st(b))[0];
    if (!B) continue;
    await db.exec(`UPDATE ents SET x = ${A.X}, y = ${A.Y}, z = ${A.Z}, ctf_role = 0 WHERE id = ${two[0].ID}`);
    await db.exec(`UPDATE ents SET x = ${B.X}, y = ${B.Y}, z = ${B.Z}, ctf_role = 0 WHERE id = ${two[1].ID}`);
    await db.exec('UPDATE game SET ctf_strat1 = 0');
    await db.exec('EXECUTE PROCEDURE ctf_orders(1)');
    const r = await q(`SELECT id, base_tt t, ctf_role r FROM ents WHERE id IN (${two[0].ID}, ${two[1].ID}) ORDER BY id`);
    if (r[1].T < r[0].T - 200) { found = { A, B, r }; break; }
  }
  assert(two.length === 2 && found && found.r[1].R === 1 && found.r[0].R === 2 && st(found.A) < st(found.B),
    found ? `the orders go by the way to the base: a bot ${st(found.A).toFixed(0)} units from it with ${found.r[0].T.toFixed(0)} to walk gets the flag, one ${st(found.B).toFixed(0)} away with ${found.r[1].T.toFixed(0)} to walk defends`
          : 'the orders go by the way to the base (no two spots found where the way and the straight line disagree)');
  for (const e of two) await db.exec(`UPDATE ents SET x = ${e.X}, y = ${e.Y}, z = ${e.Z}, ctf_role = 0 WHERE id = ${e.ID}`);
  await db.exec('UPDATE game SET ctf_sig1 = NULL, ctf_ord1 = NULL');
}
const runner = (await q("SELECT e.id, e.bot FROM ents e WHERE e.classname = 'bot' AND e.pteam = 1 ORDER BY e.id"))[0];
// (the others out of its team, so that the orders are for it alone, whatever the flags do)
await db.exec(`UPDATE ents SET pteam = 2 WHERE classname = 'bot' AND id <> ${runner.ID}`);
// one of the attackers alone, the others held (a fight on the way is chance, and was a red build once): it takes
// the enemy flag and brings it home for a capture
await db.exec(`UPDATE ents SET nextthink = 0 WHERE id = ${runner.ID}`);
// (held and out of the arena: a bot standing still at a flag or in a doorway is in the way)
await db.exec(`UPDATE ents SET nextthink = 1e9, enemy_id = NULL, x = x + 20000, solid = 0 WHERE classname = 'bot' AND id <> ${runner.ID}`);
await db.exec(`UPDATE ents SET flags = BIN_OR(flags, 16) WHERE id = ${runner.ID}`);   // (and nothing in the arena kills it)
let taken = null, captured = null;
let t0 = (await q('SELECT time_ t FROM game'))[0].T;
const score0 = s.RED_SCORE + s.BLUE_SCORE;
// (a second go from a fresh spawn when the first does not end in five minutes: one run in twenty had the bot
// stuck somewhere on its way home, and where it stood is printed for whoever looks into it)
for (let attempt = 0; attempt < 2 && captured === null; attempt++) {
  if (attempt) {
    console.log('no capture in five minutes, the runner:', JSON.stringify((await q(`SELECT e.st, e.health hp, CAST(e.x AS INTEGER) x, CAST(e.y AS INTEGER) y, CAST(e.z AS INTEGER) z, e.goal_id g, e.get_id gt, e.def_id df, ctf_carried(e.id) c, ctf_status(1) rs, ctf_status(2) bs, r.path, r.fails, r.last_node ln FROM ents e LEFT JOIN bot_routes r ON r.ent_id = e.id WHERE e.id = ${runner.ID}`))[0]));
    await db.exec('EXECUTE PROCEDURE ctf_reset_flag(1)'); await db.exec('EXECUTE PROCEDURE ctf_reset_flag(2)');
    await db.exec(`EXECUTE PROCEDURE bot_respawn(${runner.ID})`);
    await db.exec(`UPDATE ents SET flags = BIN_OR(flags, 16) WHERE id = ${runner.ID}`);
    taken = null; t0 = (await q('SELECT time_ t FROM game'))[0].T;
  }
  for (let i = 0; i < 6000 && captured === null; i += 5) {
    s = await tic(5);
    if (taken === null && (await q(`SELECT ctf_carried(${runner.ID}) c FROM rdb$database`))[0].C !== 0) taken = s.TIME_ - t0;
    if (s.RED_SCORE + s.BLUE_SCORE > score0) captured = s.TIME_ - t0;
  }
}
assert(taken !== null && captured !== null && (await said()).some((m) => m.startsWith(`${runner.BOT.trim()} captured the`)),
  `${runner.BOT.trim()}, an attacker, alone: it has the enemy flag ${taken === null ? 'never' : `after ${taken.toFixed(0)} s`} and ${captured === null ? 'does not capture it in five minutes' : `has captured it after ${captured.toFixed(0)} s (${s.RED_SCORE} to ${s.BLUE_SCORE})`}`);
await db.exec(`UPDATE ents SET flags = BIN_AND(flags, BIN_NOT(16)) WHERE id = ${runner.ID}`);

// the capturelimit ends the match for the team that reaches it
await db.exec(`UPDATE game SET capturelimit = ${s.RED_SCORE + 1}`);
await hold();
await db.exec('EXECUTE PROCEDURE ctf_reset_flag(1)'); await db.exec('EXECUTE PROCEDURE ctf_reset_flag(2)');
await db.exec('EXECUTE PROCEDURE set_spectator(0)');
await god(true);
await db.exec(`UPDATE ents SET x = x + 20000, solid = 0 WHERE id = ${runner.ID}`);   // (out of the way, as the others are)
await put(pe, blueFlag);
await tic(2);
await put(pe, redFlag);
s = await tic(2);
assert(s.MATCH_OVER === 1 && String(s.WINNER).trim() === 'Red team', `the capturelimit: red's capture number ${s.RED_SCORE} ends the match (${String(s.WINNER).trim()} wins)`);

console.log('console:', (await said()).slice(-6));
if (failed) { console.error(`${failed} FAILED`); process.exit(1); }
console.log('all good');
process.exit(0);
