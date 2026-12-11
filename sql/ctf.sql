-- ctf.sql – capture the flag (g_team.c's flags, GT_CTF = 4): each team's flag stands at its base; an enemy who
-- touches it carries it (PW_REDFLAG, PW_BLUEFLAG), and brought to its own flag at its own base it is a capture, a
-- point for the team. A carrier that dies drops it; a dropped flag goes home when one of its team touches it or
-- after 30 seconds. The first team at the capturelimit wins.
--
-- Where a flag is needs no state of its own: it is carried when a player's effects have its bit (131072 the red
-- flag, 262144 the blue: they go with the entity to the painter and into a demo's snapshots), dropped when an
-- item of its class with an owner lies about, and else at its base (the map's item, hidden while it is away).
-- The bots' part is bot_ctf_goals, a small piece of BotCTFSeekGoals and BotCTFOrders.

SET TERM ^ ;

-- TeamName
CREATE OR ALTER FUNCTION ctf_team_name (tm SMALLINT) RETURNS VARCHAR(8)
AS
BEGIN
  IF (tm = 1) THEN RETURN 'RED';
  IF (tm = 2) THEN RETURN 'BLUE';
  RETURN 'FREE';
END^

-- the flag an entity carries: 0 none, 1 the red one, 2 the blue one
CREATE OR ALTER FUNCTION ctf_carried (eid INTEGER) RETURNS SMALLINT
AS
DECLARE ef INTEGER;
BEGIN
  SELECT e.effects FROM ents e WHERE e.id = :eid INTO ef;
  IF (BIN_AND(COALESCE(ef, 0), 131072) <> 0) THEN RETURN 1;
  IF (BIN_AND(COALESCE(ef, 0), 262144) <> 0) THEN RETURN 2;
  RETURN 0;
END^

-- a team's flag at its base (the map's item, there or hidden), and who carries it
CREATE OR ALTER FUNCTION ctf_base (tm SMALLINT) RETURNS INTEGER
AS
BEGIN
  RETURN (SELECT FIRST 1 e.id FROM ents e WHERE e.classname = 'item' AND e.owner_id IS NULL
            AND e.item = IIF(:tm = 1, 'team_CTF_redflag', 'team_CTF_blueflag') ORDER BY e.id);
END^

CREATE OR ALTER FUNCTION ctf_carrier (tm SMALLINT) RETURNS INTEGER
AS
BEGIN
  RETURN (SELECT FIRST 1 e.id FROM ents e WHERE e.classname IN ('player', 'bot') AND BIN_AND(e.effects, IIF(:tm = 1, 131072, 262144)) <> 0 ORDER BY e.id);
END^

CREATE OR ALTER FUNCTION ctf_dropped (tm SMALLINT) RETURNS INTEGER
AS
BEGIN
  RETURN (SELECT FIRST 1 e.id FROM ents e WHERE e.classname = 'item' AND e.owner_id IS NOT NULL
            AND e.item = IIF(:tm = 1, 'team_CTF_redflag', 'team_CTF_blueflag') ORDER BY e.id);
END^

-- Team_SetFlagStatus's answer: 0 at its base, 1 taken, 2 dropped
CREATE OR ALTER FUNCTION ctf_status (tm SMALLINT) RETURNS SMALLINT
AS
BEGIN
  IF (ctf_carrier(tm) IS NOT NULL) THEN RETURN 1;
  IF (ctf_dropped(tm) IS NOT NULL) THEN RETURN 2;
  RETURN 0;
END^

-- The team sounds as the player hears them (CG_EntityEvent's EV_GLOBAL_TEAM_SOUND: which one depends on the
-- listener's team). kind 1: team tm's flag was taken (by `who`); 2: it is back at its base; 3: team tm scored
CREATE OR ALTER PROCEDURE ctf_sound (kind SMALLINT, tm SMALLINT, who INTEGER)
AS
DECLARE pe INTEGER; DECLARE mine SMALLINT;
BEGIN
  pe = player_ent();
  SELECT e.pteam FROM ents e WHERE e.id = :pe INTO mine;
  IF (kind = 1) THEN
  BEGIN
    IF (who = pe) THEN EXECUTE PROCEDURE snd_local('sound/teamplay/voc_you_flag.wav');
    ELSE IF (mine = tm) THEN
    BEGIN
      EXECUTE PROCEDURE snd_local('sound/teamplay/flagtaken_opponent.wav');
      EXECUTE PROCEDURE snd_local('sound/teamplay/voc_enemy_flag.wav');
    END
    ELSE
    BEGIN
      EXECUTE PROCEDURE snd_local('sound/teamplay/flagtaken_yourteam.wav');
      EXECUTE PROCEDURE snd_local('sound/teamplay/voc_team_flag.wav');
    END
  END
  ELSE IF (kind = 2) THEN
  BEGIN
    EXECUTE PROCEDURE snd_local(TRIM(IIF(mine = tm, 'sound/teamplay/flagreturn_yourteam.wav', 'sound/teamplay/flagreturn_opponent.wav')));
    EXECUTE PROCEDURE snd_local(TRIM(IIF(tm = 1, 'sound/teamplay/voc_red_returned.wav', 'sound/teamplay/voc_blue_returned.wav')));
  END
  ELSE
  BEGIN
    EXECUTE PROCEDURE snd_local(TRIM(IIF(mine = tm, 'sound/teamplay/flagcapture_yourteam.wav', 'sound/teamplay/flagcapture_opponent.wav')));
    EXECUTE PROCEDURE snd_local(TRIM(IIF(tm = 1, 'sound/teamplay/voc_red_scores.wav', 'sound/teamplay/voc_blue_scores.wav')));
  END
END^

-- Team_ResetFlag: a team's flag back at its base; what lay dropped of it goes, and nobody carries it
CREATE OR ALTER PROCEDURE ctf_reset_flag (tm SMALLINT)
AS
DECLARE d INTEGER;
BEGIN
  FOR SELECT e.id FROM ents e WHERE e.classname = 'item' AND e.owner_id IS NOT NULL AND e.item = IIF(:tm = 1, 'team_CTF_redflag', 'team_CTF_blueflag') INTO d DO
    EXECUTE PROCEDURE remove_ent(d);
  UPDATE ents e SET e.effects = BIN_AND(e.effects, BIN_NOT(IIF(:tm = 1, 131072, 262144)))
   WHERE e.classname IN ('player', 'bot', 'corpse') AND BIN_AND(e.effects, IIF(:tm = 1, 131072, 262144)) <> 0;
  UPDATE ents e SET e.solid = 1, e.alpha = 0, e.think = NULL, e.nextthink = NULL
   WHERE e.classname = 'item' AND e.owner_id IS NULL AND e.item = IIF(:tm = 1, 'team_CTF_redflag', 'team_CTF_blueflag');
END^

-- Team_ReturnFlag: back at its base, said and heard
CREATE OR ALTER PROCEDURE ctf_return_flag (tm SMALLINT)
AS
BEGIN
  EXECUTE PROCEDURE ctf_reset_flag(tm);
  EXECUTE PROCEDURE say('The ' || ctf_team_name(tm) || ' flag has returned!');
  EXECUTE PROCEDURE ctf_sound(2, tm, NULL);
END^

-- Team_DroppedFlagThink: a dropped flag nobody touched for 30 seconds goes home. It is looked at twice a second
-- till then, and goes home at once from where nobody could fetch it: a nodrop volume (G_RunItem frees an item
-- there, and Team_FreeEntity sends a flag home), or under the world, where a pit without one lets it fall
CREATE OR ALTER PROCEDURE flag_return (eid INTEGER)
AS
DECLARE cls VARCHAR(40); DECLARE x DOUBLE PRECISION; DECLARE y DOUBLE PRECISION; DECLARE z DOUBLE PRECISION; DECLARE due DOUBLE PRECISION;
BEGIN
  SELECT e.item, e.x, e.y, e.z, e.wait_ FROM ents e WHERE e.id = :eid INTO cls, x, y, z, due;
  IF (cls IS NULL) THEN EXIT;
  IF (now_() < due AND z > -60000 AND BIN_AND(point_contents(x, y, z), -2147483648) = 0) THEN
  BEGIN
    UPDATE ents e SET e.nextthink = now_() + 0.5e0 WHERE e.id = :eid;
    EXIT;
  END
  EXECUTE PROCEDURE ctf_return_flag(IIF(cls = 'team_CTF_redflag', 1, 2));
END^

-- Pickup_Team: a player or a bot touches a flag. Its own team's: a dropped one goes home (Team_TouchOurFlag: a
-- frag for the recovery), and the one at its base takes the enemy flag it carries for a capture: a point for
-- the team, five frags for the carrier, both flags home. The enemy's: it is carried from here (Team_TouchEnemyFlag)
CREATE OR ALTER PROCEDURE ctf_touch_flag (item INTEGER, other INTEGER)
AS
DECLARE cls VARCHAR(40); DECLARE dropped SMALLINT; DECLARE ftm SMALLINT; DECLARE tm SMALLINT; DECLARE hp INTEGER; DECLARE ef INTEGER;
DECLARE nm VARCHAR(32); DECLARE lim INTEGER; DECLARE rs INTEGER; DECLARE bs INTEGER; DECLARE tl SMALLINT; DECLARE otl SMALLINT;
DECLARE mate INTEGER; DECLARE bonus INTEGER;
BEGIN
  SELECT e.item, IIF(e.owner_id IS NULL, 0, 1) FROM ents e WHERE e.id = :item AND e.solid = 1 INTO cls, dropped;
  IF (cls IS NULL) THEN EXIT;
  IF (EXISTS (SELECT 1 FROM game g WHERE g.id = 1 AND (g.gametype <> 4 OR g.match_over = 1))) THEN EXIT;
  ftm = IIF(cls = 'team_CTF_redflag', 1, 2);
  SELECT e.pteam, e.health, e.effects FROM ents e WHERE e.id = :other AND e.classname IN ('player', 'bot') AND e.deadflag = 0 INTO tm, hp, ef;
  IF (tm IS NULL OR tm NOT IN (1, 2) OR hp <= 0) THEN EXIT;
  IF (other = player_ent() AND (SELECT p.spectator FROM player p WHERE p.id = 1) = 1) THEN EXIT;
  nm = chat_name(other);
  IF (tm = ftm) THEN
  BEGIN
    IF (dropped = 1) THEN
    BEGIN
      EXECUTE PROCEDURE say(nm || ' returned the ' || ctf_team_name(ftm) || ' flag!');
      EXECUTE PROCEDURE add_score(other, 1);                     -- CTF_RECOVERY_BONUS
      UPDATE ents e SET e.ctf_returned = now_() WHERE e.id = :other;
      EXECUTE PROCEDURE ctf_reset_flag(ftm);
      EXECUTE PROCEDURE ctf_sound(2, ftm, NULL);
      EXIT;
    END
    IF (BIN_AND(ef, IIF(tm = 1, 262144, 131072)) = 0) THEN EXIT;   -- we do not have the flag
    EXECUTE PROCEDURE say(nm || ' captured the ' || ctf_team_name(3 - ftm) || ' flag!');
    UPDATE ents e SET e.effects = BIN_AND(e.effects, BIN_NOT(393216)) WHERE e.id = :other;
    UPDATE game g SET g.red_score = g.red_score + IIF(:tm = 1, 1, 0), g.blue_score = g.blue_score + IIF(:tm = 2, 1, 0) WHERE g.id = 1;
    EXECUTE PROCEDURE add_score(other, 5);                       -- CTF_CAPTURE_BONUS
    UPDATE game g SET g.ctf_cap1 = now_(), g.ctf_cap2 = now_() WHERE g.id = 1;   -- (the bots' lastflagcapture_time)
    EXECUTE PROCEDURE give_award(other, 4);                      -- EF_AWARD_CAP
    -- the assists: a teammate that sent the team's flag home in the last 10 seconds gets a frag
    -- (CTF_RETURN_FLAG_ASSIST_BONUS), one that fragged the enemy's carrier in the last 10 seconds two
    -- (CTF_FRAG_CARRIER_ASSIST_BONUS); and nobody of the other team is owed for a carrier it hurt
    FOR SELECT e.id, IIF(e.ctf_returned + 10 > now_(), 1, 0) + IIF(e.ctf_fragged + 10 > now_(), 2, 0) FROM ents e
         WHERE e.classname IN ('player', 'bot') AND e.pteam = :tm AND e.id <> :other AND (e.ctf_returned + 10 > now_() OR e.ctf_fragged + 10 > now_())
         INTO mate, bonus DO
    BEGIN
      EXECUTE PROCEDURE add_score(mate, bonus);
      EXECUTE PROCEDURE give_award(mate, 5);                     -- EF_AWARD_ASSIST
    END
    UPDATE ents e SET e.ctf_hurt = -1000 WHERE e.classname IN ('player', 'bot') AND e.pteam <> :tm;
    EXECUTE PROCEDURE ctf_sound(3, tm, other);
    EXECUTE PROCEDURE ctf_reset_flag(1);                         -- Team_ResetFlags
    EXECUTE PROCEDURE ctf_reset_flag(2);
    SELECT g.capturelimit, g.red_score, g.blue_score, g.team_lead FROM game g WHERE g.id = 1 INTO lim, rs, bs, otl;
    tl = IIF(rs > bs, 1, IIF(bs > rs, 2, 0));
    IF (tl <> otl) THEN
    BEGIN
      UPDATE game g SET g.team_lead = :tl WHERE g.id = 1;
      EXECUTE PROCEDURE snd_local(CASE tl WHEN 1 THEN 'sound/feedback/redleads.wav' WHEN 2 THEN 'sound/feedback/blueleads.wav' ELSE 'sound/feedback/teamstied.wav' END);
    END
    IF (lim > 0 AND (rs >= lim OR bs >= lim)) THEN
    BEGIN
      EXECUTE PROCEDURE sprint(TRIM(IIF(rs >= lim, 'Red', 'Blue')) || ' hit the capturelimit.');
      EXECUTE PROCEDURE end_match(TRIM(IIF(rs >= lim, 'Red team', 'Blue team')));
    END
    EXIT;
  END
  -- the enemy's flag: carried from here; a dropped one is gone, the one at its base hidden till it is back
  EXECUTE PROCEDURE say(nm || ' got the ' || ctf_team_name(ftm) || ' flag!');
  UPDATE ents e SET e.effects = BIN_OR(e.effects, IIF(:ftm = 1, 131072, 262144)) WHERE e.id = :other;
  IF (dropped = 1) THEN EXECUTE PROCEDURE remove_ent(item);
  ELSE UPDATE ents e SET e.solid = 0, e.alpha = 1, e.think = NULL, e.nextthink = NULL WHERE e.id = :item;
  EXECUTE PROCEDURE ctf_sound(1, ftm, other);
END^

-- A carrier that dies (TossClientItems) drops the flag where it stood: thrown as any item is, home in 30 seconds
-- (Launch_Item gives the flags Team_DroppedFlagThink) unless someone touches it first. Who dropped it and when is
-- kept for the bonus of the one that fragged it
CREATE OR ALTER PROCEDURE ctf_drop_flag (eid INTEGER)
AS
DECLARE tm SMALLINT; DECLARE cls VARCHAR(40); DECLARE it INTEGER;
BEGIN
  tm = ctf_carried(eid);
  IF (tm = 0) THEN EXIT;
  UPDATE ents e SET e.effects = BIN_AND(e.effects, BIN_NOT(393216)) WHERE e.id = :eid;
  UPDATE game g SET g.ctf_carrier = :eid, g.ctf_drop_time = g.time_ WHERE g.id = 1;
  cls = IIF(tm = 1, 'team_CTF_redflag', 'team_CTF_blueflag');
  EXECUTE PROCEDURE drop_item(eid, cls, 0, 0);
  SELECT FIRST 1 e.id FROM ents e WHERE e.classname = 'item' AND e.item = :cls AND e.owner_id = :eid ORDER BY e.id DESC INTO it;
  IF (it IS NULL) THEN EXECUTE PROCEDURE ctf_return_flag(tm);
  ELSE UPDATE ents e SET e.think = 'flag_return', e.nextthink = now_() + 0.5e0, e.wait_ = now_() + 30 WHERE e.id = :it;
END^

-- Team_CheckHurtCarrier: who hurts the enemy's flag carrier is remembered for it, 8 seconds
CREATE OR ALTER PROCEDURE ctf_hurt_carrier (targ INTEGER, attacker INTEGER)
AS
BEGIN
  IF (attacker IS NULL OR attacker <= 0 OR ctf_carried(targ) = 0 OR on_same_team(attacker, targ) = 1) THEN EXIT;
  UPDATE ents e SET e.ctf_hurt = now_() WHERE e.id = :attacker AND e.classname IN ('player', 'bot');
END^

-- Team_FragBonuses: what a frag is worth beyond itself. Two more for the enemy's flag carrier
-- (CTF_FRAG_CARRIER_BONUS; the capture's assist is remembered). Else two for one that hurt our own carrier in the
-- last 8 seconds (CTF_CARRIER_DANGER_PROTECT_BONUS), unless we carry a flag ourselves; else one for a frag at our
-- flag, the victim or us within 1000 units and in sight of it (CTF_FLAG_DEFENSE_BONUS); else one for a frag near
-- our carrier, the same way (CTF_CARRIER_PROTECT_BONUS). Quake III asks the PVS where this asks a line of sight.
CREATE OR ALTER PROCEDURE ctf_frag_bonus (attacker INTEGER, victim INTEGER)
AS
DECLARE carrier INTEGER; DECLARE dt DOUBLE PRECISION; DECLARE atm SMALLINT; DECLARE flag INTEGER; DECLARE hurt DOUBLE PRECISION;
DECLARE ours INTEGER; DECLARE near SMALLINT;
BEGIN
  IF (attacker IS NULL OR attacker <= 0 OR attacker = victim OR on_same_team(attacker, victim) = 1) THEN EXIT;
  SELECT g.ctf_carrier, g.time_ - g.ctf_drop_time FROM game g WHERE g.id = 1 AND g.gametype = 4 INTO carrier, dt;
  SELECT e.pteam FROM ents e WHERE e.id = :attacker AND e.classname IN ('player', 'bot') INTO atm;
  IF (atm IS NULL OR atm NOT IN (1, 2)) THEN EXIT;
  IF ((carrier = victim AND dt < 0.2e0) OR ctf_carried(victim) <> 0) THEN
  BEGIN
    UPDATE game g SET g.ctf_carrier = NULL WHERE g.id = 1;
    UPDATE ents e SET e.ctf_fragged = now_() WHERE e.id = :attacker;
    UPDATE ents e SET e.ctf_hurt = -1000 WHERE e.classname IN ('player', 'bot') AND e.pteam = :atm;
    EXECUTE PROCEDURE add_score(attacker, 2);
    EXECUTE PROCEDURE say(chat_name(attacker) || ' fragged ' || ctf_team_name(3 - atm) || '''s flag carrier!');
    EXIT;
  END
  SELECT e.ctf_hurt FROM ents e WHERE e.id = :victim INTO hurt;
  IF (hurt + 8 > now_() AND ctf_carried(attacker) = 0) THEN
  BEGIN
    UPDATE ents e SET e.ctf_hurt = -1000 WHERE e.id = :victim;
    EXECUTE PROCEDURE add_score(attacker, 2);
    EXECUTE PROCEDURE give_award(attacker, 6);                   -- EF_AWARD_DEFEND
    EXIT;
  END
  flag = ctf_base(atm);
  SELECT IIF(EXISTS (SELECT 1 FROM ents f JOIN ents o ON o.id IN (:victim, :attacker)
                      WHERE f.id = :flag AND (o.x - f.x) * (o.x - f.x) + (o.y - f.y) * (o.y - f.y) + (o.z - f.z) * (o.z - f.z) < 1000000 AND visible(f.id, o.id) = 1), 1, 0)
    FROM rdb$database INTO near;
  IF (near = 1) THEN
  BEGIN
    EXECUTE PROCEDURE add_score(attacker, 1);
    EXECUTE PROCEDURE give_award(attacker, 6);
    EXIT;
  END
  ours = ctf_carrier(3 - atm);   -- (who of ours carries the enemy's flag)
  IF (ours IS NOT NULL AND ours <> attacker) THEN
  BEGIN
    SELECT IIF(EXISTS (SELECT 1 FROM ents f JOIN ents o ON o.id IN (:victim, :attacker)
                        WHERE f.id = :ours AND (o.x - f.x) * (o.x - f.x) + (o.y - f.y) * (o.y - f.y) + (o.z - f.z) * (o.z - f.z) < 1000000 AND visible(f.id, o.id) = 1), 1, 0)
      FROM rdb$database INTO near;
    IF (near = 1) THEN
    BEGIN
      EXECUTE PROCEDURE add_score(attacker, 1);
      EXECUTE PROCEDURE give_award(attacker, 6);
    END
  END
END^

-- The bots' flag play, a small part of BotCTFSeekGoals and of the team leader's BotCTFOrders. A bot with the enemy
-- flag takes it home (and stays about its base while its own flag is away). A flag lying dropped is gone for,
-- its own to send it home and the enemy's to carry it on. Otherwise the team's bots are split as the leader would
-- split them with both flags at their bases: one in two or three defends its base, two in five of a larger team,
-- and the others go for the enemy flag, or go with the teammate that has it; a defender whose flag was taken is
-- after the carrier. These goals are the
-- bot's own (ctf_goal 1) and give way to an order of the player's (chat.sql), which they take up again after.
-- one of team tm's players: a bot of it, or the player when it plays (a spectator is of no team)
CREATE OR ALTER FUNCTION ctf_playing (eid INTEGER, tm SMALLINT) RETURNS SMALLINT
AS
BEGIN
  RETURN IIF(EXISTS (SELECT 1 FROM ents e WHERE e.id = :eid AND e.pteam = :tm
                        AND (e.classname = 'bot' OR (e.classname = 'player' AND (SELECT p.spectator FROM player p WHERE p.id = 1) = 0))), 1, 0);
END^

-- BotCTFOrders (ai_team.c): who of a team defends the base, who goes for the enemy flag and who goes with our
-- flag carrier, by how the two flags stand (BothFlagsAtBase, EnemyFlagNotAtBase, FlagNotAtBase,
-- BothFlagsNotAtBase), the team's size and its strategy. The team is taken in the order of the way to its own
-- base, the nearest first (BotSortTeamMatesByBaseTravelTime: the graph's way from each one's node to the base's,
-- ctf_base_travel; the straight distance before the graph is done or where it does not reach): the first are the
-- defenders, the last the attackers, and with two or three each case names its own. The player is one of the
-- team and is told its part by the team's first bot (cmd_defendbase, cmd_getflag, cmd_accompany); the bots are
-- not told, they have it in ctf_role. A bot alone goes for the flag.
-- how far `eid` is from the item `base` along the graph (the way to its node, then wp_travel's way to the base's
-- node), the straight distance when the graph is not done or has no way; kept in ents.base_tt
CREATE OR ALTER PROCEDURE ctf_base_travel (eid INTEGER, base INTEGER)
AS
DECLARE x DOUBLE PRECISION; DECLARE y DOUBLE PRECISION; DECLARE z DOUBLE PRECISION;
DECLARE bx DOUBLE PRECISION; DECLARE by_ DOUBLE PRECISION; DECLARE bz DOUBLE PRECISION;
DECLARE src INTEGER; DECLARE d DOUBLE PRECISION; DECLARE d0 DOUBLE PRECISION; DECLARE rd DOUBLE PRECISION;
BEGIN
  SELECT e.x, e.y, e.z FROM ents e WHERE e.id = :eid INTO x, y, z;
  SELECT b.x, b.y, b.z FROM ents b WHERE b.id = :base INTO bx, by_, bz;
  d = vlen(bx - x, by_ - y, bz - z);
  IF (d > 100 AND EXISTS (SELECT 1 FROM wp_build b WHERE b.id = 1 AND b.phase = 2)) THEN
  BEGIN
    src = wp_nearest(x, y, z, 1);
    IF (src IS NOT NULL) THEN
    BEGIN
      EXECUTE PROCEDURE wp_travel_cached(src, 0);
      SELECT FIRST 1 c.dist FROM waypoints w JOIN wp_tcache c ON c.src = :src AND c.rj = 0 AND c.node = w.id WHERE w.ent_id = :base AND w.kind = 2 INTO rd;
      SELECT vlen(w.x - :x, w.y - :y, w.z - :z) FROM waypoints w WHERE w.id = :src INTO d0;
      IF (rd IS NOT NULL) THEN d = d0 + rd;
    END
  END
  UPDATE ents e SET e.base_tt = :d WHERE e.id = :eid;
END^

CREATE OR ALTER PROCEDURE ctf_orders (tm SMALLINT)
AS
DECLARE n INTEGER; DECLARE fs SMALLINT; DECLARE strat SMALLINT; DECLARE carrier INTEGER; DECLARE i INTEGER = 0; DECLARE m INTEGER;
DECLARE role SMALLINT; DECLARE def INTEGER; DECLARE att INTEGER; DECLARE leader INTEGER; DECLARE pe INTEGER; DECLARE base INTEGER;
DECLARE bx DOUBLE PRECISION; DECLARE by_ DOUBLE PRECISION; DECLARE bz DOUBLE PRECISION; DECLARE ci INTEGER; DECLARE sa INTEGER; DECLARE sb INTEGER;
DECLARE cls VARCHAR(40);
BEGIN
  SELECT IIF(:tm = 1, g.ctf_strat1, g.ctf_strat2) FROM game g WHERE g.id = 1 INTO strat;
  fs = IIF(ctf_status(tm) <> 0, 2, 0) + IIF(ctf_status(3 - tm) <> 0, 1, 0);
  carrier = ctf_carrier(3 - tm);
  base = ctf_base(tm);
  SELECT b.x, b.y, b.z FROM ents b WHERE b.id = :base INTO bx, by_, bz;
  IF (bx IS NULL) THEN EXIT;
  pe = player_ent();
  n = 0;
  FOR SELECT e.id FROM ents e WHERE ctf_playing(e.id, :tm) = 1 ORDER BY e.id INTO m DO
  BEGIN
    EXECUTE PROCEDURE ctf_base_travel(m, base);
    n = n + 1;
  END
  SELECT MIN(e.id) FROM ents e WHERE e.classname = 'bot' AND e.pteam = :tm INTO leader;
  -- the shares of a team of four or more
  IF (fs = 0) THEN BEGIN def = IIF(strat = 0, MINVALUE(5, CAST(FLOOR(n * 0.5e0 + 0.5e0) AS INTEGER)), MINVALUE(4, CAST(FLOOR(n * 0.4e0 + 0.5e0) AS INTEGER)));
                         att = IIF(strat = 0, MINVALUE(4, CAST(FLOOR(n * 0.4e0 + 0.5e0) AS INTEGER)), MINVALUE(5, CAST(FLOOR(n * 0.5e0 + 0.5e0) AS INTEGER))); END
  ELSE IF (fs = 1) THEN BEGIN def = MINVALUE(6, CAST(FLOOR(n * 0.6e0 + 0.5e0) AS INTEGER)); att = MINVALUE(3, CAST(FLOOR(n * 0.3e0 + 0.5e0) AS INTEGER)); END
  ELSE IF (fs = 2) THEN BEGIN def = IIF(strat = 0, MINVALUE(3, CAST(FLOOR(n * 0.3e0 + 0.5e0) AS INTEGER)), MINVALUE(2, CAST(FLOOR(n * 0.2e0 + 0.5e0) AS INTEGER)));
                              att = IIF(strat = 0, MINVALUE(6, CAST(FLOOR(n * 0.6e0 + 0.5e0) AS INTEGER)), MINVALUE(7, CAST(FLOOR(n * 0.7e0 + 0.5e0) AS INTEGER))); END
  ELSE BEGIN def = MINVALUE(4, CAST(FLOOR(n * 0.4e0 + 0.5e0) AS INTEGER)); att = MINVALUE(5, CAST(FLOOR(n * 0.5e0 + 0.5e0) AS INTEGER)); END
  -- two or three with the flags at home or ours away: each case's own
  IF (n = 2 AND fs IN (0, 2)) THEN BEGIN def = IIF(fs = 2 AND strat = 1, 0, 1); att = 2 - def; END
  IF (n = 3 AND fs = 0) THEN BEGIN def = IIF(strat = 0, 2, 1); att = 3 - def; END
  IF (n = 3 AND fs = 2) THEN BEGIN def = IIF(strat = 0, 1, 0); att = 3 - def; END
  -- two or three with their flag away: the ones told are picked around the carrier (its place in the order)
  IF (n <= 3 AND fs IN (1, 3)) THEN
  BEGIN
    ci = NULL;
    IF (carrier IS NOT NULL) THEN
      SELECT COUNT(*) FROM ents e WHERE ctf_playing(e.id, :tm) = 1
         AND (e.base_tt < (SELECT c.base_tt FROM ents c WHERE c.id = :carrier)
              OR (e.base_tt = (SELECT c.base_tt FROM ents c WHERE c.id = :carrier) AND e.id < :carrier))
        INTO ci;
    sa = IIF(ci IS NOT DISTINCT FROM 0, 1, 0);                 -- the nearest to the base that is not the carrier
    sb = IIF(n = 3, IIF(ci IS NOT DISTINCT FROM 2, 1, 2), -1);   -- and of three, the other
  END
  FOR SELECT e.id, e.classname FROM ents e WHERE ctf_playing(e.id, :tm) = 1
       ORDER BY e.base_tt, e.id
        INTO m, cls DO
  BEGIN
    role = 0;
    IF (n = 1) THEN role = 2;
    ELSE IF (n <= 3 AND fs = 1) THEN role = IIF(i = sa OR i = sb, 1, 0);
    ELSE IF (n <= 3 AND fs = 3) THEN role = IIF(i = sa, IIF(n = 2 OR carrier IS NULL, 2, 3), IIF(i = sb, 2, 0));
    ELSE IF (fs IN (1, 3) AND m IS NOT DISTINCT FROM carrier) THEN role = 0;
    ELSE IF (i < def) THEN role = IIF(fs = 3, IIF(carrier IS NULL, 2, 3), 1);
    ELSE IF (i >= n - att) THEN role = IIF(fs = 1, IIF(carrier IS NULL, 2, 3), 2);
    UPDATE ents e SET e.ctf_role = :role WHERE e.id = :m;
    IF (m = pe AND role > 0 AND leader IS NOT NULL) THEN
    BEGIN
      IF (role = 1) THEN EXECUTE PROCEDURE bot_say(leader, 'cmd_defendbase', chat_name(m), NULL, NULL, NULL, NULL, NULL, m, 0);
      ELSE IF (role = 2) THEN EXECUTE PROCEDURE bot_say(leader, 'cmd_getflag', chat_name(m), NULL, NULL, NULL, NULL, NULL, m, 0);
      ELSE IF (carrier <> leader) THEN EXECUTE PROCEDURE bot_say(leader, 'cmd_accompany', chat_name(m), chat_name(carrier), NULL, NULL, NULL, NULL, m, 0);
      ELSE EXECUTE PROCEDURE bot_say(leader, 'cmd_accompanyme', chat_name(m), NULL, NULL, NULL, NULL, NULL, m, 0);
    END
    i = i + 1;
  END
END^

-- BotTeamAI's capture the flag: new orders three seconds after the team's size or the flags' state changed
-- (the first at once), and every four minutes without a capture the strategy may turn, passive to aggressive
-- or back, with a chance of 0.4 and new orders
CREATE OR ALTER PROCEDURE ctf_team_ai (tm SMALLINT)
AS
DECLARE sig0 INTEGER; DECLARE ord DOUBLE PRECISION; DECLARE cap DOUBLE PRECISION; DECLARE sig INTEGER; DECLARE t DOUBLE PRECISION; DECLARE flip SMALLINT = 0;
BEGIN
  t = now_();
  SELECT IIF(:tm = 1, g.ctf_sig1, g.ctf_sig2), IIF(:tm = 1, g.ctf_ord1, g.ctf_ord2), IIF(:tm = 1, g.ctf_cap1, g.ctf_cap2) FROM game g WHERE g.id = 1 INTO sig0, ord, cap;
  sig = (SELECT COUNT(*) FROM ents e WHERE ctf_playing(e.id, :tm) = 1) * 4 + IIF(ctf_status(tm) <> 0, 2, 0) + IIF(ctf_status(3 - tm) <> 0, 1, 0);
  IF (sig0 IS NOT NULL AND sig = sig0 AND ord IS NULL AND cap IS NOT NULL AND cap >= t - 240) THEN EXIT;   -- (nothing to think over)
  IF (sig0 IS NULL) THEN ord = t - 4;
  ELSE IF (sig <> sig0) THEN ord = t;
  IF (cap IS NULL OR cap > t) THEN cap = t;
  IF (cap < t - 240) THEN
  BEGIN
    cap = t;
    IF (RAND() < 0.4e0) THEN BEGIN flip = 1; ord = t; END
  END
  UPDATE game g SET g.ctf_sig1 = IIF(:tm = 1, :sig, g.ctf_sig1), g.ctf_sig2 = IIF(:tm = 2, :sig, g.ctf_sig2),
         g.ctf_cap1 = IIF(:tm = 1, :cap, g.ctf_cap1), g.ctf_cap2 = IIF(:tm = 2, :cap, g.ctf_cap2),
         g.ctf_strat1 = IIF(:tm = 1 AND :flip = 1, 1 - g.ctf_strat1, g.ctf_strat1), g.ctf_strat2 = IIF(:tm = 2 AND :flip = 1, 1 - g.ctf_strat2, g.ctf_strat2),
         g.ctf_ord1 = IIF(:tm = 1, IIF(:ord < :t - 3, NULL, :ord), g.ctf_ord1), g.ctf_ord2 = IIF(:tm = 2, IIF(:ord < :t - 3, NULL, :ord), g.ctf_ord2)
   WHERE g.id = 1;
  IF (ord < t - 3) THEN EXECUTE PROCEDURE ctf_orders(tm);
END^

CREATE OR ALTER PROCEDURE bot_ctf_goals (eid INTEGER)
AS
DECLARE tm SMALLINT; DECLARE getid INTEGER; DECLARE defid INTEGER; DECLARE own SMALLINT; DECLARE t DOUBLE PRECISION;
DECLARE mine INTEGER; DECLARE theirs INTEGER; DECLARE wget INTEGER; DECLARE wdef INTEGER; DECLARE n INTEGER; DECLARE idx INTEGER; DECLARE ndef INTEGER;
DECLARE st_mine SMALLINT; DECLARE st_theirs SMALLINT; DECLARE carrier INTEGER; DECLARE odef INTEGER; DECLARE accid INTEGER; DECLARE wacc INTEGER;
DECLARE role SMALLINT; DECLARE hunt SMALLINT;
BEGIN
  SELECT e.pteam, e.get_id, e.def_id, e.ctf_goal, e.acc_id FROM ents e WHERE e.id = :eid AND e.classname = 'bot' AND e.health > 0 INTO tm, getid, defid, own, accid;
  IF (tm IS NULL OR tm NOT IN (1, 2)) THEN EXIT;
  EXECUTE PROCEDURE ctf_team_ai(tm);
  SELECT e.ctf_role FROM ents e WHERE e.id = :eid INTO role;
  IF (own = 0 AND (getid IS NOT NULL OR defid IS NOT NULL OR accid IS NOT NULL)) THEN EXIT;   -- an order of the player's stands
  t = now_();
  mine = ctf_base(tm); theirs = ctf_base(3 - tm);
  IF (mine IS NULL OR theirs IS NULL) THEN EXIT;
  st_mine = ctf_status(tm); st_theirs = ctf_status(3 - tm);
  IF (ctf_carried(eid) <> 0) THEN
  BEGIN
    IF (st_mine = 0) THEN wget = mine; ELSE wdef = mine;
  END
  ELSE IF (st_mine = 2) THEN wget = ctf_dropped(tm);
  ELSE IF (st_theirs = 2) THEN wget = ctf_dropped(3 - tm);
  ELSE
  BEGIN
    -- the team's order (ctf_orders): defend the base, get the flag, or go with our flag carrier. With our flag in
    -- an enemy's hands a defender, and one sent for a flag we already have, is after who has ours
    hunt = 0;
    IF (role = 1) THEN
    BEGIN
      IF (st_mine = 1) THEN hunt = 1; ELSE wdef = mine;
    END
    ELSE IF (role = 2) THEN
    BEGIN
      IF (st_theirs = 0) THEN wget = theirs;
      ELSE IF (st_mine = 1) THEN hunt = 1;
      ELSE wacc = ctf_carrier(3 - tm);
    END
    ELSE IF (role = 3) THEN
    BEGIN
      wacc = ctf_carrier(3 - tm);
      IF (wacc IS NULL AND st_theirs = 0) THEN wget = theirs;
    END
    IF (hunt = 1) THEN
    BEGIN
      carrier = ctf_carrier(tm);
      UPDATE ents e SET e.enemy_id = :carrier, e.search_time = :t + 10, e.st = 'run'
       WHERE e.id = :eid AND :carrier IS NOT NULL AND (e.enemy_id IS NULL OR e.enemy_id <> :carrier)
         AND NOT EXISTS (SELECT 1 FROM ents o WHERE o.id = e.enemy_id AND o.health > 0 AND o.deadflag = 0);
    END
  END
  odef = IIF(own = 1, defid, NULL);
  UPDATE ents e SET e.get_id = :wget, e.get_until = :t + 60, e.def_id = :wdef, e.def_until = :t + 600,
         e.def_away = IIF(:wdef IS NOT DISTINCT FROM :odef, e.def_away, 0),
         -- (accompanying without the talk of an order: nothing said on starting, nothing on arriving)
         e.acc_id = :wacc, e.acc_by = :wacc, e.acc_until = :t + 600, e.acc_msg = IIF(:wacc IS NOT DISTINCT FROM e.acc_id, e.acc_msg, 0),
         e.acc_arrived = IIF(:wacc IS NOT DISTINCT FROM e.acc_id, e.acc_arrived, 1),
         e.ctf_goal = IIF(:wget IS NULL AND :wdef IS NULL AND :wacc IS NULL, 0, 1)
   WHERE e.id = :eid;
END^

SET TERM ; ^
