-- render.sql – tr_world.c, tr_bsp.c and tr_mesh.c as a query.
--
-- FRAME_ALL gathers everything a frame needs into one result set: for the
-- cluster the eye is in, every face of every leaf whose cluster is in its
-- PVS is marked once (DISTINCT, like R_MarkLeaves) into VIS_FACES with its
-- plane and bounding sphere copied in, so each frame is a single scan of
-- that table with the back-face and frustum tests as expressions, no join;
-- the visible face ids travel as one ',' separated LIST() per model. Brush
-- model entities (doors, plats, bobbing platforms) are a second, smaller
-- cursor: their faces at their own origin and rotation. The same result set
-- carries the MD3 entities in the PVS with their pose and animations, the
-- sounds and effects of the tic, and the looped speakers that are on, so
-- the page makes one round trip to the engine per frame. FRAME_FACES
-- projects every vertex in SQL as well (the other renderer mode).

SET TERM ^ ;

-- the eye: the player's, or, when the page passes one, the view it is painting between two tics (the
-- position predicted a fraction of a tic ahead, the angles live from the mouse: see the loop in
-- src/main.js). A predicted eye is traced from the player's real one with a small box, so a prediction
-- that runs past a wall stops 8 units short of it instead of looking into the void
-- (vfree 1: a free camera, a demo's: the eye is the page's wherever the player is, and upright)
CREATE OR ALTER PROCEDURE view_setup (vx DOUBLE PRECISION DEFAULT NULL, vy DOUBLE PRECISION DEFAULT NULL, vz DOUBLE PRECISION DEFAULT NULL,
                                      vyaw DOUBLE PRECISION DEFAULT NULL, vpitch DOUBLE PRECISION DEFAULT NULL, vfov DOUBLE PRECISION DEFAULT NULL,
                                      vfree SMALLINT DEFAULT 0)
RETURNS (ex DOUBLE PRECISION, ey DOUBLE PRECISION, ez DOUBLE PRECISION,
         fx DOUBLE PRECISION, fy DOUBLE PRECISION, fz DOUBLE PRECISION,
         rx DOUBLE PRECISION, ry DOUBLE PRECISION, rz DOUBLE PRECISION,
         ux DOUBLE PRECISION, uy DOUBLE PRECISION, uz DOUBLE PRECISION,
         w INTEGER, h INTEGER, scale_ DOUBLE PRECISION, nearz DOUBLE PRECISION,
         kx DOUBLE PRECISION, ky DOUBLE PRECISION, pvs VARCHAR(2048) CHARACTER SET ASCII, cluster INTEGER, leaf INTEGER)
AS
DECLARE yaw DOUBLE PRECISION; DECLARE pitch DOUBLE PRECISION; DECLARE fov DOUBLE PRECISION;
DECLARE sy DOUBLE PRECISION; DECLARE cy DOUBLE PRECISION; DECLARE sp DOUBLE PRECISION; DECLARE cp DOUBLE PRECISION;
DECLARE stepz DOUBLE PRECISION; DECLARE dead SMALLINT;
DECLARE f DOUBLE PRECISION; DECLARE tx DOUBLE PRECISION; DECLARE ty DOUBLE PRECISION; DECLARE tz DOUBLE PRECISION;
DECLARE nx DOUBLE PRECISION; DECLARE ny DOUBLE PRECISION; DECLARE nz DOUBLE PRECISION;
DECLARE sf INTEGER; DECLARE ct INTEGER; DECLARE als SMALLINT; DECLARE sts SMALLINT; DECLARE hit INTEGER;
BEGIN
  SELECT e.x, e.y, e.z + IIF(p.follow_id IS NULL, p.view_ofs, e.viewheight), e.yaw, IIF(p.follow_id IS NULL, p.pitch + p.punchangle, e.pitch),
         IIF(p.follow_id IS NULL, p.stepz, 0), e.deadflag
    FROM player p JOIN ents e ON e.id = COALESCE(p.follow_id, p.ent_id) WHERE p.id = 1 INTO ex, ey, ez, yaw, pitch, stepz, dead;   -- following: its eye
  ez = ez - COALESCE(stepz, 0);
  IF (vx IS NOT NULL) THEN
  BEGIN
    yaw = vyaw; pitch = vpitch;
    IF (vfree = 1) THEN BEGIN ex = vx; ey = vy; ez = vz; dead = 0; END
    ELSE IF (ex IS NULL OR ABS(vx - ex) + ABS(vy - ey) + ABS(vz - ez) < 0.5e0) THEN BEGIN ex = vx; ey = vy; ez = vz; END
    ELSE
    BEGIN
      EXECUTE PROCEDURE trace_move(NULL, -8, -8, -8, 8, 8, 8, ex, ey, ez, vx, vy, vz, 1)
        RETURNING_VALUES f, tx, ty, tz, nx, ny, nz, sf, ct, als, sts, hit;
      IF (sts = 1) THEN BEGIN ex = vx; ey = vy; ez = vz; END      -- the real eye is in a wall (noclip, a corpse): trust the page
      ELSE BEGIN ex = tx; ey = ty; ez = tz; END
    END
  END
  SELECT c.w, c.h, c.fov, c.near_z FROM viewcfg c WHERE c.id = 1 INTO w, h, fov, nearz;
  IF (vfov IS NOT NULL AND vfov > 1 AND vfov < 170) THEN fov = vfov;   -- the page's, while zooming (CG_CalcFov)
  sy = SIN(yaw * 0.0174532925e0); cy = COS(yaw * 0.0174532925e0);
  sp = SIN(pitch * 0.0174532925e0); cp = COS(pitch * 0.0174532925e0);
  fx = cp * cy; fy = cp * sy; fz = -sp;
  rx = sy; ry = -cy; rz = 0;
  ux = sp * cy; uy = sp * sy; uz = cp;
  IF (dead = 1) THEN
  BEGIN
    -- the dead lie on their side: roll the view 40 degrees
    sp = rx; cp = ry;
    rx = sp * 0.766e0 + ux * 0.643e0; ry = cp * 0.766e0 + uy * 0.643e0; rz = rz * 0.766e0 + uz * 0.643e0;
    ux = -sp * 0.643e0 + ux * 0.766e0; uy = -cp * 0.643e0 + uy * 0.766e0; uz = uz * 0.766e0;
  END
  scale_ = (w / 2e0) / TAN(fov * 0.5e0 * 0.0174532925e0);
  kx = (w / 2e0) / scale_;
  ky = (h / 2e0) / scale_;
  leaf = point_leaf(ex, ey, ez);
  SELECT l.pvs, l.cluster FROM leaves l WHERE l.id = :leaf INTO pvs, cluster;
  IF (pvs IS NULL) THEN pvs = '';
  IF (cluster IS NULL) THEN cluster = -1;
  SUSPEND;
END^

SET TERM ; ^

-- the marked world faces (PSQL has no arrays; Quake has visframe): every face
-- of every leaf in the PVS of the cluster the eye is in, kept until the eye
-- moves to another cluster, with the plane and bounding sphere copied in so
-- the frame is a scan of this table alone
CREATE TABLE vis_faces (
  face   INTEGER NOT NULL PRIMARY KEY,
  nx DOUBLE PRECISION NOT NULL, ny DOUBLE PRECISION NOT NULL, nz DOUBLE PRECISION NOT NULL, dist DOUBLE PRECISION NOT NULL, twosided SMALLINT NOT NULL,
  cx DOUBLE PRECISION NOT NULL, cy DOUBLE PRECISION NOT NULL, cz DOUBLE PRECISION NOT NULL, radius DOUBLE PRECISION NOT NULL
);

-- the same for the view through a portal (FRAME_PORTAL): the camera does not move, so its cluster's faces
-- are marked once and kept apart from the eye's
CREATE TABLE portal_faces (
  face   INTEGER NOT NULL PRIMARY KEY,
  nx DOUBLE PRECISION NOT NULL, ny DOUBLE PRECISION NOT NULL, nz DOUBLE PRECISION NOT NULL, dist DOUBLE PRECISION NOT NULL, twosided SMALLINT NOT NULL,
  cx DOUBLE PRECISION NOT NULL, cy DOUBLE PRECISION NOT NULL, cz DOUBLE PRECISION NOT NULL, radius DOUBLE PRECISION NOT NULL
);

-- the faces that survive this frame's back-face and frustum tests (FRAME_FACES),
-- with the entity's origin and rotation (m00..m22: world = o + M · v)
CREATE GLOBAL TEMPORARY TABLE sel_faces (
  face   INTEGER NOT NULL,
  ent_id INTEGER NOT NULL,
  ox DOUBLE PRECISION NOT NULL, oy DOUBLE PRECISION NOT NULL, oz DOUBLE PRECISION NOT NULL,
  m00 DOUBLE PRECISION DEFAULT 1 NOT NULL, m01 DOUBLE PRECISION DEFAULT 0 NOT NULL, m02 DOUBLE PRECISION DEFAULT 0 NOT NULL,
  m10 DOUBLE PRECISION DEFAULT 0 NOT NULL, m11 DOUBLE PRECISION DEFAULT 1 NOT NULL, m12 DOUBLE PRECISION DEFAULT 0 NOT NULL,
  m20 DOUBLE PRECISION DEFAULT 0 NOT NULL, m21 DOUBLE PRECISION DEFAULT 0 NOT NULL, m22 DOUBLE PRECISION DEFAULT 1 NOT NULL,
  PRIMARY KEY (ent_id, face)
) ON COMMIT DELETE ROWS;

SET TERM ^ ;

-- Is any cluster of a ',' separated list in the PVS?
CREATE OR ALTER FUNCTION clusters_visible (pvs VARCHAR(2048) CHARACTER SET ASCII, clusters VARCHAR(200) CHARACTER SET ASCII, cluster INTEGER)
RETURNS SMALLINT
AS
DECLARE p INTEGER; DECLARE q INTEGER; DECLARE c INTEGER;
BEGIN
  IF (pvs IS NULL OR pvs = '') THEN RETURN 1;
  IF (clusters IS NULL) THEN RETURN IIF(cluster IS NULL OR cluster < 0, 1, pvs_visible(pvs, cluster));
  p = 2;
  WHILE (p <= CHAR_LENGTH(clusters)) DO
  BEGIN
    q = POSITION(',', clusters, p);
    IF (q = 0) THEN LEAVE;
    c = CAST(SUBSTRING(clusters FROM p FOR q - p) AS INTEGER);
    IF (pvs_visible(pvs, c) = 1) THEN RETURN 1;
    p = q + 1;
  END
  RETURN 0;
END^

-- mark_faces: R_MarkLeaves, once per view cluster: every face of every leaf
-- in the PVS goes into VIS_FACES (kept until the eye moves to another cluster
-- or an area portal opens or shuts), but a leaf in an area the open portals do
-- not join to the eye's (the areamask)
CREATE OR ALTER PROCEDURE mark_faces (pvs VARCHAR(2048) CHARACTER SET ASCII, vcluster INTEGER, vleaf INTEGER DEFAULT NULL)
AS
DECLARE cur INTEGER; DECLARE world INTEGER; DECLARE vflood INTEGER;
BEGIN
  SELECT c.vis_cluster FROM viewcfg c WHERE c.id = 1 INTO cur;
  IF (cur IS NOT DISTINCT FROM vcluster) THEN EXIT;
  SELECT g.world_model FROM game g WHERE g.id = 1 INTO world;
  SELECT a.flood FROM leaves l JOIN areas a ON a.area = l.area WHERE l.id = :vleaf INTO vflood;
  DELETE FROM vis_faces;
  INSERT INTO vis_faces (face, nx, ny, nz, dist, twosided, cx, cy, cz, radius)
  SELECT f.id, f.nx, f.ny, f.nz, f.dist, f.twosided, f.cx, f.cy, f.cz, f.radius
    FROM faces f
   WHERE f.model_id = :world AND BIN_AND(f.flags, 128) = 0
     AND f.id IN (SELECT lf.face
                    FROM leaves l
                    JOIN leaffaces lf ON lf.id >= l.first_lf AND lf.id < l.first_lf + l.num_lf
                   WHERE l.cluster >= 0 AND l.num_lf > 0
                     AND (:pvs = '' OR BIN_AND(POSITION(SUBSTRING(:pvs FROM BIN_SHR(l.cluster, 2) + 1 FOR 1), '0123456789abcdef') - 1, BIN_SHL(1, BIN_AND(l.cluster, 3))) <> 0)
                     AND (:vflood IS NULL OR l.area < 0 OR (SELECT a.flood FROM areas a WHERE a.area = l.area) = :vflood));
  UPDATE viewcfg c SET c.vis_cluster = :vcluster WHERE c.id = 1;
END^

-- FRAME_FACES: the visible faces, projected vertex by vertex in SQL.
CREATE OR ALTER PROCEDURE frame_faces (vx DOUBLE PRECISION DEFAULT NULL, vy DOUBLE PRECISION DEFAULT NULL, vz DOUBLE PRECISION DEFAULT NULL,
                                       vyaw DOUBLE PRECISION DEFAULT NULL, vpitch DOUBLE PRECISION DEFAULT NULL, vfov DOUBLE PRECISION DEFAULT NULL,
                                       vfree SMALLINT DEFAULT 0)
RETURNS (face INTEGER, seq INTEGER, vf DOUBLE PRECISION, vr DOUBLE PRECISION, vu DOUBLE PRECISION,
         sx DOUBLE PRECISION, sy DOUBLE PRECISION, s DOUBLE PRECISION, t DOUBLE PRECISION, u DOUBLE PRECISION, v DOUBLE PRECISION, ent_id INTEGER)
AS
DECLARE ex DOUBLE PRECISION; DECLARE ey DOUBLE PRECISION; DECLARE ez DOUBLE PRECISION;
DECLARE fx DOUBLE PRECISION; DECLARE fy DOUBLE PRECISION; DECLARE fz DOUBLE PRECISION;
DECLARE rx DOUBLE PRECISION; DECLARE ry DOUBLE PRECISION; DECLARE rz DOUBLE PRECISION;
DECLARE ux DOUBLE PRECISION; DECLARE uy DOUBLE PRECISION; DECLARE uz DOUBLE PRECISION;
DECLARE w INTEGER; DECLARE h INTEGER; DECLARE sc DOUBLE PRECISION; DECLARE nearz DOUBLE PRECISION;
DECLARE kx DOUBLE PRECISION; DECLARE ky DOUBLE PRECISION; DECLARE pvs VARCHAR(2048) CHARACTER SET ASCII; DECLARE vcl INTEGER; DECLARE vleaf INTEGER;
DECLARE hw DOUBLE PRECISION; DECLARE hh DOUBLE PRECISION; DECLARE qx DOUBLE PRECISION; DECLARE qy DOUBLE PRECISION; DECLARE world INTEGER;
DECLARE vseq INTEGER; DECLARE eid INTEGER; DECLARE fid INTEGER; DECLARE cur INTEGER; DECLARE curent INTEGER;
DECLARE emid INTEGER; DECLARE ox DOUBLE PRECISION; DECLARE oy DOUBLE PRECISION; DECLARE oz DOUBLE PRECISION;
DECLARE cls VARCHAR(200) CHARACTER SET ASCII; DECLARE cl INTEGER; DECLARE ep DOUBLE PRECISION; DECLARE eyaw DOUBLE PRECISION; DECLARE er DOUBLE PRECISION;
DECLARE m00 DOUBLE PRECISION; DECLARE m01 DOUBLE PRECISION; DECLARE m02 DOUBLE PRECISION;
DECLARE m10 DOUBLE PRECISION; DECLARE m11 DOUBLE PRECISION; DECLARE m12 DOUBLE PRECISION;
DECLARE m20 DOUBLE PRECISION; DECLARE m21 DOUBLE PRECISION; DECLARE m22 DOUBLE PRECISION;
BEGIN
  EXECUTE PROCEDURE view_setup(vx, vy, vz, vyaw, vpitch, vfov, vfree) RETURNING_VALUES ex, ey, ez, fx, fy, fz, rx, ry, rz, ux, uy, uz, w, h, sc, nearz, kx, ky, pvs, vcl, vleaf;
  hw = w / 2e0; hh = h / 2e0;
  qx = SQRT(1 + kx * kx); qy = SQRT(1 + ky * ky);
  EXECUTE PROCEDURE mark_faces(pvs, vcl, vleaf);

  -- the faces that face the eye (or are two-sided) and whose sphere is in the frustum
  DELETE FROM sel_faces;
  INSERT INTO sel_faces (face, ent_id, ox, oy, oz)
  SELECT v.face, 0, 0, 0, 0
    FROM vis_faces v
   WHERE (v.twosided = 1 OR v.nx * :ex + v.ny * :ey + v.nz * :ez - v.dist > 0)
     AND (v.cx - :ex) * :fx + (v.cy - :ey) * :fy + (v.cz - :ez) * :fz + v.radius >= :nearz
     AND ABS((v.cx - :ex) * :rx + (v.cy - :ey) * :ry + (v.cz - :ez) * :rz)
         <= ((v.cx - :ex) * :fx + (v.cy - :ey) * :fy + (v.cz - :ez) * :fz) * :kx + v.radius * :qx
     AND ABS((v.cx - :ex) * :ux + (v.cy - :ey) * :uy + (v.cz - :ez) * :uz)
         <= ((v.cx - :ex) * :fx + (v.cy - :ey) * :fy + (v.cz - :ez) * :fz) * :ky + v.radius * :qy;
  SELECT g.world_model FROM game g WHERE g.id = 1 INTO world;
  FOR SELECT e.id, e.model_id, e.x, e.y, e.z, e.clusters, e.cluster, e.pitch, e.yaw, e.roll
        FROM ents e JOIN models m ON m.id = e.model_id
       WHERE m.kind = 'B' AND e.model_id <> :world AND e.solid <> 1 AND e.alpha = 0
        INTO eid, emid, ox, oy, oz, cls, cl, ep, eyaw, er
  DO
  BEGIN
    IF (clusters_visible(pvs, cls, cl) = 0) THEN CONTINUE;
    IF (ep = 0 AND eyaw = 0 AND er = 0) THEN
      INSERT INTO sel_faces (face, ent_id, ox, oy, oz)
      SELECT f.id, :eid, :ox, :oy, :oz FROM faces f
       WHERE f.model_id = :emid AND BIN_AND(f.flags, 128) = 0
         AND (f.twosided = 1 OR f.nx * (:ex - :ox) + f.ny * (:ey - :oy) + f.nz * (:ez - :oz) - f.dist > 0)
         AND (f.cx + :ox - :ex) * :fx + (f.cy + :oy - :ey) * :fy + (f.cz + :oz - :ez) * :fz + f.radius >= :nearz
         AND ABS((f.cx + :ox - :ex) * :rx + (f.cy + :oy - :ey) * :ry + (f.cz + :oz - :ez) * :rz)
             <= ((f.cx + :ox - :ex) * :fx + (f.cy + :oy - :ey) * :fy + (f.cz + :oz - :ez) * :fz) * :kx + f.radius * :qx
         AND ABS((f.cx + :ox - :ex) * :ux + (f.cy + :oy - :ey) * :uy + (f.cz + :oz - :ez) * :uz)
             <= ((f.cx + :ox - :ex) * :fx + (f.cy + :oy - :ey) * :fy + (f.cz + :oz - :ez) * :fz) * :ky + f.radius * :qy;
    ELSE
    BEGIN
      EXECUTE PROCEDURE angle_matrix(ep, eyaw, er) RETURNING_VALUES m00, m01, m02, m10, m11, m12, m20, m21, m22;
      INSERT INTO sel_faces (face, ent_id, ox, oy, oz, m00, m01, m02, m10, m11, m12, m20, m21, m22)
      SELECT f.id, :eid, :ox, :oy, :oz, :m00, :m01, :m02, :m10, :m11, :m12, :m20, :m21, :m22 FROM faces f WHERE f.model_id = :emid AND BIN_AND(f.flags, 128) = 0;
    END
  END

  -- one cursor over the selected faces' vertices: the rotation, the view transform and the
  -- projection are in the select list, evaluated by the engine rather than as PSQL statements.
  -- The (face, seq) key walks each face's vertices in order. Vertices behind the near plane
  -- project to NULL; the painter clips those edges in view space.
  cur = -1; curent = -1;
  FOR SELECT v.ent_id, f.id, fv.seq,
             (v.m00 * fv.x + v.m01 * fv.y + v.m02 * fv.z + v.ox - :ex) * :fx + (v.m10 * fv.x + v.m11 * fv.y + v.m12 * fv.z + v.oy - :ey) * :fy + (v.m20 * fv.x + v.m21 * fv.y + v.m22 * fv.z + v.oz - :ez) * :fz,
             (v.m00 * fv.x + v.m01 * fv.y + v.m02 * fv.z + v.ox - :ex) * :rx + (v.m10 * fv.x + v.m11 * fv.y + v.m12 * fv.z + v.oy - :ey) * :ry + (v.m20 * fv.x + v.m21 * fv.y + v.m22 * fv.z + v.oz - :ez) * :rz,
             (v.m00 * fv.x + v.m01 * fv.y + v.m02 * fv.z + v.ox - :ex) * :ux + (v.m10 * fv.x + v.m11 * fv.y + v.m12 * fv.z + v.oy - :ey) * :uy + (v.m20 * fv.x + v.m21 * fv.y + v.m22 * fv.z + v.oz - :ez) * :uz,
             fv.s, fv.t, fv.u, fv.v
        FROM sel_faces v
        JOIN faces f ON f.id = v.face
        JOIN face_verts fv ON fv.face = f.id
        INTO eid, fid, vseq, vf, vr, vu, s, t, u, v
  DO
  BEGIN
    IF (fid <> cur OR eid <> curent OR vseq = 0) THEN
    BEGIN
      cur = fid; curent = eid; face = fid; ent_id = eid;
    END
    seq = vseq;
    IF (vf >= nearz) THEN
    BEGIN
      sx = hw + vr * sc / vf; sy = hh - vu * sc / vf;
    END
    ELSE
    BEGIN
      sx = NULL; sy = NULL;
    END
    SUSPEND;
  END
END^

-- FRAME_ALL: the frame as one result set, so the page makes one round trip to the
-- engine per frame. SQL decides what is visible (PVS, back faces, frustum); the painter transforms
-- the vertices it already holds from the BSP. kind:
--   1 faces (i2 ent, d1..3 origin, lst the face ids)
--   8 projected vertex, mode 1 only (i1 face, i2 seq, i3 ent, d1..9 vf vr vu sx sy s t u v)
--   2 an MD3 entity (i1 id, i2 model, i3 frame, i4 weapon, i5 effects, d1..6 pose, d7 legs_time, d8 torso_time, s "pmodel/skin" or NULL,
--                    lst "legs_anim,torso_anim,health,classname")
--   4 sound after last_sound (i1 id, i2 ent, i3 chan, d1 vol, d2 attn, d3..5 at, s name)
--   5 effect after last_fx (i1 id, i2 kind, i3 n, d1..6 at/to)
--   6 brush-model pose (i1 ent, d1..3 angles)
--   7 the looped speakers that are on (lst their ids), when want_speakers = 1
--   9 a console line (i1 id, d1 time, s text)
--  11 a mover's looping sound where it is now (i1 ent, d1..3 the middle of its brush: CG_SetEntitySoundPosition)
--  13 capture the flag's flags (i1 the red one's status, i2 the blue one's: 0 at its base, 1 taken, 2 dropped; i3 the
--     flag the player carries: 1 red, 2 blue). A carrier has the flag's bit in its effects (131072 red, 262144 blue)
--  12 a missile's flight sound (i1 ent, d1..3 where it is, s the sound: CG_Missile's weapon missileSound), and a
--     bot's gun's (CG_AddPlayerWeapon: its firingSound while it fires, else its readySound)
CREATE OR ALTER PROCEDURE frame_all (mode SMALLINT, last_sound INTEGER, last_fx INTEGER, want_speakers SMALLINT,
                                     vx DOUBLE PRECISION DEFAULT NULL, vy DOUBLE PRECISION DEFAULT NULL, vz DOUBLE PRECISION DEFAULT NULL,
                                     vyaw DOUBLE PRECISION DEFAULT NULL, vpitch DOUBLE PRECISION DEFAULT NULL, vfov DOUBLE PRECISION DEFAULT NULL)
RETURNS (kind SMALLINT, i1 INTEGER, i2 INTEGER, i3 INTEGER, i4 INTEGER, i5 INTEGER,
         d1 DOUBLE PRECISION, d2 DOUBLE PRECISION, d3 DOUBLE PRECISION, d4 DOUBLE PRECISION, d5 DOUBLE PRECISION,
         d6 DOUBLE PRECISION, d7 DOUBLE PRECISION, d8 DOUBLE PRECISION, d9 DOUBLE PRECISION, s VARCHAR(200),
         lst BLOB SUB_TYPE TEXT CHARACTER SET ASCII)
AS
DECLARE ex DOUBLE PRECISION; DECLARE ey DOUBLE PRECISION; DECLARE ez DOUBLE PRECISION;
DECLARE fx DOUBLE PRECISION; DECLARE fy DOUBLE PRECISION; DECLARE fz DOUBLE PRECISION;
DECLARE rx DOUBLE PRECISION; DECLARE ry DOUBLE PRECISION; DECLARE rz DOUBLE PRECISION;
DECLARE ux DOUBLE PRECISION; DECLARE uy DOUBLE PRECISION; DECLARE uz DOUBLE PRECISION;
DECLARE w INTEGER; DECLARE h INTEGER; DECLARE sc DOUBLE PRECISION; DECLARE nearz DOUBLE PRECISION;
DECLARE kx DOUBLE PRECISION; DECLARE ky DOUBLE PRECISION; DECLARE pvs VARCHAR(2048) CHARACTER SET ASCII; DECLARE vcl INTEGER; DECLARE vleaf INTEGER;
DECLARE qx DOUBLE PRECISION; DECLARE qy DOUBLE PRECISION; DECLARE world INTEGER; DECLARE pe INTEGER; DECLARE lname VARCHAR(64); DECLARE lid INTEGER;
DECLARE eid INTEGER; DECLARE emid INTEGER; DECLARE cls VARCHAR(200) CHARACTER SET ASCII; DECLARE cl INTEGER; DECLARE rot SMALLINT;
DECLARE vis SMALLINT; DECLARE vis_cl INTEGER; DECLARE varea INTEGER; DECLARE ea INTEGER;
DECLARE pm VARCHAR(16); DECLARE ps VARCHAR(16); DECLARE la INTEGER; DECLARE ta INTEGER; DECLARE hp INTEGER; DECLARE cn VARCHAR(40); DECLARE alpha SMALLINT;
DECLARE tn DOUBLE PRECISION; DECLARE fid INTEGER; DECLARE free_ SMALLINT; DECLARE fteam SMALLINT;
BEGIN
  SELECT g.world_model FROM game g WHERE g.id = 1 INTO world;
  pe = player_ent();
  -- mode: 1 the vertices projected here too; 2 a free camera (a demo watched from outside): the eye as given, and
  -- the player's own body drawn as the others are
  free_ = IIF(BIN_AND(mode, 2) <> 0, 1, 0);
  IF (free_ = 1) THEN pe = -1;
  EXECUTE PROCEDURE view_setup(vx, vy, vz, vyaw, vpitch, vfov, free_) RETURNING_VALUES ex, ey, ez, fx, fy, fz, rx, ry, rz, ux, uy, uz, w, h, sc, nearz, kx, ky, pvs, vcl, vleaf;
  qx = SQRT(1 + kx * kx); qy = SQRT(1 + ky * ky);
  SELECT l.area FROM leaves l WHERE l.id = :vleaf INTO varea;
  -- the eye this frame was culled for (a predicted one may have been clamped): the page paints from it
  kind = 10; d1 = ex; d2 = ey; d3 = ez;
  SUSPEND;
  d1 = NULL; d2 = NULL; d3 = NULL;
  -- capture the flag: where the two flags are (0 at its base, 1 taken, 2 dropped) and the one the player carries,
  -- for the status bar (CG_DrawTeamInfo's flag icons)
  IF ((SELECT g.gametype FROM game g WHERE g.id = 1) = 4) THEN
  BEGIN
    kind = 13; i1 = ctf_status(1); i2 = ctf_status(2); i3 = ctf_carried(player_ent());
    SUSPEND;
    i1 = NULL; i2 = NULL; i3 = NULL;
  END
  -- a team game: the team's players for the overlay (TeamplayInfoMessage: the top eight by score in their own
  -- order, each with its place, health, armour, gun and powerups; ours, or the team of the one we follow)
  IF ((SELECT g.gametype FROM game g WHERE g.id = 1) >= 3) THEN
  BEGIN
    kind = 14;
    tn = now_();
    FOR SELECT e.id, MAXVALUE(0, e.health), IIF(e.classname = 'player', p.armor, e.armor), IIF(e.classname = 'player', p.weapon, e.weapon),
               IIF(e.health > 0,
                   IIF(IIF(e.classname = 'player', p.quad_finished, e.quad_finished) > :tn, 1, 0) + IIF(IIF(e.classname = 'player', p.enviro_finished, e.enviro_finished) > :tn, 2, 0)
                   + IIF(IIF(e.classname = 'player', p.haste_finished, e.haste_finished) > :tn, 4, 0) + IIF(IIF(e.classname = 'player', p.invis_finished, e.invis_finished) > :tn, 8, 0)
                   + IIF(IIF(e.classname = 'player', p.regen_finished, e.regen_finished) > :tn, 16, 0)
                   + IIF(BIN_AND(e.effects, 131072) <> 0, 64, 0) + IIF(BIN_AND(e.effects, 262144) <> 0, 128, 0), 0),
               TRIM(IIF(e.classname = 'player', COALESCE(p.name, 'Player'), e.bot))
          FROM ents e JOIN player p ON p.id = 1
         WHERE e.classname IN ('player', 'bot') AND e.pteam IN (1, 2)
           AND e.pteam = (SELECT m.pteam FROM ents m WHERE m.id = COALESCE(p.follow_id, p.ent_id))
           AND (e.classname = 'bot' OR p.spectator = 0)
           AND e.id IN (SELECT FIRST 8 t.id FROM ents t WHERE t.classname IN ('player', 'bot') AND t.pteam = e.pteam
                         ORDER BY IIF(t.classname = 'player', p.frags, t.frags) DESC, t.id)
         ORDER BY e.id
          INTO i1, i2, i3, i4, i5, s DO
    BEGIN
      EXECUTE PROCEDURE team_loc_cached(i1) RETURNING_VALUES lid;
      d1 = NULL; d2 = NULL;
      SELECT o.color, o.message FROM locations o WHERE o.id = :lid INTO d1, lname;
      d2 = (SELECT COALESCE(MAX(CHAR_LENGTH(TRIM(o.message))), 0) FROM locations o);   -- (the place column's width: the map's longest name, none when it names none)
      s = s || ASCII_CHAR(9) || COALESCE(lname, '');
      lname = NULL;
      SUSPEND;
    END
    i1 = NULL; i2 = NULL; i3 = NULL; i4 = NULL; i5 = NULL; d1 = NULL; d2 = NULL; s = NULL;
  END
  IF (BIN_AND(mode, 1) = 1) THEN
  BEGIN
    kind = 8;
    FOR SELECT f.face, f.seq, f.ent_id, f.vf, f.vr, f.vu, f.sx, f.sy, f.s, f.t, f.u, f.v FROM frame_faces(:vx, :vy, :vz, :vyaw, :vpitch, :vfov, :free_) f INTO i1, i2, i3, d1, d2, d3, d4, d5, d6, d7, d8, d9 DO SUSPEND;
    i3 = NULL; d4 = NULL; d5 = NULL; d6 = NULL; d7 = NULL; d8 = NULL; d9 = NULL;
  END
  ELSE
  BEGIN
    EXECUTE PROCEDURE mark_faces(pvs, vcl, vleaf);
    kind = 1; i2 = 0; d1 = 0; d2 = 0; d3 = 0;
    SELECT LIST(v.face, ',')
      FROM vis_faces v
     WHERE (v.twosided = 1 OR v.nx * :ex + v.ny * :ey + v.nz * :ez - v.dist > 0)
       AND (v.cx - :ex) * :fx + (v.cy - :ey) * :fy + (v.cz - :ez) * :fz + v.radius >= :nearz
       AND ABS((v.cx - :ex) * :rx + (v.cy - :ey) * :ry + (v.cz - :ez) * :rz)
           <= ((v.cx - :ex) * :fx + (v.cy - :ey) * :fy + (v.cz - :ez) * :fz) * :kx + v.radius * :qx
       AND ABS((v.cx - :ex) * :ux + (v.cy - :ey) * :uy + (v.cz - :ez) * :uz)
           <= ((v.cx - :ex) * :fx + (v.cy - :ey) * :fy + (v.cz - :ez) * :fz) * :ky + v.radius * :qy
      INTO lst;
    IF (lst IS NOT NULL) THEN SUSPEND;

    -- the brush-model entities in the PVS. Whether a model's clusters are in the PVS is decided
    -- once per view cluster and kept on the row until the model is relinked.
    FOR SELECT e.id, e.model_id, e.x, e.y, e.z, e.clusters, e.cluster, IIF(e.pitch <> 0 OR e.yaw <> 0 OR e.roll <> 0, 1, 0), e.vis_cl, e.vis
          FROM ents e JOIN models m ON m.id = e.model_id
         WHERE m.kind = 'B' AND e.model_id <> :world AND e.solid <> 1 AND e.alpha = 0
           AND (e.area1 IS NULL OR areas_connected(:varea, e.area1) = 1 OR areas_connected(:varea, e.area2) = 1)
          INTO eid, emid, d1, d2, d3, cls, cl, rot, vis_cl, vis
    DO
    BEGIN
      IF (vis_cl IS DISTINCT FROM vcl OR vis IS NULL) THEN
      BEGIN
        vis = clusters_visible(pvs, cls, cl);
        UPDATE ents e SET e.vis_cl = :vcl, e.vis = :vis WHERE e.id = :eid;
      END
      IF (vis = 0) THEN CONTINUE;
      i2 = eid;
      SELECT LIST(f.id, ',')
        FROM faces f
       WHERE f.model_id = :emid AND BIN_AND(f.flags, 128) = 0
         AND (:rot = 1 OR (
             (f.twosided = 1 OR f.nx * (:ex - :d1) + f.ny * (:ey - :d2) + f.nz * (:ez - :d3) - f.dist > 0)
         AND (f.cx + :d1 - :ex) * :fx + (f.cy + :d2 - :ey) * :fy + (f.cz + :d3 - :ez) * :fz + f.radius >= :nearz
         AND ABS((f.cx + :d1 - :ex) * :rx + (f.cy + :d2 - :ey) * :ry + (f.cz + :d3 - :ez) * :rz)
             <= ((f.cx + :d1 - :ex) * :fx + (f.cy + :d2 - :ey) * :fy + (f.cz + :d3 - :ez) * :fz) * :kx + f.radius * :qx
         AND ABS((f.cx + :d1 - :ex) * :ux + (f.cy + :d2 - :ey) * :uy + (f.cz + :d3 - :ez) * :uz)
             <= ((f.cx + :d1 - :ex) * :fx + (f.cy + :d2 - :ey) * :fy + (f.cz + :d3 - :ez) * :fz) * :ky + f.radius * :qy))
        INTO lst;
      IF (lst IS NOT NULL) THEN SUSPEND;
    END
    lst = NULL;
  END

  -- the MD3 entities (items, missiles, gibs) and the player models (bots, corpses) in the frustum and
  -- the PVS, with their pose. The frustum test is in the WHERE clause so only the entities in view
  -- reach the PVS test; the sphere is the model's radius plus a margin that covers a player's box.
  kind = 2;
  tn = now_();
  SELECT COALESCE(p.follow_id, -1) FROM player p WHERE p.id = 1 INTO fid;   -- the one followed is not drawn: we are behind its eyes
  -- our team in a team game, for the marker over our teammates' heads (CG_PlayerSprites: cg_drawFriend); none for
  -- a spectator
  SELECT IIF(g.gametype >= 3 AND p.spectator = 0, o.pteam, 0) FROM game g CROSS JOIN player p JOIN ents o ON o.id = p.ent_id WHERE g.id = 1 AND p.id = 1 INTO fteam;
  FOR SELECT e.id, e.model_id, e.frame, e.weapon,
             -- the medal over the head for two seconds: 8192 excellent, 16384 gauntlet, 32768 impressive, and capture
             -- the flag's 524288 capture, 1048576 assist, 2097152 defence
             e.effects + IIF(e.award > 0 AND e.award_time > :tn - 2, CASE e.award WHEN 1 THEN 8192 WHEN 2 THEN 32768 WHEN 3 THEN 16384
                                                                                  WHEN 4 THEN 524288 WHEN 5 THEN 1048576 WHEN 6 THEN 2097152 ELSE 0 END, 0)
                       + IIF(e.waterlevel > 0 AND e.movetype IN (9, 10) AND e.classname <> 'item' AND BIN_AND(e.watertype, 32) <> 0, 65536, 0)   -- a missile in water
                       + IIF(e.pmodel IS NOT NULL AND e.health > 0 AND COALESCE(e.quad_finished, 0) > :tn AND BIN_AND(e.effects, 512) = 0, 512, 0)   -- EF_QUAD: its blue light
                       + IIF(:fteam > 0 AND e.pteam = :fteam AND e.classname = 'bot' AND e.health > 0, 8388608, 0)   -- a living teammate: the friend marker
                       -- the other powerups a bot carries, for their shells and the haste's smoke: 256 invisible,
                       -- 1024 regeneration, 2048 haste, 4096 battle suit
                       + IIF(e.pmodel IS NOT NULL AND e.health > 0 AND e.invis_finished > :tn, 256, 0) + IIF(e.pmodel IS NOT NULL AND e.health > 0 AND e.regen_finished > :tn, 1024, 0)
                       + IIF(e.pmodel IS NOT NULL AND e.health > 0 AND e.haste_finished > :tn, 2048, 0) + IIF(e.pmodel IS NOT NULL AND e.health > 0 AND e.enviro_finished > :tn, 4096, 0),
             e.x, e.y, e.z, e.pitch, e.yaw, e.roll, e.legs_time, e.torso_time,
             IIF(e.pmodel IS NULL, NULL, e.color1),   -- a player's "color1": its rail gun glows in it
             e.pmodel, e.pskin, e.legs_anim, e.torso_anim, e.health, e.classname, e.cluster, e.clusters, (SELECT l.area FROM leaves l WHERE l.id = e.leaf)
        FROM ents e LEFT JOIN models m ON m.id = e.model_id
       WHERE (m.kind IN ('M', 'S') OR e.pmodel IS NOT NULL) AND e.id <> :pe AND e.id <> :fid
         -- (the player's own body is kept out of sight by its alpha: a free camera sees it, alive and in the match)
         AND (e.alpha = 0 OR (:free_ = 1 AND e.classname = 'player' AND e.health > 0
                              AND EXISTS (SELECT 1 FROM player p WHERE p.id = 1 AND p.spectator = 0)))
         -- the snapshot's entities light what is in view from outside it (R_AddLightToScene): a missile or a
         -- player (its flash, its quad) within a light's reach of the frustum, 300, comes too
         AND (e.x - :ex) * :fx + (e.y - :ey) * :fy + (e.z - :ez) * :fz + COALESCE(m.radius, 0) + IIF(e.movetype IN (9, 10) OR e.pmodel IS NOT NULL, 300, 64) >= :nearz
         AND ABS((e.x - :ex) * :rx + (e.y - :ey) * :ry + (e.z - :ez) * :rz)
             <= ((e.x - :ex) * :fx + (e.y - :ey) * :fy + (e.z - :ez) * :fz + COALESCE(m.radius, 0) + 64) * :kx + COALESCE(m.radius, 0) + IIF(e.movetype IN (9, 10) OR e.pmodel IS NOT NULL, 300, 64)
        INTO i1, i2, i3, i4, i5, d1, d2, d3, d4, d5, d6, d7, d8, d9, pm, ps, la, ta, hp, cn, cl, cls, ea
  DO
  BEGIN
    IF (clusters_visible(pvs, cls, COALESCE(cl, (SELECT l.cluster FROM leaves l WHERE l.id = point_leaf(:d1, :d2, :d3)))) = 0) THEN CONTINUE;
    IF (areas_connected(varea, ea) = 0) THEN CONTINUE;   -- behind a shut door
    s = IIF(pm IS NULL, NULL, pm || '/' || COALESCE(ps, 'default'));
    lst = la || ',' || ta || ',' || hp || ',' || cn;
    SUSPEND;
  END
  i1 = NULL; i2 = NULL; i3 = NULL; i4 = NULL; i5 = NULL; d1 = NULL; d2 = NULL; d3 = NULL; d4 = NULL; d5 = NULL; d6 = NULL; d7 = NULL; d8 = NULL; d9 = NULL; s = NULL; lst = NULL;
  kind = 4;
  FOR SELECT se.id, se.ent_id, se.chan, se.vol, se.attn, se.x, se.y, se.z, se.snd FROM sound_events se WHERE se.id > :last_sound ORDER BY se.id
        INTO i1, i2, i3, d1, d2, d3, d4, d5, s DO SUSPEND;
  kind = 5; s = NULL;
  FOR SELECT fe.id, fe.kind, fe.n, fe.x, fe.y, fe.z, fe.x2, fe.y2, fe.z2 FROM fx_events fe WHERE fe.id > :last_fx ORDER BY fe.id
        INTO i1, i2, i3, d1, d2, d3, d4, d5, d6 DO SUSPEND;
  kind = 6; i2 = NULL; i3 = NULL; d4 = NULL; d5 = NULL; d6 = NULL;
  FOR SELECT e.id, e.pitch, e.yaw, e.roll FROM ents e JOIN models m ON m.id = e.model_id
       WHERE m.kind = 'B' AND (e.pitch <> 0 OR e.yaw <> 0 OR e.roll <> 0) INTO i1, d1, d2, d3 DO SUSPEND;
  kind = 9; d2 = NULL; d3 = NULL;
  FOR SELECT m.id, m.time_, m.msg FROM messages m ORDER BY m.id INTO i1, d1, s DO SUSPEND;
  -- a looping mover's sound goes with it (CG_EntityEffects: trap_S_UpdateEntityPosition every frame, in view or not)
  kind = 11; s = NULL;
  FOR SELECT e.id, e.x + (e.minx + e.maxx) / 2, e.y + (e.miny + e.maxy) / 2, e.z + (e.minz + e.maxz) / 2
        FROM ents e WHERE e.loop_sound IS NOT NULL INTO i1, d1, d2, d3 DO SUSPEND;
  -- CG_Missile: a rocket and a BFG ball loop rockfly.wav as they fly, a plasma bolt lasfly.wav (a grenade nothing),
  -- wherever they are in the snapshot, in view or not; with their velocity (BG_EvaluateTrajectoryDelta), for the
  -- doppler
  kind = 12;
  FOR SELECT e.id, e.x, e.y, e.z, e.vx, e.vy, e.vz, TRIM(IIF(e.classname = 'plasma', 'sound/weapons/plasma/lasfly.wav', 'sound/weapons/rocket/rockfly.wav'))
        FROM ents e WHERE e.classname IN ('rocket', 'plasma', 'bfg') INTO i1, d1, d2, d3, d4, d5, d6, s DO SUSPEND;
  d4 = NULL; d5 = NULL; d6 = NULL;
  -- CG_AddPlayerWeapon for the bots: the lightning gun hums fsthum.wav up and lg_hum.wav firing, the gauntlet
  -- runs fstrun.wav firing, the railgun hums rg_hum.wav, the BFG bfg_hum.wav (firing: a shot within the last
  -- quarter second, its torso's attack restarted)
  FOR SELECT b.id, b.x, b.y, b.z, b.snd FROM (
        SELECT e.id, e.x, e.y, e.z,
               TRIM(CASE WHEN e.weapon = 32 AND e.torso_anim = 7 AND e.torso_time > :tn - 0.25e0 THEN 'sound/weapons/lightning/lg_hum.wav'
                         WHEN e.weapon = 1 AND e.torso_anim = 8 AND e.torso_time > :tn - 0.25e0 THEN 'sound/weapons/melee/fstrun.wav'
                         WHEN e.weapon = 32 THEN 'sound/weapons/melee/fsthum.wav' WHEN e.weapon = 64 THEN 'sound/weapons/railgun/rg_hum.wav'
                         WHEN e.weapon = 256 THEN 'sound/weapons/bfg/bfg_hum.wav' END) snd
          FROM ents e WHERE e.classname = 'bot' AND e.health > 0 AND e.deadflag = 0 AND e.weapon IN (1, 32, 64, 256) AND COALESCE(e.st, '') <> 'queue') b
       WHERE b.snd IS NOT NULL INTO i1, d1, d2, d3, s DO SUSPEND;
  d1 = NULL; d2 = NULL; d3 = NULL; s = NULL;
  IF (want_speakers = 1) THEN
  BEGIN
    kind = 7; i1 = NULL; d1 = NULL; s = NULL;
    SELECT LIST(e.id, ',') FROM ents e WHERE (e.classname = 'target_speaker' AND e.count_ = 1) OR e.loop_sound IS NOT NULL INTO lst;
    SUSPEND;
  END
END^

-- FRAME_PORTAL: what a portal's camera or a mirror sees (R_MirrorViewBySurface's second view), for the page to
-- paint behind the surface. The eye and its axes come from the page (the camera's, turned as the viewer
-- turns, or the eye reflected in the mirror; roll included, so no trace or clamp as VIEW_SETUP does); the PVS
-- is the one at px..pz (the camera, the mirror's surface entity), its faces kept in PORTAL_FACES while that
-- stays in its cluster. A mirror's clip plane (cnx..cd, zero for none) leaves out the faces wholly behind it
-- and the models whose origin is (the painters cut what straddles it).
-- Rows as FRAME_ALL's: the world faces (kind 1) and the models in the frustum (kind 2).
CREATE OR ALTER PROCEDURE frame_portal (ex DOUBLE PRECISION, ey DOUBLE PRECISION, ez DOUBLE PRECISION,
                                        fx DOUBLE PRECISION, fy DOUBLE PRECISION, fz DOUBLE PRECISION,
                                        rx DOUBLE PRECISION, ry DOUBLE PRECISION, rz DOUBLE PRECISION,
                                        ux DOUBLE PRECISION, uy DOUBLE PRECISION, uz DOUBLE PRECISION, vfov DOUBLE PRECISION,
                                        px DOUBLE PRECISION, py DOUBLE PRECISION, pz DOUBLE PRECISION,
                                        cnx DOUBLE PRECISION, cny DOUBLE PRECISION, cnz DOUBLE PRECISION, cd DOUBLE PRECISION)
RETURNS (kind SMALLINT, i1 INTEGER, i2 INTEGER, i3 INTEGER, i4 INTEGER, i5 INTEGER,
         d1 DOUBLE PRECISION, d2 DOUBLE PRECISION, d3 DOUBLE PRECISION, d4 DOUBLE PRECISION, d5 DOUBLE PRECISION,
         d6 DOUBLE PRECISION, d7 DOUBLE PRECISION, d8 DOUBLE PRECISION, d9 DOUBLE PRECISION, s VARCHAR(200),
         lst BLOB SUB_TYPE TEXT CHARACTER SET ASCII)
AS
DECLARE w INTEGER; DECLARE h INTEGER; DECLARE nearz DOUBLE PRECISION; DECLARE kx DOUBLE PRECISION; DECLARE ky DOUBLE PRECISION;
DECLARE qx DOUBLE PRECISION; DECLARE qy DOUBLE PRECISION; DECLARE world INTEGER; DECLARE leaf INTEGER;
DECLARE pvs VARCHAR(2048) CHARACTER SET ASCII; DECLARE vcl INTEGER; DECLARE cur INTEGER;
DECLARE pm VARCHAR(16); DECLARE ps VARCHAR(16); DECLARE la INTEGER; DECLARE ta INTEGER; DECLARE hp INTEGER; DECLARE cn VARCHAR(40);
DECLARE cl INTEGER; DECLARE cls VARCHAR(200) CHARACTER SET ASCII;
BEGIN
  SELECT g.world_model FROM game g WHERE g.id = 1 INTO world;
  SELECT c.w, c.h, c.near_z, c.portal_cluster FROM viewcfg c WHERE c.id = 1 INTO w, h, nearz, cur;
  kx = TAN(vfov * 0.5e0 * 0.0174532925e0); ky = kx * h / w;
  qx = SQRT(1 + kx * kx); qy = SQRT(1 + ky * ky);
  leaf = point_leaf(px, py, pz);
  SELECT l.pvs, l.cluster FROM leaves l WHERE l.id = :leaf INTO pvs, vcl;
  IF (pvs IS NULL) THEN pvs = '';
  IF (vcl IS NULL) THEN vcl = -1;
  IF (cur IS DISTINCT FROM vcl) THEN
  BEGIN
    DELETE FROM portal_faces;
    INSERT INTO portal_faces (face, nx, ny, nz, dist, twosided, cx, cy, cz, radius)
    SELECT f.id, f.nx, f.ny, f.nz, f.dist, f.twosided, f.cx, f.cy, f.cz, f.radius
      FROM faces f
     WHERE f.model_id = :world AND BIN_AND(f.flags, 128) = 0
       AND f.id IN (SELECT lf.face
                      FROM leaves l
                      JOIN leaffaces lf ON lf.id >= l.first_lf AND lf.id < l.first_lf + l.num_lf
                     WHERE l.cluster >= 0 AND l.num_lf > 0
                       AND (:pvs = '' OR BIN_AND(POSITION(SUBSTRING(:pvs FROM BIN_SHR(l.cluster, 2) + 1 FOR 1), '0123456789abcdef') - 1, BIN_SHL(1, BIN_AND(l.cluster, 3))) <> 0));
    UPDATE viewcfg c SET c.portal_cluster = :vcl WHERE c.id = 1;
  END
  kind = 1; i2 = 0; d1 = 0; d2 = 0; d3 = 0;
  SELECT LIST(v.face, ',')
    FROM portal_faces v
   WHERE (v.twosided = 1 OR v.nx * :ex + v.ny * :ey + v.nz * :ez - v.dist > 0)
     AND v.cx * :cnx + v.cy * :cny + v.cz * :cnz - :cd >= -v.radius
     AND (v.cx - :ex) * :fx + (v.cy - :ey) * :fy + (v.cz - :ez) * :fz + v.radius >= :nearz
     AND ABS((v.cx - :ex) * :rx + (v.cy - :ey) * :ry + (v.cz - :ez) * :rz)
         <= ((v.cx - :ex) * :fx + (v.cy - :ey) * :fy + (v.cz - :ez) * :fz) * :kx + v.radius * :qx
     AND ABS((v.cx - :ex) * :ux + (v.cy - :ey) * :uy + (v.cz - :ez) * :uz)
         <= ((v.cx - :ex) * :fx + (v.cy - :ey) * :fy + (v.cz - :ez) * :fz) * :ky + v.radius * :qy
    INTO lst;
  IF (lst IS NOT NULL) THEN SUSPEND;
  lst = NULL; d1 = NULL; d2 = NULL; d3 = NULL; i2 = NULL;
  -- the models the camera sees (everyone, the player too: it may walk into its own view; and in a mirror, the
  -- player's body, which only mirror views draw: RF_THIRD_PERSON)
  kind = 2;
  FOR SELECT e.id, e.model_id, e.frame, e.weapon, e.effects, e.x, e.y, e.z, e.pitch, e.yaw, e.roll, e.legs_time, e.torso_time,
             IIF(e.pmodel IS NULL, NULL, e.color1),
             e.pmodel, e.pskin, e.legs_anim, e.torso_anim, e.health, e.classname, e.cluster, e.clusters
        FROM ents e LEFT JOIN models m ON m.id = e.model_id
       WHERE (m.kind IN ('M', 'S') OR e.pmodel IS NOT NULL)
         AND (e.alpha = 0 OR (e.classname = 'player' AND e.health > 0 AND (:cnx <> 0 OR :cny <> 0 OR :cnz <> 0)
                              AND EXISTS (SELECT 1 FROM player p WHERE p.id = 1 AND p.spectator = 0)))
         AND e.x * :cnx + e.y * :cny + e.z * :cnz - :cd >= 0
         AND (e.x - :ex) * :fx + (e.y - :ey) * :fy + (e.z - :ez) * :fz + COALESCE(m.radius, 0) + 64 >= :nearz
         AND ABS((e.x - :ex) * :rx + (e.y - :ey) * :ry + (e.z - :ez) * :rz)
             <= ((e.x - :ex) * :fx + (e.y - :ey) * :fy + (e.z - :ez) * :fz + COALESCE(m.radius, 0) + 64) * :kx + COALESCE(m.radius, 0) + 64
        INTO i1, i2, i3, i4, i5, d1, d2, d3, d4, d5, d6, d7, d8, d9, pm, ps, la, ta, hp, cn, cl, cls
  DO
  BEGIN
    IF (clusters_visible(pvs, cls, COALESCE(cl, (SELECT l.cluster FROM leaves l WHERE l.id = point_leaf(:d1, :d2, :d3)))) = 0) THEN CONTINUE;
    s = IIF(pm IS NULL, NULL, pm || '/' || COALESCE(ps, 'default'));
    lst = la || ',' || ta || ',' || hp || ',' || cn;
    SUSPEND;
  END
END^

-- FRAME_FACES_FAST: the faces to draw, one row each (FRAME_ALL's lists split), for scripts and the console
CREATE OR ALTER PROCEDURE frame_faces_fast
RETURNS (face INTEGER, ent_id INTEGER, ox DOUBLE PRECISION, oy DOUBLE PRECISION, oz DOUBLE PRECISION)
AS
DECLARE lst BLOB SUB_TYPE TEXT CHARACTER SET ASCII; DECLARE buf VARCHAR(32000) CHARACTER SET ASCII;
DECLARE p INTEGER; DECLARE q INTEGER; DECLARE n INTEGER; DECLARE off INTEGER;
BEGIN
  FOR SELECT r.i2, r.d1, r.d2, r.d3, r.lst FROM frame_all(0, 2147483647, 2147483647, 0) r WHERE r.kind = 1 INTO ent_id, ox, oy, oz, lst
  DO
  BEGIN
    n = CHAR_LENGTH(lst); off = 1;
    WHILE (off <= n) DO
    BEGIN
      -- 32000 characters at a time, cut at a ','
      buf = SUBSTRING(lst FROM off FOR 32000);
      IF (off + 32000 <= n) THEN
      BEGIN
        q = CHAR_LENGTH(buf);
        WHILE (q > 0 AND SUBSTRING(buf FROM q FOR 1) <> ',') DO q = q - 1;
        buf = SUBSTRING(buf FROM 1 FOR q);
      END
      off = off + CHAR_LENGTH(buf);
      p = 1;
      WHILE (p <= CHAR_LENGTH(buf)) DO
      BEGIN
        q = POSITION(',', buf, p);
        IF (q = 0) THEN q = CHAR_LENGTH(buf) + 1;
        face = CAST(SUBSTRING(buf FROM p FOR q - p) AS INTEGER);
        SUSPEND;
        p = q + 1;
      END
    END
  END
END^

-- FRAME_ENTS: the models to draw, with their pose (the entity rows of FRAME_ALL)
CREATE OR ALTER PROCEDURE frame_ents
RETURNS (id INTEGER, model_id INTEGER, frame INTEGER, weapon INTEGER, effects INTEGER,
         x DOUBLE PRECISION, y DOUBLE PRECISION, z DOUBLE PRECISION,
         pitch DOUBLE PRECISION, yaw DOUBLE PRECISION, roll DOUBLE PRECISION,
         legs_time DOUBLE PRECISION, torso_time DOUBLE PRECISION, pmodel VARCHAR(200), anims BLOB SUB_TYPE TEXT CHARACTER SET ASCII)
AS
BEGIN
  FOR SELECT r.i1, r.i2, r.i3, r.i4, r.i5, r.d1, r.d2, r.d3, r.d4, r.d5, r.d6, r.d7, r.d8, r.s, r.lst
        FROM frame_all(0, 2147483647, 2147483647, 0) r WHERE r.kind = 2
        INTO id, model_id, frame, weapon, effects, x, y, z, pitch, yaw, roll, legs_time, torso_time, pmodel, anims DO SUSPEND;
END^

SET TERM ; ^
