import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BOARD, HEAD_STRING_X, FOOT_SPOT, POCKETS, CUSHION_POLYGONS,
  CUSHION_KNUCKLES, DIAMONDS, isRailGap, newRack, predictCuePath, simulateShot
} from '../scripts/physics.js';
import { interpolateShotFrame, createBallRotations, advanceBallRotations } from '../scripts/animation.js';
import { PoolAudio } from '../scripts/audio.js';

const cue = (x, y) => [{ id: 0, x, y, pocketed: false }];
const shot = (balls, angle, power = 100, { english = 0, follow = 0 } = {}) =>
  simulateShot(balls, { angle, power, english, follow });

test('геометрия v2: стол 2:1, линия дома 25%, точка пирамиды 75%, 6 луз, 6 бортов, 12 губок и 18 меток', () => {
  assert.equal(BOARD.bedWidth / BOARD.bedHeight, 2);
  assert.equal(HEAD_STRING_X, BOARD.left + BOARD.bedWidth * 0.25);
  assert.equal(FOOT_SPOT.x, BOARD.left + BOARD.bedWidth * 0.75);
  assert.equal(POCKETS.length, 6);
  assert.equal(CUSHION_POLYGONS.length, 6);
  assert.equal(CUSHION_KNUCKLES.length, 12);
  assert.equal(DIAMONDS.length, 18);
  assert.equal(isRailGap('horizontal', 520), true);
  assert.equal(isRailGap('horizontal', 350), false);
});

test('физика вращения: накат (follow) > стоп-удар (stun) > оттяжка (draw) при прямом ударе', () => {
  const setup = () => [
    { id: 0, x: 380, y: 295, pocketed: false },
    { id: 1, x: 500, y: 295, pocketed: false }
  ];
  const follow = shot(setup(), 0, 58, { follow: 1 }).balls.find(b => b.id === 0);
  const stun = shot(setup(), 0, 58, { follow: 0 }).balls.find(b => b.id === 0);
  const draw = shot(setup(), 0, 58, { follow: -1 }).balls.find(b => b.id === 0);

  assert.ok(follow.x > stun.x + 80, `Накат (${follow.x}) должен уйти существенно дальше стопа (${stun.x})`);
  assert.ok(draw.x < stun.x - 100, `Оттяжка (${draw.x}) должна откатиться существенно назад от стопа (${stun.x})`);
  assert.ok(Math.abs(stun.x - 475.6) < 25, `Стоп-удар должен оставаться рядом с точкой удара (${stun.x})`);
});

test('боковой винт симметрично отклоняет отскок на всех 4 бортах', () => {
  const cases = [
    { name: 'top', x: 400, y: 200, angle: -Math.PI / 2, signCheck: (pos, neg) => pos.x > neg.x },
    { name: 'bottom', x: 400, y: 390, angle: Math.PI / 2, signCheck: (pos, neg) => pos.x < neg.x },
    { name: 'left', x: 220, y: 295, angle: Math.PI, signCheck: (pos, neg) => pos.y < neg.y },
    { name: 'right', x: 820, y: 295, angle: 0, signCheck: (pos, neg) => pos.y > neg.y }
  ];
  for (const c of cases) {
    const rightEng = shot(cue(c.x, c.y), c.angle, 65, { english: 1 }).balls[0];
    const leftEng = shot(cue(c.x, c.y), c.angle, 65, { english: -1 }).balls[0];
    assert.ok(c.signCheck(rightEng, leftEng), `Боковой винт на борту ${c.name} должен отклонять симметрично вправо`);
  }
});

test('удар по пустому столу отражается от длинного борта, подсказка рисует отскок битка', () => {
  const prediction = predictCuePath(cue(350, 250), -Math.PI / 2, { maxBounces: 1 });
  assert.equal(prediction.segments.length, 2);
  assert.equal(prediction.segments[0].kind, 'rail');
  assert.ok(prediction.segments[1].to.y > prediction.segments[1].from.y);
});

test('касание прицельного шара предсказывает путь самого битка, накат меняет угол после контакта', () => {
  const balls = [...cue(200, 245), { id: 2, x: 370, y: 257, pocketed: false }];
  const stun = predictCuePath(balls, 0, { power: 80, follow: 0 });
  const follow = predictCuePath(balls, 0, { power: 80, follow: 1 });
  assert.equal(stun.hit.id, 2);
  assert.ok(stun.objectPath);
  assert.ok(stun.ghost);
  assert.ok(stun.segments.length >= 2);
  assert.ok(stun.segments[1].to.y < stun.segments[1].from.y);
  assert.ok(follow.segments[1].to.x > stun.segments[1].to.x);
});

test('плавная интерполяция, 320 мс падение в лузу и ортонормированные 3D-матрицы вращения', () => {
  const frames = [{ t: 0, b: [[0, 100, 250], [3, 98, 92]] }, { t: 40, b: [[0, 140, 250]] }];
  const events = [{ type: 'pocket', t: 30, id: 3, pocket: 0, x: 94, y: 88 }];

  const mid = interpolateShotFrame(frames, events, 20);
  assert.equal(mid.balls.find(b => b.id === 0).x, 120);

  const sinking = interpolateShotFrame(frames, events, 190);
  assert.equal(sinking.balls.some(b => b.id === 3), false);
  assert.equal(sinking.pockets.length, 1);
  assert.ok(sinking.pockets[0].scale < 1);
  assert.equal(interpolateShotFrame(frames, events, 349).pockets.length, 1);
  assert.equal(interpolateShotFrame(frames, events, 350).pockets.length, 0);

  const rotations = createBallRotations();
  advanceBallRotations(rotations, [{ id: 0, x: 200, y: 295 }], [{ id: 0, x: 224, y: 307 }], BOARD.radius, 0.25);
  const m = rotations.get(0);
  assert.equal(m.length, 9);
  const r0 = m.slice(0, 3), r1 = m.slice(3, 6), r2 = m.slice(6, 9);
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  assert.ok(Math.abs(Math.hypot(...r0) - 1) < 1e-6);
  assert.ok(Math.abs(Math.hypot(...r1) - 1) < 1e-6);
  assert.ok(Math.abs(Math.hypot(...r2) - 1) < 1e-6);
  assert.ok(Math.abs(dot(r0, r1)) < 1e-6);
  assert.ok(Math.abs(dot(r0, r2)) < 1e-6);
  assert.ok(Math.abs(dot(r1, r2)) < 1e-6);
  const det = m[0] * (m[4] * m[8] - m[5] * m[7])
    - m[1] * (m[3] * m[8] - m[5] * m[6])
    + m[2] * (m[3] * m[7] - m[4] * m[6]);
  assert.ok(Math.abs(det - 1) < 1e-6);
});

test('firstHit определяется по времени первого касания независимо от порядка шаров в массиве', () => {
  const cueBall = { id: 0, x: 300, y: 295, pocketed: false };
  const nearTen = { id: 10, x: 350, y: 295, pocketed: false };
  const furtherTwo = { id: 2, x: 351.4, y: 295 + 16, pocketed: false };

  const orderA = simulateShot([cueBall, furtherTwo, nearTen], { angle: 0, power: 100, english: 0, follow: 0 });
  const orderB = simulateShot([cueBall, nearTen, furtherTwo], { angle: 0, power: 100, english: 0, follow: 0 });
  assert.equal(orderA.firstHit, 10);
  assert.equal(orderB.firstHit, 10);

  const nearTwo = { id: 2, x: 350, y: 295, pocketed: false };
  const furtherTen = { id: 10, x: 351.4, y: 295 - 16, pocketed: false };
  const swapA = simulateShot([cueBall, furtherTen, nearTwo], { angle: 0, power: 100, english: 0, follow: 0 });
  const swapB = simulateShot([cueBall, nearTwo, furtherTen], { angle: 0, power: 100, english: 0, follow: 0 });
  assert.equal(swapA.firstHit, 2);
  assert.equal(swapB.firstHit, 2);
});

test('сильный разбой: плотные кадры, все шары остаются в пределах стола', () => {
  const rack = newRack(() => 0.42);
  const result = shot(rack, 0, 100);
  assert.ok(result.events.some(e => e.type === 'cue'));
  assert.ok(result.events.some(e => e.type === 'ball'));
  assert.ok(result.frames.length > 100);
  assert.ok(result.balls.every(b => (
    Number.isFinite(b.x) && Number.isFinite(b.y)
    && (b.pocketed || (b.x >= BOARD.left && b.x <= BOARD.right && b.y >= BOARD.top && b.y <= BOARD.bottom))
  )));
});

test('звуковые WAV 44.1 кГц 16-бит моно включены и валидны', () => {
  for (const name of ['cue', 'ball', 'rail', 'pocket']) {
    const bytes = readFileSync(new URL(`../sounds/${name}.wav`, import.meta.url));
    assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
    assert.equal(bytes.toString('ascii', 8, 12), 'WAVE');
    assert.equal(bytes.readUInt16LE(22), 1);
    assert.equal(bytes.readUInt32LE(24), 44100);
    assert.equal(bytes.readUInt16LE(34), 16);
    assert.ok(bytes.length > 8000);
  }
});

test('PoolAudio уважает mute, громкость, debounce и тест звука', () => {
  const played = [];
  const prevFoundry = globalThis.foundry;
  globalThis.foundry = { audio: { AudioHelper: { play: o => played.push(o) } } };
  try {
    const audio = new PoolAudio({ enabled: true, sfxVolume: 0.5, uiVolume: 0.8, stereoEnabled: true });
    audio.playPhysicsEvent({ type: 'ball', t: 10, strength: 1, pan: 0.8 });
    audio.playPhysicsEvent({ type: 'ball', t: 20, strength: 1, pan: 0.8 }); // debounced (<28 ms)
    audio.playPhysicsEvent({ type: 'ball', t: 50, strength: 0.5, pan: 0.2 });
    assert.equal(played.length, 2);
    assert.ok(played[0].volume > played[1].volume);

    audio.playUI('test');
    assert.equal(played.length, 3);

    audio.configure({ enabled: false });
    audio.playPhysicsEvent({ type: 'cue', t: 100, strength: 1 });
    audio.playUI('test');
    assert.equal(played.length, 3);
  } finally {
    globalThis.foundry = prevFoundry;
  }
});

test('шар после соударения доигрывает остаток шага вне зависимости от порядка массива, контакт до борта', () => {
  const cueBall = { id: 0, x: BOARD.right - BOARD.radius * 3 - 4, y: 295, pocketed: false };
  const objNearRail = { id: 2, x: BOARD.right - BOARD.radius - 0.8, y: 295, pocketed: false };
  const a = shot([cueBall, objNearRail], 0, 100);
  const b = shot([objNearRail, cueBall], 0, 100);

  assert.deepEqual(a.balls.sort((x, y) => x.id - y.id), b.balls.sort((x, y) => x.id - y.id));
  const firstBallIdx = a.events.findIndex(e => e.type === 'ball');
  const firstObjRailIdx = a.events.findIndex(e => e.type === 'rail' && e.id === 2);
  assert.ok(firstBallIdx >= 0 && firstObjRailIdx > firstBallIdx);
  assert.ok(a.events[firstBallIdx].t <= a.events[firstObjRailIdx].t);
});
