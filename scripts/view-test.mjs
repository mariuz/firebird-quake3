// view-test.mjs – the first-person view's offsets (src/scene.js firstPersonView), as Quake III's cgame
// has them: the kick away from a hit, the dip of a landing, the lean of the run, the bob of the steps;
// and the impact marks clipped to the world's faces (FrameState.impactMark).
// Pure JavaScript, no engine: rows shaped like Q3_TIC's.
//
//   node scripts/view-test.mjs

import fs from 'node:fs';
import { FrameState, firstPersonView, zoomedFov, fovY, wideFov, screenShape, flyCamera, swingAngle, movementDir, playerAngles, runLerpFrame, mapTorsoToWeaponFrame, viewTorsoFrame, viewHandFrames, underwaterFov, sceneLights, gunFlashOrigin, litByDlights, MAX_DLIGHTS, drawRail, drawBolt, findPortals, portalView, mirrorView, portalFade, cameraRoll, perpendicular, floorBelow, floorUnderBox, drawShadows, colorFromString, railGunColor, otherRailColor, boltImpact, ringStages, bulletStages, RING_TIME, followBolt, followOtherBolt, spriteExplosion, EXPLOSIONS } from '../src/scene.js';
import { Renderer, tagTransform, mulAxis, anglesAxis, yawAxis, animLerp, lerpFrames, nearFrame, autospriteQuads, fogST, fogFactor, md3Lod, entityFog, clipFace, polyFog, fogFade } from '../src/renderer.js';
import { parseDeform, waveValue, deformVertex, envTexCoords, parseShaderScript, surfaceLook, shellMesh, eyeInModel, stageBrightness, stageTcMatrix, stageColor, stageAlpha, shaderStages, modelPasses, modelStageColor, fogAdjust, blendFogAdjust, specularAlpha, SPECULAR_LIGHT } from '../src/shader.js';
import { Md3, parseAnimationCfg, parseSkin } from '../src/md3.js';
import { postgameMedals, careerAfter, careerAwards, healthColor, teamOverlayColumns, teamOverlayCorner } from '../src/hud.js';
import { ACTIONS, makeBinds, savedBinds, keysOf, bind, unbind, keyName, mouseCode, wheelCode } from '../src/binds.js';
import { Q3Audio, weaponLoop, dopplerRate } from '../src/audio.js';
import { parseWeights, preprocess, weightOf } from '../src/itemweights.js';
import { Pk3 } from '../src/pk3.js';
import { isFan, tessellate, Bsp } from '../src/bsp.js';

let failed = 0;
const assert = (c, m) => { if (!c) { console.error(`FAIL: ${m}`); failed++; } else console.log(`ok   ${m}`); };
const row = (o = {}) => ({
  TIME_: 10, PX: 0, PY: 0, PZ: 0, VIEW_Z: 26, YAW: 0, PITCH: 0, HEALTH: 100, DEAD: 0, MATCH_OVER: 0, ONGROUND: 1, DUCKED: 0,
  VX: 0, VY: 0, DMG_TIME: -10, DMG_TAKE: 0, DMG_SAVE: 0, DMG_X: 0, DMG_Y: 0, DMG_Z: 0, DMG_WORLD: 1, LAND_TIME: -10, LAND_CHANGE: -8, ...o,
});
// at the peak of a kick (100 ms after the hit), from a fresh state that has seen the quiet row first
const kickAt = (hit) => {
  const st = new FrameState();
  firstPersonView(row(), st);
  firstPersonView(row({ ...hit, TIME_: 10 }), st);
  return firstPersonView(row({ ...hit, TIME_: 10.1 }), st);
};

// facing +x; a hit from in front pitches the view up (negative pitch), one from the left rolls it
const front = kickAt({ DMG_TIME: 10, DMG_TAKE: 20, DMG_X: 500, DMG_Y: 0, DMG_Z: 26, DMG_WORLD: 0 });
assert(front.pitch < -4.9 && Math.abs(front.roll) < 0.01, `a hit from the front kicks the view up (pitch ${front.pitch.toFixed(2)})`);
const left = kickAt({ DMG_TIME: 10, DMG_TAKE: 20, DMG_X: 0, DMG_Y: 500, DMG_Z: 26, DMG_WORLD: 0 });
assert(left.roll > 4.9 && Math.abs(left.pitch) < 0.01, `a hit from the left rolls it (roll ${left.roll.toFixed(2)})`);
const behind = kickAt({ DMG_TIME: 10, DMG_TAKE: 20, DMG_X: -500, DMG_Y: 0, DMG_Z: 26, DMG_WORLD: 0 });
assert(behind.pitch > 4.9, `a hit from behind kicks it down (pitch ${behind.pitch.toFixed(2)})`);
const world = kickAt({ DMG_TIME: 10, DMG_TAKE: 10, DMG_WORLD: 1 });
assert(world.pitch < -4.9 && world.roll === 0, `a fall or lava kicks straight up (pitch ${world.pitch.toFixed(2)})`);
// harder the lower the health, between 5 and 10 degrees
const weak = kickAt({ DMG_TIME: 10, DMG_TAKE: 20, DMG_WORLD: 1, HEALTH: 20 });
const strong = kickAt({ DMG_TIME: 10, DMG_TAKE: 200, DMG_WORLD: 1, HEALTH: 20 });
assert(weak.pitch <= -9.9 && strong.pitch >= -10.01, `low on health the kick is the most, and never more than 10 (${weak.pitch.toFixed(1)}, ${strong.pitch.toFixed(1)})`);
// and it is gone half a second later
{
  const st = new FrameState();
  firstPersonView(row(), st);
  const hit = { DMG_TIME: 10, DMG_TAKE: 20, DMG_WORLD: 1 };
  firstPersonView(row({ ...hit, TIME_: 10 }), st);
  const after = firstPersonView(row({ ...hit, TIME_: 10.55 }), st);
  assert(Math.abs(after.pitch) < 0.01, `the kick has returned after half a second (pitch ${after.pitch.toFixed(3)})`);
}

// the landing: the view dips by the fall's size at 150 ms, and is back by 450
{
  const st = new FrameState();
  const at = (t) => firstPersonView(row({ TIME_: t, LAND_TIME: 10, LAND_CHANGE: -24 }), st);
  const dip = at(10.15), back = at(10.46);
  assert(Math.abs(dip.z - (26 - 24)) < 0.01 && Math.abs(back.z - 26) < 0.01, `a far fall dips the view 24 units and brings it back (${dip.z.toFixed(1)}, ${back.z.toFixed(1)})`);
  assert(Math.abs(dip.gun.z - -6) < 0.01, `the gun drops a quarter as far (${dip.gun.z.toFixed(1)})`);
}

// the run: strafing left at 320 rolls the view, running forward pitches it
{
  const st = new FrameState();
  const strafe = firstPersonView(row({ VX: 0, VY: 320, ONGROUND: 0 }), st);
  assert(Math.abs(strafe.roll - -1.6) < 0.01, `strafing left at full speed leans the view 1.6 degrees (roll ${strafe.roll.toFixed(2)})`);
  const run = firstPersonView(row({ VX: 320, VY: 0, ONGROUND: 0 }), st);
  assert(Math.abs(run.pitch - 0.64) < 0.2, `running forward tips it forward (pitch ${run.pitch.toFixed(2)})`);
}

// the bob: up and down with the steps, rolling the other way each step; nothing standing still
{
  const st = new FrameState();
  let maxZ = 0, rolls = new Set();
  for (let i = 0; i < 40; i++) {
    const v = firstPersonView(row({ TIME_: 10 + i * 0.05, VX: 320, VY: 0 }), st, 0.05);
    maxZ = Math.max(maxZ, v.z - 26);
    if (Math.abs(v.roll) > 0.2) rolls.add(Math.sign(v.roll));
  }
  assert(maxZ > 1 && maxZ <= 6, `the eye bobs with the run (up to ${maxZ.toFixed(2)} units)`);
  assert(rolls.size === 2, 'the roll swings to both sides with the steps');
  const still = firstPersonView(row({ TIME_: 13 }), st, 0.05);
  assert(still.z === 26 && Math.abs(still.roll) < 1e-9, 'standing still: no bob');
}

// the dead and the intermission are not kicked
{
  const st = new FrameState();
  const dead = firstPersonView(row({ DEAD: 1, DMG_TIME: 10, DMG_TAKE: 50, DMG_WORLD: 1 }), st);
  assert(dead.roll === 40 && dead.pitch === 0, 'the dead lie on their side, unkicked');
  const over = firstPersonView(row({ MATCH_OVER: 1, VX: 320 }), st);
  assert(over.roll === 0 && over.pitch === 0 && over.z === 26, 'the intermission camera holds still');
}

// the zoom (CG_CalcFov): 90 → 22.5 in 150 ms while held, back as fast once released
{
  const near = (a, b) => Math.abs(a - b) < 0.01;
  assert(near(zoomedFov(90, false, 1e9), 90) && near(zoomedFov(90, true, 0), 90) && near(zoomedFov(90, true, 75), 56.25) && near(zoomedFov(90, true, 150), 22.5) && near(zoomedFov(90, true, 5000), 22.5),
    'zooming in: 90, half-way at 75 ms, 22.5 from 150 ms on');
  assert(near(zoomedFov(90, false, 0), 22.5) && near(zoomedFov(90, false, 75), 56.25) && near(zoomedFov(90, false, 150), 90), 'and out again');
  const y = fovY(22.5, 640, 480);
  assert(Math.abs(y - 16.97) < 0.05 && Math.abs(y / 75 - 0.226) < 0.002, `zoomed on 4:3, fov_y ${y.toFixed(2)}, the mouse at ${(y / 75).toFixed(3)} of its speed`);
  assert(Math.abs(fovY(90, 640, 480) - 73.74) < 0.05, 'fov_y of 90 on 4:3 is 73.74');
  {
    // CG_PlayerAngles: the body's parts turn apart
    const near = (a, b, e = 1e-6) => Math.abs(((a - b + 540) % 360) - 180) < e;
    // a swing starts only past its tolerance, goes at its speed (twice it far off), stops on arrival, and is clamped
    const s = { angle: 0, swinging: false };
    swingAngle(20, 25, 90, 0.3, s, 50);
    const still = s.angle === 0 && !s.swinging;
    swingAngle(60, 25, 90, 0.3, s, 50);      // 60 off: twice the speed, 30 degrees in 50 ms
    const moved = near(s.angle, 30) && s.swinging;
    swingAngle(60, 25, 90, 0.3, s, 50);      // 30 off: twice still (not under the tolerance), arrives
    const there = near(s.angle, 60) && !s.swinging;
    const c = { angle: 0, swinging: false };
    swingAngle(170, 25, 90, 0.3, c, 1);      // 170 behind: brought to 89 of it at once
    assert(still && moved && there && near(c.angle, 81), 'a part swings to its angle only past the tolerance, at twice the speed far off, stops there, and is never left more than 90 degrees behind');
    assert(movementDir(300, 0, 0) === 0 && movementDir(0, 300, 0) === 2 && movementDir(-300, 0, 0) === 4 && movementDir(0, -300, 0) === 6
      && movementDir(200, 200, 0) === 1 && movementDir(200, -200, 0) === 7 && movementDir(0, 300, 90) === 0 && movementDir(300, 0, 90) === 6
      && movementDir(0, 0, 0, 2) === 1 && movementDir(5, 0, 0, 6) === 7 && movementDir(0, 0, 0, 4) === 4,
      'the way a player moves by its facing, of eight, from its velocity; stopped, the last, a sideways one turned to its diagonal');
    const pe = () => ({ torsoYaw: { angle: 90, swinging: false }, legsYaw: { angle: 90, swinging: false }, torsoPitch: { angle: 0, swinging: false } });
    // standing, the head turned 20 degrees and looking 10 down: only the head shows it
    const st = playerAngles(pe(), 10, 110, 22, 11, 0, [0, 0, 0], 50);
    // running to its left (strafing), looking 40 down, for a second of frames
    const p2 = pe(); let run;
    for (let i = 0; i < 20; i++) run = playerAngles(p2, 40, 90, 15, 11, 2, [-320, 0, 0], 50);
    // dead: the legs do not turn to the movement
    const p3 = pe(); let dead;
    for (let i = 0; i < 20; i++) dead = playerAngles(p3, 0, 90, 1, 1, 2, [0, 0, 0], 50, true);
    assert(near(st.head[1], 110) && st.head[0] === 10 && near(st.legs[1], 90) && near(st.torso[1], 90) && st.torso[0] === 0
      && near(run.legs[1], 135) && near(run.torso[1], 101.25) && near(run.torso[0], 30) && near(run.head[1], 90)
      && run.legs[2] < -5 && Math.abs(run.legs[2] + run.legs[0] * 0) < 20 && near(dead.legs[1], 90) && dead.legs[2] === 0,
      `a player's parts: standing, a small turn shows in the head only; strafing left the legs turn 45 degrees to it and the torso a quarter, the torso takes three quarters of the pitch, the legs lean (${run.legs[2].toFixed(1)} of roll, ${run.legs[0].toFixed(1)} of pitch); the dead do not twitch`);
    {
      // CG_RunLerpFrame: an animation of 10 frames a second (100 ms a frame), its last 4 looping; one that does not loop
      const an = [{ first: 100, count: 6, loop: 4, fps: 10 }, { first: 200, count: 3, loop: 0, fps: 10 }];
      const lf = {};
      const at = (ms, i = 0, key = 'a') => runLerpFrame(lf, an, i, key, 0, ms);
      const f0 = at(0), f1 = at(50), f2 = at(130), f3 = at(790);
      // changed at 800, while going from frame 103 to 104 (due at 800 … the frame under way is finished first)
      const lfc = {};
      const c = (ms, i, key) => runLerpFrame(lfc, an, i, key, 0, ms);
      c(0, 0, 'a'); c(90, 0, 'a'); c(120, 0, 'a');           // going 101 to 102, due at 200
      const c1 = c(150, 1, 'b');                              // changed: still 101 to 102 until 200
      const c2 = c(250, 1, 'b');                              // then from 102 to the new one's first frame, due at 300
      const c3 = c(350, 1, 'b'); c(450, 1, 'b'); c(550, 1, 'b'); const c4 = c(1000, 1, 'b');
      // first seen 250 ms into an animation that began at 0: taken up where it is
      const seen = runLerpFrame({}, an, 0, 'a', 0, 250);
      // the haste: half as fast again
      const lh = {}; runLerpFrame(lh, an, 0, 'a', 0, 0, 1.5); runLerpFrame(lh, an, 0, 'a', 0, 100, 1.5); const h = runLerpFrame(lh, an, 0, 'a', 0, 200, 1.5);   // its third frame is the fourth
      assert(f0.a === 100 && f0.b === 101 && f1.a === 100 && f1.b === 101 && Math.abs(f1.t - 0.5) < 1e-9 && f2.a === 101 && f2.b === 102 && Math.abs(f2.t - 0.3) < 1e-9
        && f3.b >= 102 && f3.b <= 105
        && c1.a === 101 && c1.b === 102 && Math.abs(c1.t - 0.5) < 1e-9
        && c2.a === 102 && c2.b === 200 && Math.abs(c2.t - 0.5) < 1e-9
        && c3.a === 200 && c3.b === 201 && c4.a === 202 && c4.b === 202
        && seen.a === 102 && seen.b === 103 && h.b === 104,
        `a part's frames are kept from frame to frame: a change of animation lets the frame under way finish, then lerps from it (${c2.a}) to the new one's first (${c2.b}) and goes on; one that does not loop holds its last; a part first seen takes the animation up where it is; the haste runs it half as fast again`);
      // the loop goes round its last frames
      const ll = {}; let seenFrames = new Set();
      for (let ms = 0; ms <= 3000; ms += 20) { const r = runLerpFrame(ll, an, 0, 'a', 0, ms); seenFrames.add(r.a); seenFrames.add(r.b); }
      assert([100, 101, 102, 103, 104, 105].every((f) => seenFrames.has(f)) && seenFrames.size === 6, 'a looping animation plays every frame and stays within them');
    }
    {
      // the scene: a hit twitches the torso for a fifth of a second, one way then the other; the frames come with the pose
      const an = [], st2 = new FrameState();
      an[22] = { first: 10, count: 1, loop: 1, fps: 10 }; an[11] = { first: 50, count: 1, loop: 1, fps: 10 }; an[15] = { first: 20, count: 8, loop: 8, fps: 10 };
      const e = { id: 3, x: 0, y: 0, z: 0, yaw: 0, pitch: 0, effects: 0, legsTime: 0, torsoTime: 0 };
      st2.playerPose(e, 22, 11, false, 0, an, 100);
      const hit = st2.playerPose(e, 22, 11, false, 0.05, an, 80);
      const half = st2.playerPose(e, 22, 11, false, 0.15, an, 80);
      const over = st2.playerPose(e, 22, 11, false, 0.30, an, 80);
      const hit2 = st2.playerPose(e, 22, 11, false, 0.35, an, 60);
      // the legs begin to run at 0.4: lerped from the idle frame into the run's first
      st2.playerPose({ ...e, legsTime: 0.4 }, 15, 11, false, 0.4, an, 60);
      const turn = st2.playerPose({ ...e, legsTime: 0.4 }, 15, 11, false, 0.45, an, 60);
      assert(Math.abs(Math.abs(hit.torso[2]) - 20) < 1e-6 && Math.abs(Math.abs(half.torso[2]) - 10) < 1e-6 && over.torso[2] === 0
        && Math.sign(hit2.torso[2]) === -Math.sign(hit.torso[2]) && hit.lf.b === 10 && hit.tf.b === 50
        && turn.lf.a === 10 && turn.lf.b === 20 && turn.lf.t > 0 && turn.lf.t < 1,
        `a hit twitches the torso 20 degrees, gone in a fifth of a second, the next one the other way; the legs go from standing into the run between the two frames (${turn.lf.a} to ${turn.lf.b})`);
    }
    // a part on its tag keeps its own turn (CG_PositionRotatedEntityOnTag)
    const m = mulAxis(anglesAxis(0, 30, 0), yawAxis(60)), y90 = yawAxis(90);
    assert([...m].every((v, i) => Math.abs(v - y90[i]) < 1e-9), 'a part turned 30 degrees on a parent at 60 faces 90');
    // the scene keeps the swings per player, takes the velocity from the frames, and gives one answer a frame
    const fs2 = new FrameState();
    const e = { id: 7, x: 0, y: 0, z: 0, yaw: 0, pitch: 0 };
    let a;
    for (let i = 0; i <= 30; i++) a = fs2.playerPose({ ...e, y: i * 16 }, 15, 11, false, i * 0.05);   // 320 a second to its left
    const again = fs2.playerPose({ ...e, y: 9999 }, 15, 11, false, 30 * 0.05);
    assert(near(a.legs[1], 45, 0.5) && near(a.torso[1], 11.25, 0.5) && again === a, `the scene turns a strafing player's legs by what the frames show of it (${a.legs[1].toFixed(1)} degrees), once a frame`);
  }
  assert(Math.abs(screenShape(1920, 1080) - 16 / 9) < 1e-9 && screenShape(1080, 1920) === 4 / 3 && screenShape(5120, 1080) === 32 / 9 && screenShape(0, 0) === 4 / 3,
    'the full screen\'s picture has the screen\'s own shape, 4 by 3 at the least and 32 by 9 at the most');
  {
    // a demo's free camera: flown along the view, to its right, straight up; stopped 8 units short of a wall
    const c = flyCamera({ x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }, { fwd: 1 }, 0.5);
    const r = flyCamera({ x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }, { side: 1, up: 1 }, 1);
    const turned = flyCamera({ x: 0, y: 0, z: 0, yaw: 350, pitch: 80 }, { yaw: 20, pitch: 30, fwd: 1 }, 0.25, null, 400);
    const wall = flyCamera({ x: 0, y: 0, z: 0, yaw: 90, pitch: 0 }, { fwd: 1 }, 1, { traceLine: () => 0.25 });       // a wall 102 units ahead
    const close = flyCamera({ x: 0, y: 0, z: 0, yaw: 90, pitch: 0 }, { fwd: 1 }, 0.01, { traceLine: () => 0.25 });   // one 3 units ahead
    const still = flyCamera({ x: 5, y: 6, z: 7, yaw: 10, pitch: 5 }, {}, 1);
    assert(Math.abs(c.x - 200) < 1e-9 && c.y === 0 && Math.abs(r.y + 400 / Math.SQRT2) < 1e-6 && Math.abs(r.z - 400 / Math.SQRT2) < 1e-6
      && turned.yaw === 10 && turned.pitch === 89 && turned.z < -99 && Math.abs(wall.y - 94) < 1e-6 && close.y === 0 && still.x === 5 && still.z === 7,
      `a free camera flies 400 units a second along its view, to its right and up (a diagonal no faster), turns with the mouse (the pitch kept under 90), and stops 8 units short of a wall (${wall.y.toFixed(0)} of 102)`);
  }
  const wide = wideFov(90, 640, 360);
  assert(Math.abs(wideFov(90, 640, 480) - 90) < 1e-9 && Math.abs(wide - 106.26) < 0.01 && Math.abs(fovY(wide, 640, 360) - fovY(90, 640, 480)) < 1e-9
    && Math.abs(fovY(wideFov(22.5, 640, 360), 640, 360) - fovY(22.5, 640, 480)) < 1e-9,
    `a wide screen keeps the view up and down of 4 by 3 and sees more to the sides (90 becomes ${wide.toFixed(2)} at 16 by 9), zoomed too`);
}

// under water (CG_CalcFov): the view waves a degree either way at 0.4 Hz, only with the head under
{
  const near = (a, b) => Math.abs(a - b) < 1e-9;
  assert(near(underwaterFov(90, 2, 0.625), 90) && near(underwaterFov(90, 3, 0.625), 91) && near(underwaterFov(90, 3, 1.875), 89) && near(underwaterFov(90, 3, 2.5), 90),
    'the head under a liquid: the field of view waves ±1 degree, 2.5 s a wave; waist-deep, nothing');
}
// the bubbles (CG_BubbleTrail): every 32 units, rising, gone after their second
{
  const st = new FrameState();
  st.bubbleTrail([0, 0, 0], [0, 0, -320], 32, 10);
  const up = st.bubbles.every((b) => b.v[2] >= 1 && b.v[2] <= 11 && Math.abs(b.v[0]) <= 5 && b.dur >= 1 && b.dur <= 1.25);
  assert(st.bubbles.length === 11 && up, `a 320-unit shot under water leaves 11 bubbles drifting up (${st.bubbles.length})`);
}

// the switch (CG_MapTorsoToWeaponFrame): sarge's torso frames onto the hand's
{
  const anims = []; anims[7] = { first: 130, count: 6, loop: 0, fps: 15 }; anims[8] = { first: 136, count: 6, loop: 0, fps: 15 };
  anims[9] = { first: 142, count: 5, loop: 0, fps: 20 }; anims[10] = { first: 147, count: 4, loop: 0, fps: 20 }; anims[11] = { first: 151, count: 1, loop: 0, fps: 15 };
  const m = (f) => mapTorsoToWeaponFrame(anims, f);
  assert(m(151) === 0 && m(130) === 1 && m(135) === 6 && m(136) === 1 && m(142) === 6 && m(146) === 10 && m(147) === 11 && m(150) === 14,
    'the torso maps onto the hand: stand 0, attack 1–6, drop 6–10, raise 11–14');
  const at = (state, wt, t, extra = {}) => viewTorsoFrame(anims, { WEAPONSTATE: state, WEAPON_TIME: wt, WEAPON: 2, ATTACK_START: 0, ...extra }, t);
  assert(at(2, 10.2, 10.01) === 142 && at(2, 10.2, 10.12) === 144 && at(2, 10.2, 10.17) === 145, 'dropping: the drop from its start, 20 frames a second');
  assert(at(3, 10.25, 10.01) === 147 && at(3, 10.25, 10.17) === 150 && at(3, 10.25, 10.24) === 150, 'raising: the raise, held on its last frame');
  assert(at(0, 0, 10) === 151 && at(0, 0, 10.05, { ATTACK_START: 10 }) === 130 && at(0, 0, 10.05, { ATTACK_START: 10, WEAPON: 1 }) === 136, 'at rest standing; firing the attack, the gauntlet its own');
  const hf = (state, wt, t, extra = {}) => viewHandFrames(anims, { WEAPONSTATE: state, WEAPON_TIME: wt, WEAPON: 2, ATTACK_START: 0, ...extra }, t);
  const d = hf(2, 10.2, 10.125), r = hf(3, 10.25, 10.24), rest = hf(0, 0, 10), fire = hf(0, 0, 10.1, { ATTACK_START: 10 });
  assert(d.a === 8 && d.b === 9 && Math.abs(d.t - 0.5) < 1e-6 && r.a === 14 && r.b === 14 && rest.a === 0 && rest.b === 0 && fire.a === 2 && fire.b === 3 && Math.abs(fire.t - 0.5) < 1e-6
    && hf(2, 10.2, 10.125).a <= 15,
    'the hand between two of its frames: halfway from 8 to 9 an eighth of a second into the drop, held on 14 at the raise\'s end, 0 at rest, between 2 and 3 a tenth of a second into a shot');
}

// the marks (CG_ImpactMark): a wall at x = 0 facing +x, 256 square, of two faces split at y = 0; a floor
// facing up; a ceiling facing down. Faces as bsp.js builds them: a convex outline, its normal, a sphere
const face = (pts, normal) => {
  const verts = new Float32Array(pts.length * 10);
  pts.forEach((q, k) => verts.set(q, k * 10));
  const c = [0, 1, 2].map((i) => pts.reduce((a, q) => a + q[i], 0) / pts.length);
  return { type: 1, texture: 0, nverts: pts.length, verts, normal, center: c, radius: Math.max(...pts.map((q) => Math.hypot(q[0] - c[0], q[1] - c[1], q[2] - c[2]))) };
};
const markBsp = {
  textures: [{ flags: 0 }],
  faces: [
    face([[0, -128, 0], [0, 0, 0], [0, 0, 256], [0, -128, 256]], [1, 0, 0]),
    face([[0, 0, 0], [0, 128, 0], [0, 128, 256], [0, 0, 256]], [1, 0, 0]),
    face([[0, -128, 0], [256, -128, 0], [256, 128, 0], [0, 128, 0]], [0, 0, 1]),
    face([[0, -128, 256], [0, 128, 256], [256, 128, 256], [256, -128, 256]], [0, 0, -1]),
  ],
  models: [{ firstFace: 0, numFaces: 4 }],
};
{
  const st = new FrameState();
  st.impactMark(markBsp, 'gfx/damage/bullet_mrk', [0, 50, 128], [1, 0, 0], 8, 10);
  assert(st.marks.length === 1 && st.marks[0].pts.every((v, i) => i % 3 !== 0 || Math.abs(v - 0.5) < 1e-6), 'a bullet in the middle of the wall: one mark, lifted half a unit off it');
  const m = st.marks[0];
  const span = Math.max(...Array.from(m.pts).filter((_, i) => i % 3 === 1)) - Math.min(...Array.from(m.pts).filter((_, i) => i % 3 === 1));
  assert(span > 15.9 && span <= 8 * 2 * Math.SQRT2 + 1e-6 && m.st.every((v) => v > -1e-6 && v < 1 + 1e-6), `its square is 16 across, turned, and its texture coordinates span 0 to 1 (${span.toFixed(1)} wide)`);
  st.marks = [];
  st.impactMark(markBsp, 'gfx/damage/burn_med_mrk', [0, 10, 20], [1, 0, 0], 64, 10);
  assert(st.marks.length === 2, `a rocket low on the wall, by the seam: a piece on each face, none on the floor at right angles to it (${st.marks.length})`);
  st.marks = [];
  st.impactMark(markBsp, 'gfx/damage/burn_med_mrk', [0, 10, 128], [1, 0, 0], 64, 10);
  assert(st.marks.length === 2, `a rocket in the middle of the wall: the floor and ceiling are out of reach (${st.marks.length})`);
  st.marks = [];
  st.impactMark(markBsp, 'gfx/damage/burn_med_mrk', [100, 0, 0], [0, 0, 1], 64, 10);
  assert(st.marks.length === 1, `a grenade on the floor: the floor only; the wall does not face it (${st.marks.length})`);
  st.marks = [];
  for (let i = 0; i < 300; i++) st.impactMark(markBsp, 'gfx/damage/bullet_mrk', [0, 50, 128], [1, 0, 0], 8, 10 + i * 0.01);
  assert(st.marks.length === 256 && st.marks[0].t0 > 10.4, `at most 256 pieces, the oldest go first (${st.marks.length})`);
}

// the rocket's trail: a puff every 50 ms of flight wherever the frames fall, none twice or skipped
{
  const st = new FrameState();
  let t = 0;
  for (const dt of [0.016, 0.017, 0.033, 0.05, 0.004, 0.08, 0.016, 0.034, 0.1]) { t += dt; st.missileTrail(7, [t * 900, 0, 0], t, 2, 64); }
  const times = st.puffs.map((p) => Math.round(p.t0 * 1000));
  assert(times.join(',') === '50,100,150,200,250,300,350', `a rocket's puffs fall every 50 ms (${times.join(',')})`);
  assert(st.puffs.every((p) => Math.abs(p.p[0] - p.t0 * 900) < 1e-6), 'each puff is where the rocket was at its time');
}
// the shells fall on a floor at z = 0 and lie there, never through it
{
  const st = new FrameState();
  const floor = { pointContents: (x, y, z) => (z < 0 ? 1 : 0) };
  for (let i = 0; i < 20; i++) st.ejectBrass(0, 0, 0, i * 18, i % 2 ? 2 : 4, 10);
  for (let i = 0; i < 120; i++) st.moveBrass(floor, 0.016);
  assert(st.brass.length === 30 && st.brass.every((b) => b.rest && b.p[2] >= 0 && b.p[2] < 4), `30 shells from 10 bullets and 10 shotgun blasts all lie on the floor (${st.brass.filter((b) => b.rest).length} at rest)`);
}

// the missiles' flight sounds (trap_S_AddLoopingSound every frame): a loop starts with the missile, goes where it
// goes, and stops the frame it is gone; loud near the listener, quiet far off
{
  const a = Object.create(Q3Audio.prototype);
  let started = 0, stopped = 0;
  a.ctx = {}; a.entLoops = new Map(); a.speakers = []; a.listener = { x: 0, y: 0, z: 0, yaw: 0 };
  a.buffer = async () => 'buf';
  a.loop = () => { started++; return { src: { stop: () => { stopped++; }, playbackRate: { value: 1 } }, gain: { gain: { value: 0 } }, pan: null }; };
  a.setEntityLoops([[7, 100, 0, 0, 'sound/weapons/rocket/rockfly.wav']]);
  await new Promise((r) => setTimeout(r, 0));
  a.update(a.listener);
  const near = a.entLoops.get(7)?.gain.gain.value;
  a.setEntityLoops([[7, 1500, 0, 0, 'sound/weapons/rocket/rockfly.wav']]);
  a.update(a.listener);
  const far = a.entLoops.get(7)?.gain.gain.value;
  // the doppler: coming at us at 900, then going away, then across
  const rate = (vx, vy) => { a.setEntityLoops([[7, 400, 0, 0, 'sound/weapons/rocket/rockfly.wav', vx, vy, 0]]); a.update(a.listener); return a.entLoops.get(7).src.playbackRate.value; };
  const coming = rate(-900, 0), going = rate(900, 0), across = rate(0, 900);
  a.setEntityLoops([]);
  assert(started === 1 && near > far && far >= 0 && stopped === 1 && a.entLoops.size === 0,
    `a rocket's flight sound: started once (${started}), ${near?.toFixed(2)} near and ${far?.toFixed(2)} far off, stopped when it is gone (${stopped})`);
  assert(Math.abs(coming - 9000 / 8100) < 1e-9 && Math.abs(going - 9000 / 9900) < 1e-9 && Math.abs(across - 1) < 1e-9,
    `its doppler (OpenAL's, speed of sound 9000): ×${coming.toFixed(3)} coming at 900, ×${going.toFixed(3)} going, ×${across.toFixed(3)} across`);
  const plasma = dopplerRate([100, 0, 0], [-2000, 0, 0], [0, 0, 0]), still = dopplerRate([100, 0, 0], [0, 0, 0], [0, 0, 0]);
  assert(Math.abs(plasma - 9000 / 7000) < 1e-9 && still === 1, `a plasma bolt coming at 2000: ×${plasma.toFixed(3)}; a still source ×${still}`);
}

// the guns' loops (CG_RegisterWeapon): the lightning gun hums fsthum up and lg_hum firing, the gauntlet runs fstrun
// firing only, the railgun and the BFG hum, the rest are silent
assert(weaponLoop(32, false) === 'sound/weapons/melee/fsthum.wav' && weaponLoop(32, true) === 'sound/weapons/lightning/lg_hum.wav'
  && weaponLoop(1, true) === 'sound/weapons/melee/fstrun.wav' && weaponLoop(1, false) === null && weaponLoop(64, true) === 'sound/weapons/railgun/rg_hum.wav'
  && weaponLoop(256, false) === 'sound/weapons/bfg/bfg_hum.wav' && weaponLoop(2, true) === null && weaponLoop(16, false) === null,
  'the guns\' loops: the lightning gun\'s hum and its firing, the gauntlet\'s run, the railgun\'s and the BFG\'s hum');

// the software painter's dynamic lights on a patch's or a mesh's triangle (ProjectDlightTexture lights every
// surface): one pass over the triangle by its own vertices for a light within reach of its plane, none for one
// out of reach, and the lightmap's coordinates the pass borrowed given back to the triangles sharing them
{
  const r = Object.create(Renderer.prototype), out = [];
  r.view = { x: 0, y: 0, z: 0, fwd: [1, 0, 0], right: [0, 1, 0], up: [0, 0, 1] };
  r.vv = new Float64Array(9 * 6);
  [[100, 0, 0], [100, 10, 0], [100, 0, 10]].forEach(([f, rt, u], i) => { const o = (3 + i) * 9; r.vv[o] = f; r.vv[o + 1] = rt; r.vv[o + 2] = u; r.vv[o + 7] = 0.25 + i; r.vv[o + 8] = 0.5 + i; });
  r.emitPoly = (a, b, c, m, behind, pass, fan) => out.push({ ids: [a, b, c], m, fan, mod: pass.dlight?.mod, u: r.vv[a * 9 + 7] });
  r.dlights = [{ x: 90, y: 3, z: 3, radius: 100, color: [1, 1, 1] }];
  r.dlightPoly([3, 4, 5], false, false);
  const kept = [3, 4, 5].every((id, i) => r.vv[id * 9 + 7] === 0.25 + i && r.vv[id * 9 + 8] === 0.5 + i);
  const one = out.splice(0);
  r.dlights = [{ x: -100, y: 3, z: 3, radius: 100, color: [1, 1, 1] }];
  r.dlightPoly([3, 4, 5], false, false);
  assert(one.length === 1 && one[0].ids.join() === '3,4,5' && one[0].m === 3 && one[0].fan === false && one[0].mod === 1 && Math.abs(one[0].u) < 1 && kept && out.length === 0,
    `a light 10 units off a triangle lights it once (${one.length}, at full strength ${one[0]?.mod}), one 200 off not (${out.length}); the lightmap's coordinates given back (${kept})`);
}

// the dynamic lights: a rocket's explosion at 300 for the first half of the explosion, fading to nothing by its
// end; a rocket in flight at 200; the muzzle flash while firing; the nearest 8 when there are more
{
  const st = new FrameState();
  st.handleFx({ spawnParticles() {} }, [[0, 2, 100, 0, 0, -1, 0, 0, 0]], 10);
  const quiet = row({ WEAPON: 2, ATTACK_START: 0, QUAD: 0, SPECTATOR: 0 });
  const view = { x: 0, y: 0, z: 26, yaw: 0, pitch: 0 };
  const at = (t, ents = []) => sceneLights(st, { ents }, quiet, view, t);
  assert(at(10.1).length === 1 && at(10.1)[0].radius === 300 && at(10.1)[0].color.join() === '1,0.75,0', 'an explosion lights at 300, orange');
  // (a rocket's explosion lasts its 1000 ms: CG_MissileHitWall's duration for WP_ROCKET_LAUNCHER)
  assert(Math.abs(at(10.75)[0].radius - 150) < 1e-6 && at(10.99)[0].radius < 12, `it fades in the second half (${at(10.75)[0].radius.toFixed(0)} at three quarters)`);
  const rockets = Array.from({ length: 40 }, (_, i) => ({ x: 2000 - i * 50, y: 0, z: 0, effects: 16 }));
  const many = at(20, rockets);
  assert(MAX_DLIGHTS === 32 && many.length === MAX_DLIGHTS && many[0].x === 50 && many.every((l) => l.radius === 200), `forty rockets: the ${MAX_DLIGHTS} nearest (MAX_DLIGHTS), at 200`);
  const firing = sceneLights(st, { ents: [] }, row({ WEAPON: 64, ATTACK_START: 19.95, TIME_: 20 }), view, 20);
  assert(firing.length === 1 && firing[0].radius >= 300 && firing[0].color.join() === '1,0.5,0', 'the railgun\'s muzzle flash lights orange at 300 and more');
  // a bot firing (its torso's attack animation restarted under a tenth of a second ago): its gun's light ahead
  // of it; not later, not a corpse
  const bot = (torso, tt, cls = 'bot') => ({ pmodel: 'sarge/default', anims: `15,${torso},100,${cls}`, torsoTime: tt, weapon: 16, effects: 0, x: 500, y: 0, z: 0, yaw: 90 });
  // with the models: at the gun's tag_flash, through tag_torso and tag_weapon (CG_AddPlayerWeapon's flash.origin)
  const I = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const md = (tags) => ({ numFrames: 1, tagIndex: (n) => Object.keys(tags).indexOf(n), tags: [Object.values(tags).map((o) => ({ origin: o, axis: I }))] });
  const anims = []; anims[15] = anims[7] = { first: 0, count: 1, fps: 10, loop: 0 };
  const fakeRes = {
    players: new Map([['sarge', { anims, lower: md({ tag_torso: [0, 0, 24] }), upper: md({ tag_weapon: [10, 0, 0] }) }]]),
    byName: new Map([['models/weapons2/rocketl/rocketl.md3', 7]]), models: new Map([[7, { mdl: md({ tag_flash: [20, 0, 0] }) }]]),
  };
  const fo = gunFlashOrigin(fakeRes, bot(7, 19.95), 20);
  const tagged = sceneLights(st, { ents: [bot(7, 19.95)] }, quiet, view, 20, fakeRes);
  assert(fo && Math.abs(fo[0] - 500) < 1e-6 && Math.abs(fo[1] - 30) < 1e-6 && Math.abs(fo[2] - 24) < 1e-6 && tagged.length === 1 && Math.abs(tagged[0].y - 30) < 1e-6,
    `a bot's flash lights from its gun's tag_flash, through tag_torso and tag_weapon (${fo?.map((v) => v.toFixed(0)).join(' ')})`);
  const shot = at(20, [bot(7, 19.95)]);
  assert(shot.length === 1 && shot[0].color.join() === '1,0.75,0' && Math.abs(shot[0].y - 24) < 1e-6 && shot[0].radius >= 300
    && at(20, [bot(7, 19.85)]).length === 0 && at(20, [bot(11, 19.95)]).length === 0 && at(20, [bot(7, 19.95, 'corpse')]).length === 0,
    `a bot's rocket launcher flashes orange at 300 ahead of it, for a tenth of a second (${shot.map((l) => l.radius.toFixed(0)).join()})`);
  const grid = { ambient: [20, 20, 20], directed: [10, 10, 10], dir: [0, 0, 1] };
  const lit = litByDlights(grid, 0, 0, 0, [{ x: 100, y: 0, z: 0, radius: 200, color: [1, 0.75, 0] }]);
  assert(Math.abs(lit.directed[0] - 10 - 64) < 1e-6 && Math.abs(lit.directed[1] - 10 - 48) < 1e-6 && lit.dir[0] > 0.9, `a model 100 units from a 200 light: 16 r² / d² = 64 more directed light, from its side (${lit.directed.map((v) => v.toFixed(0)).join(' ')})`);
}

// the shader features: deformVertexes wave and move, tcGen environment, autosprite, chrome under a picture
{
  const near = (a, b) => Math.abs(a - b) < 1e-6;
  assert(near(waveValue(0, 0, 3, 0, 0.5, 1), 0) && near(waveValue(0, 0, 3, 0.25, 0, 0), 3) && near(waveValue(1, 1, 2, 0.5, 0, 0), 1) && near(waveValue(3, 0, 1, 0.75, 0, 0), 0.75),
    'the wave forms: sin, triangle and sawtooth over a period');
  const wave = parseDeform(['wave', '100', 'sin', '0', '3', '0', '.7']);
  assert(wave.kind === 1 && near(wave.spread, 0.01) && wave.amp === 3 && wave.freq === 0.7, 'deformVertexes wave 100 sin 0 3 0 .7: spread 1/100');
  const p = deformVertex([wave], 25, 0, 0, 0, 1, 0, 0);   // phase 0.25 from x + y + z = 25: the sine's top
  assert(near(p[0], 25) && near(p[1], 3) && near(p[2], 0), `a vertex waves along its normal by the amplitude (${p.map((v) => v.toFixed(2)).join(' ')})`);
  const move = parseDeform(['move', '0', '0', '3', 'sin', '0', '5', '0', '0.1']);
  const q = deformVertex([move], 0, 0, 0, 1, 0, 0, 2.5);   // a quarter period in: 5 × 3 up
  assert(move.kind === 2 && near(q[2], 15) && near(q[0], 0), `deformVertexes move 0 0 3 sin 0 5 0 0.1 lifts by 15 at its top (${q[2].toFixed(2)})`);
  const head = envTexCoords(0, 0, 0, 0, -1, 0, 0, -100, 0);
  const side = envTexCoords(0, 0, 0, 0, -1, 0, 0, -100, 100);
  assert(near(head[0], 0) && near(head[1], 0.5) && side[1] > head[1], `tcGen environment: head-on the reflection is the picture's edge, from above it moves (${side.map((v) => v.toFixed(2)).join(' ')})`);
  const quad = { nverts: 4, verts: new Float32Array(40) };
  [[0, -8, -8], [0, 8, -8], [0, 8, 8], [0, -8, 8]].forEach((v, i) => quad.verts.set(v, i * 10));
  const spr = autospriteQuads(quad, { image: 'flare', blend: 'add' }, 100, 0, 0);
  assert(spr.length === 1 && near(spr[0].center[0], 100) && Math.abs(spr[0].size - 16) < 0.01, `an autosprite quad 16 across becomes a sprite 16 across at its middle (${spr[0].size.toFixed(2)})`);
  const shaders = parseShaderScript(`textures/x/shiny { { map textures/fx/tin.tga tcGen environment } { map textures/x/shiny.tga blendFunc GL_SRC_ALPHA GL_ONE_MINUS_SRC_ALPHA } { map $lightmap blendFunc GL_DST_COLOR GL_ONE_MINUS_DST_ALPHA } }
    textures/x/flag { cull disable deformVertexes wave 30 sin 0 3 0 .2 deformVertexes wave 100 sin 0 3 0 .7 { map textures/x/flag.tga } }`);
  const shiny = surfaceLook(shaders, 'textures/x/shiny'), flag = surfaceLook(shaders, 'textures/x/flag');
  assert(shiny.image === 'textures/x/shiny.tga' && shiny.env?.image === 'textures/fx/tin.tga' && shiny.env.mode === 'under' && shiny.blend === 'opaque' && shiny.lightmapped,
    'a picture over a chrome: the picture on top, the chrome under it, opaque and lightmapped');
  assert(flag.deforms?.length === 2 && near(flag.deforms[0].spread, 1 / 30), 'both of a banner\'s waves are kept');
  // the stages drawn one by one when a look loses some (skullarch_b: a picture with holes over scrolling fire, then
  // the lightmap; a jump pad's glows pulsing on their own waves); a chrome stays a look
  const staged = parseShaderScript(`textures/x/arch { { map textures/sfx/fire.tga tcMod scroll 0 1 } { map textures/x/arch.tga blendFunc blend } { map $lightmap blendFunc filter } }
    textures/x/pad { { map textures/x/pad.tga } { map $lightmap blendfunc gl_dst_color gl_zero } { map textures/x/glow.tga blendfunc add rgbGen wave sin .5 .5 0 1.5 } { map textures/x/arrow.tga blendfunc add rgbGen wave square .5 .5 .25 1.5 } }`);
  const arch = surfaceLook(staged, 'textures/x/arch'), pad = surfaceLook(staged, 'textures/x/pad');
  assert(arch.image === 'textures/x/arch.tga' && arch.blend === 'opaque' && arch.stages?.length === 3 && arch.stagesOpaque
    && arch.stages[1].src === 'GL_SRC_ALPHA' && arch.stages[1].dst === 'GL_ONE_MINUS_SRC_ALPHA' && arch.stages[2].lightmap && arch.stages[2].src === 'GL_DST_COLOR',
    `a picture over scrolling fire: the picture is the look, and all ${arch.stages?.length} stages are drawn (fire, picture blended, lightmap filtered)`);
  const glow = pad.stages?.[2];
  assert(pad.stages?.length === 4 && glow.rgb.kind === 'wave' && near(stageBrightness(glow.rgb, 0), 0.5) && near(stageBrightness(glow.rgb, 1 / 6), 1)
    && near(stageBrightness(pad.stages[3].rgb, 0), 1) && stageBrightness(pad.stages[0].rgb, 3) === 1,
    `a jump pad's glows pulse on their own waves (sin at a sixth of a second: ${stageBrightness(glow.rgb, 1 / 6).toFixed(2)}; the square's phase starts it bright)`);
  assert(!shiny.stages && !flag.stages, 'a chrome under a picture and a plain banner keep their single look');
}

// fog volumes (RB_CalcFogTexCoords, R_FogFactor): a fog with its surface at z = 0, opaque at 400
{
  const fogShaders = parseShaderScript(`textures/x/fog { surfaceparm fog fogparms ( .75 .38 0 ) 400 }
    textures/x/hellfog { surfaceparm fog fogparms ( .5 .1 .1 ) 128 { map textures/x/cloud.tga blendfunc gl_dst_color gl_zero } }`);
  const fogSh = fogShaders.get('textures/x/fog');
  assert(fogSh.fog && fogSh.fog.opaque === 400 && fogSh.fog.color.join() === '0.75,0.38,0', 'fogparms ( .75 .38 0 ) 400 parsed');
  assert(surfaceLook(fogShaders, 'textures/x/fog').nodraw && !surfaceLook(fogShaders, 'textures/x/hellfog').nodraw, 'a fog surface with no stages draws nothing; one with clouds draws them');
  const fog = { color: [0.75, 0.38, 0], opaque: 400, plane: { nx: 0, ny: 0, nz: 1, dist: 0 } };
  const at = (eye, p) => { const [s, t] = fogST(fog, p[0], p[1], p[2], { x: eye[0], y: eye[1], z: eye[2], fwd: [1, 0, 0] }); return fogFactor(s, t); };
  assert(at([0, 0, -10], [100, 0, -10]) > 0.49 && at([0, 0, -10], [100, 0, -10]) < 0.51, 'inside the fog, a point a quarter of the way to opaque is half fogged (the square root)');
  assert(at([0, 0, -10], [800, 0, -10]) === 1 && at([0, 0, -10], [100, 0, 50]) === 0, 'past opaque it is all fog; above the surface none');
  // R_ComputeFogNum: a model is in a fog when its sphere's box reaches into the fog's bounds
  const box = { ...fog, mins: [0, 0, -200], maxs: [500, 500, 0] };
  assert(entityFog([null, box], [100, 100, -50], 30) === box && entityFog([box], [100, 100, 40], 30) === null && entityFog([box], [100, 100, 20], 30) === box && entityFog([fog], [100, 100, -50], 30) === null,
    'a model in a fog\'s bounds is fogged, one 40 above it is not, one whose sphere dips in is; a fog without bounds fogs no model');
  const half = at([0, 0, 100], [400, 0, -100]);
  assert(Math.abs(half - Math.sqrt(0.5)) < 1e-6, `from above, a point as deep under the surface as the eye is over it gets half the depth's fog (${half.toFixed(3)})`);
}

// a portal (R_GetPortalOrientations, R_MirrorViewBySurface): a surface in the plane y = 0 seen from y > 0, a camera
// at (1000, 0, 0) looking at (1000, -100, 0); looking into the surface is looking where the camera looks
{
  const v = (k) => Array.from(perpendicular(k)).map((x) => Math.round(x * 1000) / 1000).join();
  assert(v([0, 1, 0]) === '1,0,0' && v([0, 0, 1]) === '1,0,0' && v([1, 0, 0]) === '0,1,0', 'PerpendicularVector: the axis the vector leans on least');
  const face = { type: 1, texture: 0, nverts: 4, verts: new Float32Array(40), tris: new Uint16Array([0, 1, 2, 0, 2, 3]), center: [0, 0, 0], radius: 40 };
  [[-32, 0, -32], [32, 0, -32], [32, 0, 32], [-32, 0, 32]].forEach((p, i) => face.verts.set(p, i * 10));
  const bsp = {
    faces: [face], textures: [{ name: 'portal' }],
    entities: [
      { classname: 'misc_portal_surface', origin: '0 0 0', target: 'cam' },
      { classname: 'misc_portal_camera', targetname: 'cam', target: 'aim', origin: '1000 0 0' },
      { classname: 'target_position', targetname: 'aim', origin: '1000 -100 0' },
    ],
  };
  const portals = findPortals(bsp, (n) => ({ portal: n === 'portal' }));
  assert(portals.length === 1 && portals[0].faces.has(0), 'the portal surface finds its camera and its face');
  const pv = portalView(portals[0], { x: 0, y: 100, z: 0, yaw: 270, pitch: 0, fov: 90 });
  assert(pv.x === 1000 && Math.abs(pv.fwd[1] + 1) < 1e-6 && Math.abs(pv.up[2] - 1) < 1e-6, `looking into the portal looks where the camera does, upright (forward ${pv.fwd.map((x) => x.toFixed(2)).join(' ')})`);
  const off = portalView(portals[0], { x: 20, y: 100, z: 8, yaw: 270, pitch: 0, fov: 90 });
  assert(Math.abs(pv.y - 100) < 1e-9 && Math.abs(off.x - 1020) < 1e-9 && Math.abs(off.y - 100) < 1e-9 && Math.abs(off.z - 8) < 1e-9 && off.clip.join() === '0,-1,0,0' && off.pvs.join() === '1000,0,0',
    `the eye stands behind the camera as the viewer stands before the portal (R_MirrorPoint: ${[off.x, off.y, off.z].join()}), what is behind the camera cut off, the PVS the camera's`);
  const turned = portalView(portals[0], { x: 0, y: 100, z: 0, yaw: 300, pitch: 0, fov: 90 });
  assert(turned.yaw > pv.yaw + 25 && turned.yaw < pv.yaw + 35, `turning 30 degrees turns the view through the portal 30 (${(turned.yaw - pv.yaw).toFixed(1)})`);
  assert(Math.abs(portalFade(portals[0], { x: 0, y: 128, z: 0 }) - 0.5) < 1e-6 && portalFade(portals[0], { x: 0, y: 300, z: 0 }) === 0, 'alphaGen portal 256: half the view at 128 units, none past 256');
  const rolled = findPortals({ ...bsp, entities: bsp.entities.map((e) => (e.classname === 'misc_portal_camera' ? { ...e, roll: '180' } : e)) }, (n) => ({ portal: n === 'portal' }));
  const upside = portalView(rolled[0], { x: 0, y: 100, z: 0, yaw: 270, pitch: 0, fov: 90 });
  assert(Math.abs(upside.up[2] + 1) < 1e-6 && Math.abs(Math.abs(upside.roll) - 180) < 1e-6, 'a camera rolled 180 turns the view over');
  // R_GetPortalOrientations: a camera sways 4 degrees about its roll (sin(ms × 0.003)), turns at 25 or 75 a second
  // with spawnflags 1 or 2, and holds still with 4
  const cam = (sf) => findPortals({ ...bsp, entities: bsp.entities.map((e) => (e.classname === 'misc_portal_camera' ? { ...e, roll: '90', spawnflags: String(sf) } : e)) }, (n) => ({ portal: n === 'portal' }))[0];
  const peak = Math.PI / 2 / 3;   // seconds to sin's top
  assert(Math.abs(cameraRoll(cam(0).camera, peak) - 94) < 1e-9 && Math.abs(cameraRoll(cam(0).camera, 3 * peak) - 86) < 1e-9 && cameraRoll(cam(1).camera, 2) === 50
    && cameraRoll(cam(2).camera, 2) === 150 && cameraRoll(cam(4).camera, peak) === 90,
    'a portal camera swings 4 degrees about its roll, turns at 25 or 75 degrees a second, or holds its roll ("noswing")');
  const swung = portalView(cam(0), { x: 0, y: 100, z: 0, yaw: 270, pitch: 0, fov: 90 }, peak);
  assert(Math.abs(Math.abs(swung.roll) - 94) < 1e-6, `the swing turns the view through the portal (${swung.roll.toFixed(1)})`);

  // a mirror: the same surface with no target (SP_misc_portal_surface); the eye and its axes reflected in its
  // plane, the picture read right to left, what lies behind the plane cut off, the PVS at the surface entity
  const mirrors = findPortals({ ...bsp, entities: [{ classname: 'misc_portal_surface', origin: '0 4 0' }] }, (n) => ({ portal: n === 'portal', portalRange: 0 }));
  assert(mirrors.length === 1 && mirrors[0].mirror && mirrors[0].faces.has(0), 'a portal surface without a target is a mirror');
  const mv = mirrorView(mirrors[0], { x: 30, y: 100, z: 10, yaw: 240, pitch: 20, fov: 90 });
  const yaw = (240 * Math.PI) / 180, pit = (20 * Math.PI) / 180;
  const f = [Math.cos(pit) * Math.cos(yaw), Math.cos(pit) * Math.sin(yaw), -Math.sin(pit)];
  assert(Math.abs(mv.x - 30) < 1e-9 && Math.abs(mv.y + 100) < 1e-9 && Math.abs(mv.z - 10) < 1e-9
    && Math.abs(mv.fwd[0] - f[0]) < 1e-6 && Math.abs(mv.fwd[1] + f[1]) < 1e-6 && Math.abs(mv.fwd[2] - f[2]) < 1e-6 && Math.abs(mv.up[2] - Math.cos(pit)) < 1e-6,
    `the mirror's eye is the eye reflected in its plane, looking along the reflected sight line, upright (${[mv.x, mv.y, mv.z].join()}, forward ${mv.fwd.map((x) => x.toFixed(2)).join(' ')})`);
  const c = [mv.fwd[1] * mv.right[2] - mv.fwd[2] * mv.right[1], mv.fwd[2] * mv.right[0] - mv.fwd[0] * mv.right[2], mv.fwd[0] * mv.right[1] - mv.fwd[1] * mv.right[0]];
  assert(mv.flip && Math.hypot(c[0] + mv.up[0], c[1] + mv.up[1], c[2] + mv.up[2]) < 1e-6 && mv.clip.join() === '0,1,0,0' && mv.pvs.join() === '0,4,0',
    'the mirror\'s view is an upright frame read right to left, clipped at the mirror\'s plane on the viewer\'s side, its PVS the surface entity\'s');
  const back = mirrorView(mirrors[0], { x: 0, y: -50, z: 0, yaw: 90, pitch: 0, fov: 90 });
  assert(Math.abs(back.y - 50) < 1e-9 && back.clip.join() === '0,-1,0,0', 'from the other side the mirror reflects the other way');
  assert(portalFade(mirrors[0], { x: 0, y: 5000, z: 0 }) === 1 && portalFade({ ...portals[0], range: 128 }, { x: 0, y: 64, z: 0 }) === 0.5,
    'a portal shader without alphaGen portal shows the view at any distance; alphaGen portal 128 halves it at 64');
  const shaders = parseShaderScript('textures/a/mirror\n{\n portal\n {\n  map textures/common/invisible.tga\n  blendfunc gl_one gl_one_minus_src_alpha\n }\n}\ntextures/a/gate\n{\n portal\n {\n  map textures/sfx/portalfog.tga\n  alphagen portal 128\n }\n}\n');
  assert(surfaceLook(shaders, 'textures/a/mirror').portalRange === 0 && surfaceLook(shaders, 'textures/a/gate').portalRange === 128, 'the shader\'s alphaGen portal range is read (none: 0)');

  // the software painter cuts a mirror's view at its plane itself: a face wholly in front kept, wholly behind
  // dropped, straddling cut with its attributes carried
  const quad = { ...face, fan: true };
  assert(clipFace(quad, [0, 1, 0, -1]) === quad && clipFace(quad, [0, 1, 0, 1]) === null, 'a face wholly in front of the plane is kept, one wholly behind is dropped');
  const half = clipFace({ ...quad, verts: Float32Array.from(quad.verts, (x, i) => (i % 10 === 3 ? quad.verts[i - 3] : x)) }, [1, 0, 0, 0]);
  const xs = [], ss = [];
  for (let k = 0; k < half.nverts; k++) { xs.push(half.verts[k * 10]); ss.push(half.verts[k * 10 + 3]); }
  assert(half.fan && half.nverts === 4 && Math.min(...xs) === 0 && Math.max(...xs) === 32 && xs.every((x, k) => x === ss[k]) && half.tris.length === 6,
    `a polygon across the plane keeps the part in front, its texture coordinates carried (x ${xs.join(' ')})`);
  const tri = clipFace({ ...quad, fan: false }, [1, 0, 0, 0]);
  assert(!tri.fan && tri.tris.length === 3 * 3, `a triangle list is cut triangle by triangle (${tri.tris.length / 3} triangles)`);
  const patch = clipFace({ ...quad, type: 2, fan: undefined }, [1, 0, 0, 0]);
  assert(!patch.fan && patch.tris.length === 3 * 3, 'a patch (no fan flag) is cut triangle by triangle too, as it is drawn');
}

// ComputeTexCoords: a stage's tcMods in the script's order as one affine map (RB_CalcTransformTexCoords' matrix)
{
  const at = (m, s, t) => [s * m[0] + t * m[1] + m[2], s * m[3] + t * m[4] + m[5]];
  const near2 = (a, b) => Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9;
  const sh = parseShaderScript(`textures/x/a
{
 {
  map textures/x/a.tga
  tcMod scale 2 2
  tcMod scroll 0.5 0
 }
 {
  map textures/x/a.tga
  tcMod scroll 0.5 0
  tcMod scale 2 2
 }
 {
  map textures/x/a.tga
  tcMod rotate 90
 }
 {
  map textures/x/a.tga
  tcMod stretch sin 1 0.5 0 1
 }
 {
  map textures/x/a.tga
  tcMod transform 0 1 -1 0 0.25 0.5
  rgbGen const ( 1 0.5 0.25 )
  alphaGen const 0.3
 }
 {
  map textures/x/a.tga
  alphaGen wave sin 0.5 0.5 0 1
 }
 {
  map textures/sfx/portalfog.tga
  alphaGen portal 128
 }
}`).get('textures/x/a');
  const st = shaderStages(sh);
  assert(near2(at(stageTcMatrix(st[0], 1), 1, 1), [2.5, 2]) && near2(at(stageTcMatrix(st[1], 1), 1, 1), [3, 2]),
    'tcMods apply in the script\'s order: scale then scroll is not scroll then scale');
  assert(near2(at(stageTcMatrix(st[2], 1), 0.5, 0.5), [0.5, 0.5]) && near2(at(stageTcMatrix(st[2], 1), 1, 0.5), [0.5, 0]),
    'tcMod rotate 90 turns about the middle, clockwise in a second (RB_CalcRotateTexCoords)');
  assert(near2(at(stageTcMatrix(st[3], 0.25), 1, 1), [0.5 + 0.5 / 1.5, 0.5 + 0.5 / 1.5]) && near2(at(stageTcMatrix(st[3], 0), 0.5, 0.5), [0.5, 0.5]),
    'tcMod stretch scales about the middle by 1 over its wave (1.5 at a quarter: RB_CalcStretchTexCoords)');
  assert(near2(at(stageTcMatrix(st[4], 0), 1, 0), [0.25, 1.5]) && stageColor(st[4].rgb, 0).join() === '1,0.5,0.25' && stageAlpha(st[4].alpha, 0) === 0.3,
    'tcMod transform (s m00 + t m10 + t0, s m01 + t m11 + t1), rgbGen const and alphaGen const');
  assert(Math.abs(stageAlpha(st[5].alpha, 0.25) - 1) < 1e-9 && st[6].alpha.kind === 'portal' && st[6].alpha.range === 128 && stageAlpha(st[6].alpha, 0) === null,
    'alphaGen wave clamped to 0..1 (RB_CalcWaveAlpha); alphaGen portal keeps its range for the painter');
}

// adjustColorsForFog: a blended surface in a fog fades by what its blend lets fade
assert(fogAdjust('GL_ONE', 'GL_ONE') === 1 && fogAdjust('gl_zero', 'gl_one_minus_src_color') === 1 && fogAdjust('GL_SRC_ALPHA', 'GL_ONE_MINUS_SRC_ALPHA') === 2
  && fogAdjust('GL_ONE', 'GL_ONE_MINUS_SRC_ALPHA') === 3 && fogAdjust('GL_DST_COLOR', 'GL_ZERO') === 0 && blendFogAdjust('add') === 1 && blendFogAdjust('blend') === 2 && blendFogAdjust('filter') === 0,
  'in a fog an additive surface fades its colour, an alpha blend its alpha, a premultiplied one both, a filter nothing (adjustColorsForFog)');

// alphaGen lightingSpecular (RB_CalcSpecularAlpha): the shine of q3dm7's iron walls, q3dm17's steed1gf
{
  const sh = parseShaderScript(`textures/x/iron { { map $lightmap rgbGen identity } { map textures/x/iron.tga blendFunc GL_DST_COLOR GL_SRC_ALPHA rgbGen identity alphaGen lightingSpecular } }`);
  const look = surfaceLook(sh, 'textures/x/iron');
  assert(look.stages?.length === 2 && look.stages[1].alpha?.kind === 'specular' && look.stagesOpaque,
    'a shader with alphaGen lightingSpecular is drawn stage by stage, its shine stage marked');
  // a wall facing the light, seen from where the light's ray bounces: full shine; seen from the light's side of the mirror angle, none
  const pos = [0, 0, 0], toLight = SPECULAR_LIGHT.map((v) => v / Math.hypot(...SPECULAR_LIGHT));
  const n = toLight;   // the light straight along the normal reflects back along it
  assert(Math.abs(specularAlpha(n, pos, SPECULAR_LIGHT.map((v) => v * 0.5)) - 1) < 1e-9 && specularAlpha(n, pos, SPECULAR_LIGHT.map((v) => -v)) === 0,
    'the light bounced straight back at the eye shines fully; an eye behind the wall sees none');
  const side = [toLight[1], -toLight[0], 0].map((v) => v / Math.hypot(toLight[0], toLight[1]));
  const e45 = [n[0] + side[0], n[1] + side[1], n[2] + side[2]].map((v) => v * 100);
  assert(Math.abs(specularAlpha(n, pos, e45) - Math.SQRT1_2 ** 4) < 1e-9, '45 degrees off the bounce keeps cos^4: a quarter');
}

// the patches' vertex normals: the control points' blended as the points are (deforms and the shine use them)
{
  const P = [], N = [];
  for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) { P.push(i * 32, j * 32, i === 1 && j === 1 ? 16 : 0); N.push(0, 0, 1); }
  const bsp = { vertices: Float32Array.from(P), normals: Float32Array.from(N), texcoords: new Float32Array(18), lmcoords: new Float32Array(18), colors: new Float32Array(36) };
  const g = tessellate(bsp, { size: [3, 3], firstVert: 0 }, 4);
  let ok = g.norms.length === g.nverts * 3;
  for (let k = 0; k < g.nverts; k++) ok &&= Math.abs(g.norms[k * 3 + 2] - 1) < 1e-6;
  assert(ok, 'a patch whose control normals point up tessellates into vertices whose normals point up');
}

// CG_ColorFromString: the rail's colour from color1, 1 blue, 2 green, 4 red; out of 1..7 white
assert(colorFromString(4).join() === '1,0,0' && colorFromString('6').join() === '1,1,0' && colorFromString(3).join() === '0,1,1' && colorFromString(1).join() === '0,0,1'
  && colorFromString(0).join() === '1,1,1' && colorFromString(8).join() === '1,1,1', 'color1 4 is red, 6 yellow, 3 teal, 1 blue; 0 or 8 white');

// CG_LightningBolt's impact flare: only where the beam stopped short of its 768 units, 16 back along it
{
  const hit = boltImpact({ a: [0, 0, 0], b: [300, 0, 0] }), miss = boltImpact({ a: [0, 0, 0], b: [0, 768, 0] });
  assert(hit?.join() === '284,0,0' && miss === null && boltImpact({ a: [5, 5, 5], b: [5, 5, 5] }) === null,
    'a beam stopped at 300 units flares 16 short of the wall (284); one at its full 768 hit nothing');
}

// a bullet's hit (CG_MissileHitWall): bulletFlashModel in bulletExplosion's two added stages, bullet1..3 at five a
// second, no sparks; the lightning's hit leaves its mark and nothing else; a jump pad puffs one smoke cloud of 32
// that does not grow (EV_JUMP_PAD, LEF_PUFF_DONT_SCALE)
{
  const fsx = new FrameState(), parts = [];
  const rr = { spawnParticles: (...a) => parts.push(a[0]) };
  fsx.handleFx(rr, [[1, 1, 10, 0, 0, 0, 0, 1, 0], [2, 11, 20, 0, 0, 0, 0, 1, 0], [3, 7, 30, 0, 0, 1, 0, 0, 0], [4, 14, 40, 0, 0, 0, 0, 0, 0]], 5, null);
  const [p0, p1] = bulletStages(0), [q0, q1] = bulletStages(0.5);
  const puff = fsx.puffs.find((p) => p.p[0] === 40);
  assert(parts.length === 0 && fsx.rings.length === 2 && fsx.rings.every((g) => g.kind === 'bullet' && g.end === 5 + RING_TIME) && fsx.rings[0].axis[2] === 1
    && p0[0].endsWith('bullet1.tga') && p0[1] === 1 && p1[0].endsWith('bullet2.tga') && q0[0].endsWith('bullet3.tga') && Math.abs(q0[1] - 0.5) < 1e-9 && q1[0].endsWith('black.tga')
    && puff?.radius === 32 && puff.fixed && puff.dur === 1 && Math.abs(puff.alpha - 0.33) < 1e-9,
    `a bullet's and a pellet's hits flash (${fsx.rings.length}, ${p0[0].split('/').pop()} then ${q0[0].split('/').pop()}), no sparks (${parts.length}); the jump pad's puff: ${puff?.radius}, fixed`);
}

// CG_MissileHitWall's sprite explosions: a rocket's 16 units out from the wall, growing from 30 to 72 over its
// second, rlboom_1..8 at eight a second each fading into the next; a grenade's glboom in 0.6 s; no particles;
// blood (CG_Bleed) a sprite of 24 for half a second; a teleport the telep.md3 model 24 under the spot
{
  const st = new FrameState(), parts = [];
  st.handleFx({ spawnParticles: (k) => parts.push(k) }, [[0, 2, 100, 0, 0, -1, 0, 0, 0], [0, 9, 0, 50, 0, 0, 0, 1, 0], [0, 3, 0, 0, 0, 0, 0, 0, 10], [0, 5, 0, 0, 100, 0, 0, 0, 1]], 10);
  const [rk, gr, bl] = st.explosions;
  const s0 = spriteExplosion('rocket', 0), s1 = spriteExplosion('rocket', 0.5625), g1 = spriteExplosion('grenade', 0.3);
  assert(parts.length === 0 && rk.x === 84 && rk.sprite === 'rocket' && rk.dur === 1 && gr.z === 16 && gr.sprite === 'grenade' && gr.dur === 0.6
    && s0.radius === 30 && s0.stages[0][0].endsWith('rlboom_1.jpg') && s0.stages[0][1] === 1 && Math.abs(s1.radius - (42 * 0.5625 + 30)) < 1e-9
    && s1.stages[0][0].endsWith('rlboom_5.jpg') && Math.abs(s1.stages[1][1] - 0.5) < 1e-9 && g1.stages[0][0].endsWith('glboom_2.jpg') && EXPLOSIONS.grenade.rate === 5
    && bl.size === 48 && bl.dur === 0.5 && bl.rate === 5 && st.teleports.length === 1 && st.teleports[0].at[2] === 76 && st.teleports[0].end === 10.5,
    `explosions: a rocket's 16 out (${rk.x}) for 1 s, 30 to ${s1.radius.toFixed(1)} by half way, a grenade's glboom for 0.6 s, no particles (${parts.length}); blood 48 for 0.5 s; the teleport's model 24 under`);
}

// RB_SurfaceSprite's rotation: the sprite's corners turned about the view's axis (the software painter's corners
// on screen); the puffs, explosions and blood get a random one each (CG_SmokePuff, CG_MakeExplosion, CG_Bleed)
{
  const r = Object.create(Renderer.prototype), tris = [];
  r.view = { x: 0, y: 0, z: 0, fwd: [1, 0, 0], right: [0, -1, 0], up: [0, 0, 1], scale: 100, cx: 160, cy: 120 };
  r.fogs = null;
  r.texture = () => ({ w: 8, h: 8 });
  r.triangle = (...a) => tris.push([a[0], a[1], a[6], a[7], a[12], a[13]]);
  r.drawSprite('x', [100, 0, 0], 20);
  const flat = tris.splice(0);
  r.drawSprite('x', [100, 0, 0], 20, 'add', 255, 1, 90);
  const turned = tris.splice(0);
  const near = (a, b) => Math.abs(a - b) < 1e-9;
  // unturned: the top left at (150, 110); a quarter turn moves it to where the bottom left was, (150, 130)
  const st = new FrameState();
  st.handleFx({}, [[0, 2, 0, 0, 0, 0, 0, 1, 0], [0, 3, 0, 0, 0, 0, 0, 0, 5], [0, 14, 0, 0, 0, 0, 0, 0, 0]], 1);
  st.missileTrail(4, [0, 0, 0], 1); st.missileTrail(4, [50, 0, 0], 1.2, 1, 8);
  const rots = [...st.explosions.map((x) => x.rot), ...st.puffs.map((p) => p.rot)];
  assert(near(flat[0][0], 150) && near(flat[0][1], 110) && near(turned[0][0], 150) && near(turned[0][1], 130) && near(turned[0][2], 150) && near(turned[0][3], 110)
    && rots.length >= 4 && rots.every((a) => a >= 0 && a < 360) && new Set(rots).size > 1,
    `a sprite turned a quarter: its top left from (${flat[0][0]}, ${flat[0][1]}) to (${turned[0][0].toFixed(0)}, ${turned[0][1].toFixed(0)}); ${rots.length} puffs and explosions turned at random`);
}

// CG_BloodTrail: a gib in flight drops a blood puff every 150 ms along its way (blood_spurt, 20 growing to 36,
// falling 40 as it fades over 2 s), none while it lies still
{
  const st = new FrameState();
  st.bloodTrail(9, [0, 0, 100], 10);
  st.bloodTrail(9, [0, 0, 50], 10.5);
  const flying = st.puffs.length;
  st.bloodTrail(9, [0, 0, 50], 11);
  st.bloodTrail(9, [0, 0, 50], 11.5);
  const p = st.puffs[0];
  assert(flying === 4 && st.puffs.length === 4 && p.img === 'gfx/damage/blood_spurt' && p.radius === 20 && p.grow === 16 && p.fall === 40 && p.dur === 2 && p.alpha === 1
    && Math.abs(p.p[2] - 95) < 1e-6 && Math.abs(p.t0 - 10.05) < 1e-6,
    `a gib's blood trail: ${flying} puffs in half a second of flight, the first at ${p.p[2].toFixed(0)} (blood_spurt, 20 + 16, falling 40, 2 s), none lying still (${st.puffs.length - flying})`);
}

// the rail's impact flash (railExplosion): ring02_1..4 at five a second, each fading into the next
{
  const [a, b] = ringStages(0), [c, d] = ringStages(0.3), [e, f] = ringStages(RING_TIME - 0.01);
  assert(a[0].endsWith('ring02_1.tga') && a[1] === 1 && b[0].endsWith('ring02_2.tga') && b[1] === 0
    && c[0].endsWith('ring02_2.tga') && Math.abs(c[1] - 0.5) < 1e-9 && d[0].endsWith('ring02_3.tga') && Math.abs(d[1] - 0.5) < 1e-9
    && e[0].endsWith('ring02_3.tga') && f[0].endsWith('ring02_4.tga') && f[1] > 0.9 && RING_TIME === 0.6,
    'the flash starts on ring02_1, is half ring02_2 half ring02_3 at 0.3 s, and has nearly reached ring02_4 at 0.6 s');
  const st = new FrameState();
  st.handleFx({ spawnParticles() {} }, [[0, 16, 10, 0, 0, 1, 0, 0, 68]], 5);
  const g = st.rings[0], ax = g?.axis ?? [];
  const dot = (i, j) => ax[i * 3] * ax[j * 3] + ax[i * 3 + 1] * ax[j * 3 + 1] + ax[i * 3 + 2] * ax[j * 3 + 2];
  assert(st.rings.length === 1 && ax.slice(0, 3).join() === '1,0,0' && Math.abs(dot(0, 1)) < 1e-9 && Math.abs(dot(1, 2)) < 1e-9 && Math.abs(dot(2, 2) - 1) < 1e-9 && g.end === 5.6,
    'a rail mark comes with a ring along the wall normal, its axes square, for 0.6 s');
}

// marks and sprites in a fog (RE_AddPolyToScene's fog, R_SpriteFogNum) fade by their blend too
{
  const fog = { mins: [0, 0, 0], maxs: [100, 100, 100], opaque: 100, plane: null };
  assert(polyFog([fog], [10, 10, 100, 20, 10, 110, 20, 20, 120], 3) === fog && polyFog([fog], [10, 10, 101, 20, 10, 110, 20, 20, 120], 3) === null,
    'a mark is in the fog its points\' box reaches into, the bounds counted in');
  const view = { x: 0, y: 50, z: 50, fwd: [1, 0, 0] }, k = 1 - Math.sqrt(0.5);
  const [ac, aa] = fogFade(fog, blendFogAdjust('add'), 50, 50, 50, view), [bc, ba] = fogFade(fog, blendFogAdjust('blend'), 50, 50, 50, view);
  assert(Math.abs(ac - k) < 1e-9 && aa === 1 && bc === 1 && Math.abs(ba - k) < 1e-9 && fogFade(fog, blendFogAdjust('filter'), 50, 50, 50, view).join() === '1,1'
    && fogFade(null, 1, 50, 50, 50, view).join() === '1,1',
    'half the fog\'s depth away an added sprite keeps 1 - sqrt(0.5) of its colour, a blended one of its alpha, a filter all');
}

// the blob shadows (CG_PlayerShadow): the floor found within 128 units, the shadow darker the nearer it is
{
  const floor = { pointContents: (x, y, z) => (z < 0 ? 1 : 0) };
  assert(Math.abs(floorBelow(floor, 0, 0, 24) - 0) <= 1 && floorBelow(floor, 0, 0, 200) === null && floorBelow(floor, 0, 0, -5) === null,
    'the floor 24 units down is found to the unit; none past 128, none from inside a brush');
  // the box: a step 10 units to the side, 16 high, is under the player's footprint; a wall it stands against is not a floor
  const step = { pointContents: (x, y, z) => (z < 0 || (x > 10 && z < 16) ? 1 : 0) };
  const wall = { pointContents: (x, y, z) => (z < 0 || x > 14.5 ? 1 : 0) };
  assert(Math.abs(floorBelow(step, 0, 0, 24) - 0) <= 1 && Math.abs(floorUnderBox(step, 0, 0, 24) - 16) <= 1 && Math.abs(floorUnderBox(step, -40, 0, 24) - 0) <= 1
    && Math.abs(floorUnderBox(wall, 0, 0, 24) - 0) <= 1,
    'the shadow\'s box finds the step under the footprint a point misses (CG_PlayerShadow\'s 30-unit trace), and a wall beside it is no floor');
  const st = new FrameState();
  const drawn = [];
  const r = { drawMark: (pts, stc, n, img, blend, color) => drawn.push({ img, blend, k: color[0] }) };
  st.markBsp = { models: [] }; st.markFaces = [{ type: 1, nverts: 4, verts: Float32Array.from([-64, -64, 0, 0, 0, 0, 0, 0, 0, 0, 64, -64, 0, 0, 0, 0, 0, 0, 0, 0, 64, 64, 0, 0, 0, 0, 0, 0, 0, 0, -64, 64, 0, 0, 0, 0, 0, 0, 0, 0]), normal: [0, 0, 1], center: [0, 0, 0], radius: 91 }];
  const bsp = { ...floor, ...st.markBsp };
  st.markBsp = bsp;
  drawShadows(r, st, bsp, { ents: [{ pmodel: 'sarge/default', x: 0, y: 0, z: 24, yaw: 0, effects: 0 }, { pmodel: 'sarge/default', x: 20, y: 0, z: 88, yaw: 0, effects: 0 }] }, { DEAD: 1 }, 10);
  assert(drawn.length === 2 && drawn.every((d) => d.img === 'gfx/damage/shadow' && d.blend === 'subtract') && drawn[0].k > drawn[1].k && Math.abs(drawn[0].k - (1 - 24 / 128)) < 0.02,
    `a shadow under each player, darker for the one on the ground (${drawn.map((d) => d.k.toFixed(2)).join(', ')})`);
  assert(st.marks.length === 0, 'and they are not kept as marks');
}

// the rail (cg_oldRail 1: RB_SurfaceRailCore and the rings of DoRailDiscs) and the lightning (four ribbons, two stages)
{
  const st = new FrameState();
  const calls = [];
  const r = { drawMark: (pts, stc, n, img, blend, color) => calls.push({ img, blend, k: color[0], color }), spawnParticles() {} };
  st.handleFx(r, [[0, 4, 0, 0, 40, 320, 0, 40, 0], [0, 12, 0, 50, 40, 200, 50, 40, 0]], 10);
  const [rail, bolt] = st.beams;
  assert(rail.kind === 'rail' && bolt.kind === 'bolt' && rail.a[2] === 32 && Math.abs(rail.until - 10.4) < 1e-6, 'a rail shot lasts 0.4 s, nudged 8 down; a lightning beam its tic');
  const view = { x: 0, y: -200, z: 40 };
  drawRail(r, view, rail, 10);
  const discs = calls.filter((c) => c.img === 'gfx/misc/raildisc_mono2').length, cores = calls.filter((c) => c.img === 'gfx/misc/railcorethin_mono');
  assert(cores.length === 1 && discs === 320 / 32 - 1 && calls.every((c) => c.blend === 'add'), `a 320-unit rail: its core and a ring every 32 units but the last (${discs})`);
  calls.length = 0; drawRail(r, view, rail, 10.3);
  assert(Math.abs(calls[0].k - 0.75 * 0.25) < 1e-6, `three quarters through, a quarter of its colour (color1 times 0.75) is left (${calls[0].k.toFixed(3)})`);
  st.handleFx(r, [[0, 4, 0, 0, 40, 320, 0, 40, 2]], 10);
  calls.length = 0; drawRail(r, view, st.beams.at(-1), 10);
  assert(calls.length > 1 && calls.every((c) => c.color.join() === '0,0.75,0,1'), `a rail of color1 2 is green at 0.75, core and rings (${calls[0]?.color})`);
  calls.length = 0; drawBolt(r, view, bolt, 10);
  assert(calls.length === 8 && calls.every((c) => c.img === 'gfx/misc/lightning3'), 'the lightning: four ribbons, each in two stages');
}

// the powerups' shells (CG_AddRefEntityWithPowerups): powerups/quad pushes a vertex 3 out along its normal, its
// texture the eye reflected in it, turned 30 degrees a second and scrolled (1, 0.1) a second
{
  const look = surfaceLook(parseShaderScript(`powerups/quad
{
  deformVertexes wave 100 sin 3 0 0 0
  {
    map textures/effects/quadmap2.tga
    blendfunc GL_ONE GL_ONE
    tcGen environment
    tcmod rotate 30
    tcmod scroll 1 .1
  }
}`), 'powerups/quad');
  // one vertex at z = 10 with its normal up (latitude and longitude 0), the eye straight above
  const surf = { numVerts: 1, xyz: Int16Array.of(0, 0, 640, 0) };
  const eye = eyeInModel({ x: 100, y: 0, z: 100 }, [100, 0, 0], [1, 0, 0, 0, 1, 0, 0, 0, 1]);
  const a = shellMesh(surf, 0, eye, look, 0), b = shellMesh(surf, 0, eye, look, 1);
  const near = (x, y) => Math.abs(x - y) < 1e-4;
  assert(look.blend === 'add' && near(a.xyz[2], 13) && near(a.st[0], 0.5) && near(a.st[1], 0),
    `the quad's shell: 3 out (z ${a.xyz[2]}), the eye's reflection at (0.5, 0) (${a.st[0].toFixed(2)}, ${a.st[1].toFixed(2)})`);
  assert(near(b.st[0], 0.25) && near(b.st[1], 0.1 + 0.5 - 0.5 * Math.cos(Math.PI / 6)), `a second later, turned 30 degrees and scrolled (${b.st[0].toFixed(3)}, ${b.st[1].toFixed(3)})`);
  // which passes each powerup draws, on a body and on a gun
  const passes = (pw, time, gun, opts = {}) => {
    const r = Object.create(Renderer.prototype), out = [];
    r.look = (name) => ({ image: name });
    r.drawMd3 = (m, f, o, ax, sk, light, opts) => out.push(opts.shell ? opts.shell.look.image.replace('powerups/', '') : 'model');
    r.drawMd3Powered(null, 0, [0, 0, 0], null, null, null, opts, pw, time, gun);
    return out.join(' ');
  };
  assert(passes(256, 10, false) === 'invisibility' && passes(256, 10, true) === 'invisibility', `invisible: the shell alone (${passes(256, 10, false)})`);
  assert(passes(512 | 4096, 10, false) === 'model quad battleSuit' && passes(512 | 4096, 10, true) === 'model quadWeapon battleWeapon', `the quad and the battle suit over the model (${passes(512 | 4096, 10, true)} on a gun)`);
  assert(passes(512, 10, false, { red: true }) === 'model blueflag' && passes(512, 10, true, { red: true }) === 'model quadWeapon',
    `the red team's quad is redQuadShader, "powerups/blueflag" (${passes(512, 10, false, { red: true })}); its gun keeps the quad's`);
  assert(passes(1024, 10.15, false) === 'model regen' && passes(1024, 10.25, false) === 'model' && passes(1024, 10.15, true) === 'model', 'regeneration flashes a tenth of each second, not on the gun');
  // the haste's smoke: a puff every 100 ms under the feet
  const st = new FrameState();
  for (const t of [10, 10.05, 10.1, 10.15, 10.2]) st.hasteTrail(7, [0, 0, 24], t);
  // (CG_HasteTrail's trailTime starts at the first frame's time, so the second frame puffs too)
  const at = st.puffs.map((p) => p.t0).join(',');
  assert(at === '10,10.05,10.1,10.2' && st.puffs.every((p) => p.p[2] === 8 && p.dur === 0.5 && p.alpha === 1), `the haste: a puff every 100 ms, 16 under the origin (at ${at})`);
}

// R_ComputeLOD: a model with two lower levels of detail (a player's legs, 30 units across), seen at a 90 degree
// view on a 4:3 screen: the full model up close, the second level from 400 units, the third from 800; none
// behind the eye or for a model without levels
{
  const mk = (n) => ({ name: n, numFrames: 1, frames: [{ mins: [-15, -15, -24], maxs: [15, 15, 8] }] });
  const m = mk('l'), l1 = mk('l1'), l2 = mk('l2');
  m.lods = [m, l1, l2];
  const view = { x: 0, y: 0, z: 0, fwd: [1, 0, 0] }, tanY = Math.tan(Math.PI / 4) * 0.75;
  const at = (d) => md3Lod(m, 0, [d, 0, 0], view, tanY).name;
  const r = Math.hypot(15, 15, 24), edge1 = (r * 5) / (tanY * (2 / 3)), edge2 = (r * 5) / (tanY * (1 / 3));
  assert(at(100) === 'l' && at(edge1 - 5) === 'l' && at(edge1 + 5) === 'l1' && at(edge2 + 5) === 'l2' && at(-50) === 'l' && md3Lod(l1, 0, [5000, 0, 0], view, tanY) === l1,
    `the legs' level of detail: full to ${edge1.toFixed(0)} units, the second to ${edge2.toFixed(0)}, then the third`);
}

// a planar face drawn as one polygon only when its vertices in order make one: q3map's quad triangulated its own
// way (3 0 2, 2 0 1) is one; q3map2's merged triangles (a zigzag strip) are not, and are drawn by their triangles
{
  const verts = (pts) => { const v = new Float32Array(pts.length * 10); pts.forEach((p, k) => v.set(p, k * 10)); return v; };
  const quad = verts([[0, 0, 0], [64, 0, 0], [64, 64, 0], [0, 64, 0]]);
  const strip = verts([[0, 0, 0], [64, 0, 0], [0, 64, 0], [64, 64, 0], [0, 128, 0], [64, 128, 0]]);
  assert(isFan(new Uint16Array([3, 0, 2, 2, 0, 1]), 4, quad, [0, 0, 1]) && !isFan(new Uint16Array([0, 1, 2, 1, 3, 2, 2, 3, 4, 3, 5, 4]), 6, strip, [0, 0, 1]),
    'a convex quad in q3map\'s triangle order is one polygon; a strip of triangles in zigzag order is not');
}

// the keys (Quake III's bind and its Controls menu): a key does one thing, an action has two keys at most once
// it is bound anew, and what the player changed is what is kept
{
  const b = makeBinds();
  const first = { KeyW: 'forward', ArrowUp: 'forward', KeyS: 'back', KeyA: 'moveleft', KeyD: 'moveright', ArrowLeft: 'left', Space: 'moveup', KeyC: 'movedown', ShiftLeft: 'speed',
    ControlLeft: 'attack', KeyF: 'attack', Mouse0: 'attack', Mouse2: 'zoom', KeyZ: 'zoom', Digit5: 'weapon5', Slash: 'weapnext', WheelDown: 'weapnext', WheelUp: 'weapprev',
    Enter: 'useitem', Tab: 'scores', KeyT: 'chat', KeyY: 'teamchat', KeyP: 'pause', KeyG: 'give' };
  const codes = [...b.keys()];
  assert(Object.entries(first).every(([code, a]) => b.get(code) === a) && new Set(ACTIONS.map((a) => a[0])).size === ACTIONS.length && codes.length === new Set(codes).size
    && Object.keys(savedBinds(b)).length === 0 && mouseCode(0) === 'Mouse0' && wheelCode(120) === 'WheelDown' && wheelCode(-120) === 'WheelUp',
    `the keys as they were before there was a choice: ${ACTIONS.length} actions, ${codes.length} keys, each key one action, nothing to keep`);
  // E to crouch: it leaves the jump; crouch has C and E; a third key and crouch starts again with it alone
  const moved = bind(b, 'movedown', 'KeyE');
  const two = keysOf(b, 'movedown').join(' '), jumpNow = keysOf(b, 'moveup').join(' ');
  bind(b, 'movedown', 'AltLeft');
  const one = keysOf(b, 'movedown').join(' ');
  bind(b, 'attack', 'Mouse1');
  const fire = keysOf(b, 'attack').join(' ');
  unbind(b, 'give');
  const kept = savedBinds(b), again = makeBinds(JSON.parse(JSON.stringify(kept)));
  assert(moved && two === 'KeyC KeyE' && jumpNow === 'Space' && one === 'AltLeft' && b.get('KeyC') === undefined && fire === 'Mouse1' && b.get('ControlLeft') === undefined
    && !bind(b, 'attack', 'Escape') && !bind(b, 'attack', 'F5') && !bind(b, 'nothing', 'KeyQ') && keysOf(b, 'give').length === 0
    && JSON.stringify(Object.keys(kept).sort()) === '["attack","give","movedown","moveup"]' && kept.give.length === 0
    && [...again].sort().join() === [...b].sort().join() && again.get('KeyW') === 'forward',
    `binding: E to crouch leaves the jump (${jumpNow}) and joins C (${two}); a third key starts crouch again (${one}); a mouse button for the attack takes the place of its four keys; Escape and F5 are not to be bound; what changed is kept (${Object.keys(kept).join(', ')}) and comes back the same`);
  // a saved binding that takes another action's first key: the key is the saved one's
  const clash = makeBinds({ zoom: ['KeyW'], scores: ['Escape', 'KeyQ', 'KeyR', 'KeyU'] });
  assert(clash.get('KeyW') === 'forward' && keysOf(clash, 'scores').join(' ') === 'KeyQ KeyR' && keysOf(makeBinds({ forward: 'x' }), 'forward').join(' ') === 'KeyW ArrowUp',
    'what was kept is read with care: a key two actions claim goes to the first, a reserved key is dropped, two keys an action, nonsense ignored');
  assert(keyName('KeyW') === 'W' && keyName('ArrowUp') === 'Up Arrow' && keyName('ControlLeft') === 'Left Ctrl' && keyName('Mouse0') === 'Mouse 1' && keyName('Mouse2') === 'Mouse 2' && keyName('Mouse1') === 'Mouse 3' && keyName('Mouse3') === 'Mouse 4' && keyName('WheelDown') === 'Wheel Down'
    && keyName('Digit5') === '5' && keyName('Numpad0') === 'Keypad 0' && keyName('Slash') === '/' && keyName('F7') === 'F7',
    `the keys' names: ${['KeyW', 'ArrowUp', 'ControlLeft', 'Mouse0', 'WheelDown', 'Numpad0'].map(keyName).join(', ')}`);
}

// the end of the match (UI_SPPostgameMenu): the accuracy, the awards earned, the frags, perfect for a win
// without dying
{
  const won = { ACC_SHOTS: 30, ACC_HITS: 18, N_IMPRESSIVE: 2, N_EXCELLENT: 0, N_GAUNTLET: 1, FRAGS: 20, WINNER: 'You', DEATHS: 0 };
  const m = postgameMedals(won);
  assert(m.map((x) => x.join(' ')).join(', ') === 'accuracy 60%, impressive 2, gauntlet 1, frags 20, victory Perfect', `the postgame medals (${m.map((x) => x.join(' ')).join(', ')})`);
  const poor = postgameMedals({ ...won, ACC_HITS: 14 });
  assert(!poor.some((x) => x[0] === 'accuracy'), 'an accuracy under 50 percent (14 of 30) is no award');
  const lost = postgameMedals({ ACC_SHOTS: 0, ACC_HITS: 0, N_IMPRESSIVE: 0, N_EXCELLENT: 0, N_GAUNTLET: 0, FRAGS: 3, WINNER: 'Sarge', DEATHS: 0 });
  assert(lost.length === 1 && lost[0][0] === 'frags', 'no shots, no accuracy; no win, no perfect');
  // the frags medal, with a career kept: for every hundred frags of it
  const base = { ACC_SHOTS: 0, ACC_HITS: 0, N_IMPRESSIVE: 0, N_EXCELLENT: 0, N_GAUNTLET: 0, WINNER: 'Sarge', DEATHS: 1 };
  const frags = (career, n) => postgameMedals({ ...base, FRAGS: n, CAREER_FRAGS: career }).find((x) => x[0] === 'frags')?.[1] ?? null;
  assert(frags(90, 20) === '100' && frags(10, 20) === null && frags(180, 25) === '200' && frags(0, 250) === '200',
    `the frags medal for each hundred of a career: 90 + 20 → ${frags(90, 20)}, 10 + 20 → ${frags(10, 20)}, 180 + 25 → ${frags(180, 25)}, 0 + 250 → ${frags(0, 250)}`);
  // the career's counts (UI_LogAwardData) and the menu's row of awards (UI_SPLevelMenu)
  const show = (c) => careerAwards(c).map(([a, n]) => (n ? `${a} ${n}` : a)).join(', ');
  const c1 = careerAfter({}, won), c2 = careerAfter(c1, { ...won, ACC_HITS: 14, N_EXCELLENT: 3, DEATHS: 2, FRAGS: 95 }), c3 = careerAfter({ frags: 90, matches: 4, name: 'kept' }, { ...base, FRAGS: 15 });
  assert(show({}) === '' && show(c1) === 'accuracy, impressive 2, gauntlet, perfect' && c1.frags === 20 && c1.matches === 1
    && show(c2) === 'accuracy, impressive 4, excellent 3, gauntlet 2, frags 100, perfect' && c2.frags === 115 && c2.matches === 2
    && show(c3) === 'frags 100' && c3.matches === 5 && c3.name === 'kept' && show({ frags: 99 }) === '' && show({ frags: 'x', perfect: 2 }) === 'perfect 2' && show({ impressive: 1234, frags: 3456789 }) === 'impressive 1k, frags 3m',
    `the career's awards: after a perfect match with 60 percent (${show(c1)}), after a second (${show(c2)}); the frags in hundreds, a count shown from two up`);
}

// the bots' item weights (be_ai_weight.c's switches, botfiles/fw_items.c): the first case the inventory is
// under, two levels deep, balance() its first value, the macros of the bot's own file
{
  const defines = new Map();
  const text = preprocess(`#define FS_HEALTH 2
#define W_RL 120
#define SCALE(v) balance($evalfloat(MZ(FS_HEALTH*v)), 0, 0)
#define MZ(value) (value) < 0 ? 0 : (value)
weight "item_health" { switch(INVENTORY_HEALTH) { case 50: return SCALE(40); case 100: return SCALE(10); default: return 0; } }
weight "weapon_rl" { switch(INVENTORY_RL) { case 1: return W_RL; default: {
#ifdef WEAPONS_STAY
  return 99;
#else
  switch(INVENTORY_ROCKETS) { case 10: return 30; default: return 1; }
#endif
} } }
weight "item_quad" { return 400; }`, () => null, defines);
  const ws = parseWeights(text, defines);
  const h = ws.get('item_health'), rl = ws.get('weapon_rl');
  assert(weightOf(h, { INVENTORY_HEALTH: 30 }) === 80 && weightOf(h, { INVENTORY_HEALTH: 70 }) === 20 && weightOf(h, { INVENTORY_HEALTH: 125 }) === 0,
    'a health weight by the health: under 50 twice 40, under 100 twice 10, else nothing');
  assert(weightOf(rl, { INVENTORY_RL: 0 }) === 120 && weightOf(rl, { INVENTORY_RL: 1, INVENTORY_ROCKETS: 5 }) === 30 && weightOf(rl, { INVENTORY_RL: 1, INVENTORY_ROCKETS: 50 }) === 1
    && ws.get('item_quad') === 400, 'a gun: its weight when not held; held, by its ammunition (the #else); a constant');
}

// and the hand model really carries the gun down on those frames (with the pak, when it is there)
if (fs.existsSync('public/pak/pak0.pk3')) {
  const pak = new Pk3(fs.readFileSync('public/pak/pak0.pk3').buffer);
  const name = 'models/weapons2/machinegun/machinegun_hand.md3';
  const hand = new Md3(pak.buffer(name), name);
  const z = (f) => tagTransform(hand, f, 'tag_weapon', [0, 0, 0], [1, 0, 0, 0, 1, 0, 0, 0, 1]).origin[2];
  const lowest = Math.min(...[6, 7, 8, 9, 10, 11, 12, 13, 14].map(z));
  assert(z(0) - lowest > 5, `the machinegun's hand lowers the gun while switching (${(z(0) - lowest).toFixed(1)} units at the bottom)`);
  // between two frames the tag is between the two (R_LerpTag), its axes still unit
  const id = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const ta = tagTransform(hand, 7, 'tag_weapon', [0, 0, 0], id), tb = tagTransform(hand, 8, 'tag_weapon', [0, 0, 0], id);
  const tm = tagTransform(hand, { a: 7, b: 8, t: 0.25 }, 'tag_weapon', [0, 0, 0], id);
  assert([0, 1, 2].every((i) => Math.abs(tm.origin[i] - (ta.origin[i] * 0.75 + tb.origin[i] * 0.25)) < 1e-6)
    && [0, 3, 6].every((i) => Math.abs(Math.hypot(tm.axis[i], tm.axis[i + 1], tm.axis[i + 2]) - 1) < 1e-6)
    && tagTransform(hand, { a: 7, b: 8, t: 0 }, 'tag_weapon', [0, 0, 0], id).origin[2] === ta.origin[2],
    'a tag between two frames is lerped between them, a quarter of the way here, its axes of length one');
  const anims = parseAnimationCfg(pak.text('models/players/sarge/animation.cfg'));
  {
    // the two frames an animation is between (CG_RunLerpFrame): within it, round its loop, held at the end of one that does not loop
    const run = anims.findIndex((a) => a.loop > 0 && a.count > 3), a = anims[run], dead = anims[0];
    const mid = animLerp(anims, run, 1.5 / a.fps), wrap = animLerp(anims, run, (a.count - 0.75) / a.fps), end = animLerp(anims, 0, 100);
    assert(mid.a === a.first + 1 && mid.b === a.first + 2 && Math.abs(mid.t - 0.5) < 1e-9
      && wrap.a === a.first + a.count - 1 && wrap.b === a.first + a.count - a.loop && Math.abs(wrap.t - 0.25) < 1e-9
      && end.a === dead.first + dead.count - 1 && end.b === end.a,
      `an animation is drawn between two of its frames: halfway from its second to its third, from its last back into its loop (${wrap.a} to ${wrap.b}), the death held on its last`);
    const lf = lerpFrames({ a: 5, b: 999, t: 0.7 }, 10);
    assert(lf.a === 5 && lf.b === 9 && nearFrame({ a: 5, b: 6, t: 0.7 }, 10) === 6 && nearFrame({ a: 5, b: 6, t: 0.2 }, 10) === 5 && nearFrame(3.9, 10) === 3 && lerpFrames(42, 10).b === 9,
      'a frame is a number or a pair, kept within the model\'s frames; a painter that does not lerp takes the nearer');
  }
  assert(anims[9].first + anims[9].count === anims[10].first && anims[9].count + anims[10].count === 9, 'sarge\'s drop and raise are the nine frames in a row the mapping expects');
  // the levels of detail's surfaces lose their _1 and _2 (R_LoadMD3), so they find the skin's entries
  // the point trace (CM_BoxTrace with no box) through q3dm1's brushes and facets: rays from every spawn point
  // stop where the points sampled along them first turn solid, and go the whole way where none does
  const bsp = new Bsp(pak.buffer('maps/q3dm1.bsp'), 'q3dm1');
  let rays = 0, agree = 0;
  for (const e of bsp.entities.filter((x) => x.classname === 'info_player_deathmatch')) {
    const o = e.origin.split(' ').map(Number);
    o[2] += 20;
    for (let k = 0; k < 16; k++) {
      const yaw = (k * 22.5 + 0.37) * Math.PI / 180, pitch = ((k % 5) - 2) * 15 * Math.PI / 180;   // (off the axes: no ray lies in a wall's plane)
      const d = [Math.cos(pitch) * Math.cos(yaw), Math.cos(pitch) * Math.sin(yaw), -Math.sin(pitch)];
      const end = [o[0] + d[0] * 2000, o[1] + d[1] * 2000, o[2] + d[2] * 2000];
      const f = bsp.traceLine(o, end, 1);
      let s = 2000;
      for (let u = 0; u <= 2000; u += 0.5) if (bsp.pointContents(o[0] + d[0] * u, o[1] + d[1] * u, o[2] + d[2] * u) & 1) { s = u; break; }
      rays++;
      // (or it stopped against a corner it grazed: solid within a unit and a half of where it stopped)
      const h = [o[0] + d[0] * f * 2000, o[1] + d[1] * f * 2000, o[2] + d[2] * f * 2000];
      const near = f < 1 && f * 2000 < s && [[1.5, 0, 0], [-1.5, 0, 0], [0, 1.5, 0], [0, -1.5, 0], [0, 0, 1.5], [0, 0, -1.5]].some(([x, y, z]) => bsp.pointContents(h[0] + x, h[1] + y, h[2] + z) & 1);
      if (Math.abs(f * 2000 - s) < 1.5 || near) agree++;
    }
  }
  assert(rays >= 90 && agree === rays, `the point trace stops where the world turns solid (${agree} of ${rays} rays from q3dm1's spawns within a unit and a half, or against a corner it grazed)`);
  // the player's lightning goes where the view looks this frame: from 14 units ahead of the eye, to the wall
  // along the view, or to the body the tic's shot hit while the aim stays on it
  {
    const sp = bsp.entities.find((x) => x.classname === 'info_player_deathmatch');
    const o = sp.origin.split(' ').map(Number);
    const row = { PX: o[0], PY: o[1], VIEW_Z: o[2] + 26, YAW: 30, PITCH: 10 };
    const f = [Math.cos(10 * Math.PI / 180) * Math.cos(30 * Math.PI / 180), Math.cos(10 * Math.PI / 180) * Math.sin(30 * Math.PI / 180), -Math.sin(10 * Math.PI / 180)];
    const a = [row.PX + f[0] * 14, row.PY + f[1] * 14, row.VIEW_Z + f[2] * 14];
    const wall = 768 * bsp.traceLine(a, a.map((v, i) => v + f[i] * 768), 1);
    const turned = followBolt({ ta: [0, 0, 0], tb: [0, 50, 0] }, row, bsp);   // the tic's beam another way
    const len = (b) => Math.hypot(b.b[0] - b.a[0], b.b[1] - b.a[1], b.b[2] - b.a[2]);
    const on = followBolt({ ta: a, tb: a.map((v, i) => v + f[i] * 40) }, row, bsp);   // the tic's hit 40 ahead
    assert(Math.hypot(turned.a[0] - a[0], turned.a[1] - a[1], turned.a[2] - a[2]) < 1e-6 && Math.abs(len(turned) - wall) < 1e-6
      && ((turned.b[0] - turned.a[0]) * f[0] + (turned.b[1] - turned.a[1]) * f[1] + (turned.b[2] - turned.a[2]) * f[2]) / len(turned) > 0.9999
      && (wall <= 41 || Math.abs(len(on) - 40) < 1e-6),
      `the player's beam follows the view: from the muzzle along it to the wall (${wall.toFixed(0)}), or to what the tic's shot hit along it (${len(on).toFixed(0)})`);
    // a bot's beam goes with the bot between tics: from 26 up and 14 along the tic's shot from where it is painted
    // now, along the shot, to the wall or to what the tic hit
    const e = { x: o[0] + 10, y: o[1] - 6, z: o[2] };
    const shot = { ta: [o[0], o[1], o[2] + 26], tb: [o[0] + f[0] * 768, o[1] + f[1] * 768, o[2] + 26 + f[2] * 768] };
    const ob = followOtherBolt({ ...shot }, e, bsp);
    const oa = [e.x + f[0] * 14, e.y + f[1] * 14, e.z + 26 + f[2] * 14];
    const owall = 768 * bsp.traceLine(oa, oa.map((v, i) => v + f[i] * 768), 1);
    const short = followOtherBolt({ ta: shot.ta, tb: shot.ta.map((v, i) => v + f[i] * 30) }, e, bsp);
    assert(Math.hypot(ob.a[0] - oa[0], ob.a[1] - oa[1], ob.a[2] - oa[2]) < 1e-6 && Math.abs(len(ob) - Math.min(owall, 768)) < 1e-6
      && ((ob.b[0] - ob.a[0]) * f[0] + (ob.b[1] - ob.a[1]) * f[1] + (ob.b[2] - ob.a[2]) * f[2]) / len(ob) > 0.9999
      && (owall <= 31 || Math.abs(len(short) - 30) < 1e-6),
      `a bot's beam goes with the bot: from its painted origin (26 up, 14 on) along its shot to the wall (${len(ob).toFixed(0)} of ${owall.toFixed(0)}), or to the tic's hit (${len(short).toFixed(0)})`);
  }
  const legs2 = new Md3(pak.buffer('models/players/sarge/lower_2.md3'), 'lower_2');
  const skin = parseSkin(pak.text('models/players/sarge/lower_default.skin'));
  assert(legs2.surfaces.length && legs2.surfaces.every((s) => skin.has(s.name)), `sarge's farthest legs (${legs2.surfaces.map((s) => s.name).join()}) wear the default skin`);
}

{
  // the team overlay: CG_GetColorForHealth and the columns' widths
  const eq = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 1e-9);
  const team = [{ name: 'Sarge', place: 'Courtyard', places: 20 }, { name: 'AVeryLongPlayerName', place: 'Rocket Launcher Room', places: 20 }];
  const cols = teamOverlayColumns(team), bare = teamOverlayColumns([{ name: 'Sarge', place: '', places: 0 }]);
  assert(eq(healthColor(100, 0), [1, 1, 1]) && eq(healthColor(0, 50), [0, 0, 0]) && eq(healthColor(50, 0), [1, 20 / 30, 0]) && eq(healthColor(20, 0), [1, 0, 0])
    && eq(healthColor(50, 200), [1, 1, 1]) && eq(healthColor(40, 10), [1, 20 / 30, 0])
    && cols.pwidth === 12 && cols.lwidth === 16 && cols.width === 39 && bare.lwidth === 0 && bare.width === 16,
    'the team overlay: health in white, yellow, red and black as it and its armour go, names to 12 and places to 16 characters, no place column on a map that names none');
  assert([true, undefined, 1, '1', 2, '3', false, 0, 7].map(teamOverlayCorner).join('') === '111123001',
    'the team overlay\'s corner: the upper right unless told the lower right, the lower left or none (a box ticked before there was a choice is the upper right)');
  // another player's rail gun dims after its shot and glows again in a second and a half, past its attack's end
  const st = new FrameState();
  const bot = { id: 7, pmodel: 'sarge', weapon: 64, color: 4, anims: '22,7,100,bot', torsoTime: 10 };
  const idle = otherRailColor(st, { ...bot, anims: '22,11,100,bot', torsoTime: 3 }, 10);
  const shot = otherRailColor(st, bot, 10.05), later = otherRailColor(st, { ...bot, anims: '22,11,100,bot', torsoTime: 10.6 }, 10.75);
  const full = otherRailColor(st, { ...bot, anims: '22,11,100,bot', torsoTime: 10.6 }, 11.6), other = otherRailColor(st, { ...bot, weapon: 16 }, 10.05);
  assert(eq(idle, [1, 0, 0]) && Math.abs(shot[0] - 0.05 / 1.5) < 1e-9 && Math.abs(later[0] - 0.5) < 1e-9 && eq(full, [1, 0, 0]) && eq(other, [1, 0, 0]),
    `another's rail gun: full before a shot, ${shot[0].toFixed(2)} right after it, ${later[0].toFixed(2)} at 0.75 s though the attack's frames are over, full again at 1.5 s`);
}

{
  // a model surface's shader, stage by stage: the armour's chrome under its skin, a skin lit by the light grid with
  // a pulsing glow added, the rail's parts in the entity's colour, a sphere seen from inside, an autosprite left out
  const sh = parseShaderScript(`models/x/armor
{
  { map textures/sfx/specular.tga
    tcGen environment
    rgbGen identity }
  { map models/x/armor.tga
    blendFunc GL_SRC_ALPHA GL_ONE_MINUS_SRC_ALPHA
    rgbGen identity }
}
models/x/cigar
{
  { map models/x/cigar.tga
    rgbGen lightingDiffuse }
  { map models/x/cigar.glow.tga
    blendFunc GL_ONE GL_ONE
    rgbGen wave triangle .5 1 0 .2 }
}
models/x/rail
{
  cull disable
  { map models/x/rail.tga
    blendFunc GL_ONE GL_ONE
    tcMod scroll 0 1
    rgbGen entity }
}
models/x/fluid
{
  cull back
  { map models/x/fluid.tga
    blendFunc GL_ONE GL_ONE
    alphaFunc GE128 }
}
models/x/ball
{
  deformVertexes autosprite
  { map models/x/ball.tga
    blendFunc GL_ONE GL_ONE }
}
models/x/glow
{
  deformVertexes wave 100 sin 1 0 0 0
  { map models/x/glow.tga
    blendFunc GL_ONE GL_ONE
    tcGen environment }
}
models/x/empty
{
  surfaceparm nodraw
}`);
  const armor = modelPasses(sh.get('models/x/armor')), cigar = modelPasses(sh.get('models/x/cigar')), rail = modelPasses(sh.get('models/x/rail'));
  const fluid = modelPasses(sh.get('models/x/fluid'));
  const eq = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 1e-9);
  assert(armor.opaque && armor.cull === 'front' && armor.stages.length === 2 && armor.stages[0].env && armor.stages[0].opaque && !armor.stages[0].lit
    && !armor.stages[1].env && !armor.stages[1].opaque && armor.stages[1].src === 'GL_SRC_ALPHA' && eq(modelStageColor(armor.stages[1], 3), [1, 1, 1])
    && surfaceLook(sh, 'models/x/armor').model.stages.length === 2,
    'a model shader is drawn stage by stage: the armour\'s chrome by the eye\'s reflection, opaque and full bright, its skin blended over');
  const glow = modelStageColor(cigar.stages[1], 1.25);
  assert(cigar.stages[0].lit && cigar.stages[0].opaque && !cigar.stages[1].lit && eq(glow, [1, 1, 1]) && eq(modelStageColor(cigar.stages[1], 3.75), [0, 0, 0]),
    'rgbGen lightingDiffuse is the light grid\'s light on the stage; the glow added over it goes by its wave, unlit');
  assert(rail.cull === 'none' && !rail.opaque && rail.stages[0].rgb.kind === 'entity' && eq(modelStageColor(rail.stages[0], 0, [0, 1, 0.5]), [0, 1, 0.5]) && eq(modelStageColor(rail.stages[0], 0), [1, 1, 1])
    && Math.abs(stageTcMatrix(rail.stages[0], 0.25)[5] - 0.25) < 1e-9,
    'rgbGen entity takes the entity\'s colour (white when it has none); the stage scrolls by its tcMod');
  const swell = modelPasses(sh.get('models/x/glow')).deforms;
  assert(swell.length === 1 && swell[0].kind === 1 && swell[0].base === 1 && Math.abs(swell[0].spread - 0.01) < 1e-9 && armor.deforms.length === 0
    && eq(railGunColor(6), [1, 1, 0]) && eq(railGunColor(4, 0.75), [0.5, 0, 0]) && eq(railGunColor(4, 2), [1, 0, 0]) && eq(railGunColor(undefined), [1, 0, 0]),
    'a model shader\'s deformVertexes wave goes with its passes; the rail gun\'s colour is its owner\'s color1, rising from nothing for a second and a half after a shot');
  assert(fluid.cull === 'back' && fluid.stages[0].alphaTest === 1 && modelPasses(sh.get('models/x/ball')) === null && modelPasses(sh.get('models/x/empty')) === null,
    'cull back and alphaFunc are the script\'s; an autosprite and a shader with no picture are not drawn by stages');
}

console.log(failed ? `${failed} FAILED` : 'all good');
process.exit(failed ? 1 : 0);
