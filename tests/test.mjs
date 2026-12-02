import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BOARD, HEAD_STRING_X, HEAD_SPOT, FOOT_SPOT, POCKETS,
  newRack, canPlace, clampCuePlacement, simulateShot, findCueSpot
} from '../scripts/physics.js';
import {
  createTable, beginMatch, legalTargetIds, validCalledBalls,
  resolveShot, ballGroup, setCuePosition, validateShot, reRackPractice
} from '../scripts/rules.js';

const start = () => beginMatch({ ...createTable('table', 'Тест', 'playerA'), seats: ['playerA', 'playerB'] });
const pocket = (table, ids) => {
  table.balls.forEach(b => { if (ids.includes(b.id)) b.pocketed = true; });
  return table;
};
const simplePhysics = (table, opts = {}) => ({
  balls: table.balls.map(b => ({
    ...b,
    pocketed: (opts.potted ?? []).some(p => p.id === b.id) ? true : b.pocketed
  })),
  pocketed: opts.potted ?? [],
  firstHit: 'firstHit' in opts ? opts.firstHit : 1,
  afterContactRail: opts.rail ?? true,
  breakRails: opts.breakRails ?? 4,
  frames: [],
  duration: 0
});

test('Пирамида содержит 16 уникальных шаров, восьмёрка в центре, разные группы в углах', () => {
  for (let k = 0; k < 20; k++) {
    const balls = newRack();
    assert.equal(balls.length, 16);
    assert.deepEqual(balls.map(b => b.id).sort((a, b) => a - b), Array.from({ length: 16 }, (_, i) => i));
    const cue = balls.find(b => b.id === 0);
    assert.equal(cue.x, HEAD_SPOT.x);
    assert.equal(cue.y, HEAD_SPOT.y);

    const span = 2 * BOARD.radius + 0.35;
    const eight = balls.find(b => b.id === 8);
    assert.ok(Math.abs(eight.x - (FOOT_SPOT.x + 2 * span * Math.sqrt(3) / 2)) < 0.05);

    const back = balls.filter(b => b.id !== 0 && b.x > FOOT_SPOT.x + 3.5 * span * Math.sqrt(3) / 2);
    assert.equal(back.length, 5);
    assert.notEqual(ballGroup(back[0].id), ballGroup(back[4].id));
    for (let i = 0; i < balls.length; i++) {
      for (let j = i + 1; j < balls.length; j++) {
        assert.ok(Math.hypot(balls[i].x - balls[j].x, balls[i].y - balls[j].y) > BOARD.radius * 2 - 0.1);
      }
    }
  }
});

test('биток нельзя ставить вне стола, в занятый шар и за линию дома во время разбоя', () => {
  const t = start();
  assert.ok(canPlace(t.balls, HEAD_SPOT.x, HEAD_SPOT.y, { headOnly: true }));
  assert.equal(canPlace(t.balls, HEAD_STRING_X + 20, HEAD_SPOT.y, { headOnly: true }), false);
  assert.equal(canPlace(t.balls, 5, 5), false);
  assert.equal(canPlace(t.balls, FOOT_SPOT.x, FOOT_SPOT.y), false);
  assert.throws(() => setCuePosition(t, FOOT_SPOT.x, FOOT_SPOT.y), /нельзя/);
  assert.equal(setCuePosition(t, HEAD_SPOT.x - 10, HEAD_SPOT.y + 15).balls.find(b => b.id === 0).x, HEAD_SPOT.x - 10);
  const spot = findCueSpot(t.balls, true);
  assert.ok(canPlace(t.balls, spot.x, spot.y, { headOnly: true }));
  const clamped = clampCuePlacement(t.balls, 900, 295, { headOnly: true });
  assert.ok(clamped && clamped.x <= HEAD_STRING_X);
});

test('обычный разбой с забитым шаром сохраняет открытый стол и ход', () => {
  const t = start();
  const after = resolveShot(t, simplePhysics(t, { firstHit: 1, potted: [{ id: 2, pocket: 0 }] }));
  assert.equal(after.breakShot, false);
  assert.equal(after.shooter, 0);
  assert.deepEqual(after.groups, [null, null]);
});

test('неправильный разбой даёт сопернику биток в доме', () => {
  const t = start();
  const after = resolveShot(t, simplePhysics(t, { potted: [], breakRails: 3 }));
  assert.equal(after.shooter, 1);
  assert.equal(after.ballInHand, true);
  assert.equal(after.placement, 'head');
});

test('восьмёрка на разбое возвращается на свободное место или на FOOT_SPOT; одна 8-ка без 4 бортов считается фолом', () => {
  const t = start();
  const legal = resolveShot(t, simplePhysics(t, { potted: [{ id: 8, pocket: 2 }], breakRails: 4 }));
  const eight = legal.balls.find(b => b.id === 8);
  assert.equal(eight.pocketed, false);
  assert.ok(
    legal.balls.filter(b => b !== eight && !b.pocketed).every(b => Math.hypot(b.x - eight.x, b.y - eight.y) >= 2 * BOARD.radius - 1e-6),
    'Выставленная восьмёрка не должна перекрывать другие шары пирамиды'
  );
  assert.equal(legal.status, 'playing');
  assert.equal(legal.shooter, 1);
  assert.equal(legal.ballInHand, false);

  const foul = resolveShot(t, simplePhysics(t, { potted: [{ id: 8, pocket: 2 }], breakRails: 3 }));
  assert.equal(foul.balls.find(b => b.id === 8).pocketed, false);
  assert.equal(foul.shooter, 1);
  assert.equal(foul.ballInHand, true);
  assert.equal(foul.placement, 'head');

  // Clear FOOT_SPOT fixture: respot must land exactly on FOOT_SPOT.
  const clearTable = start();
  pocket(clearTable, [1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15]);
  const clearAfter = resolveShot(clearTable, simplePhysics(clearTable, { potted: [{ id: 8, pocket: 2 }], breakRails: 4 }));
  const clearEight = clearAfter.balls.find(b => b.id === 8);
  assert.equal(clearEight.pocketed, false);
  assert.equal(clearEight.x, FOOT_SPOT.x);
  assert.equal(clearEight.y, FOOT_SPOT.y);
});

test('на открытом столе восьмёрка становится легальной целью, когда не осталось шаров ни одной группы', () => {
  let t = start();
  t.breakShot = false;
  assert.ok(!legalTargetIds(t).includes(8));
  t = pocket(t, [1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15]);
  assert.deepEqual(legalTargetIds(t), [8]);
  const won = resolveShot(t, simplePhysics(t, { firstHit: 8, potted: [{ id: 8, pocket: 0 }] }));
  assert.equal(won.status, 'finished');
  assert.equal(won.winner, 0);
  assert.equal(won.lastEvent.kind, 'win');
});

test('первый забитый шар после разбоя определяет группы и помечает событие groups', () => {
  let t = start();
  t.breakShot = false;
  assert.equal(validCalledBalls(t).length, 14);
  t = resolveShot(t, simplePhysics(t, { firstHit: 10, potted: [{ id: 10, pocket: 4 }] }));
  assert.deepEqual(t.groups, ['stripes', 'solids']);
  assert.equal(t.shooter, 0);
  assert.equal(t.lastEvent.kind, 'groups');
  assert.ok(legalTargetIds(t).every(id => id > 8));
});

test('попадание в любую лузу сохраняет ход; при смешанном забитии важен первый шар', () => {
  let t = start();
  t.breakShot = false;
  t = resolveShot(t, simplePhysics(t, { potted: [{ id: 4, pocket: 4 }, { id: 10, pocket: 2 }] }));
  assert.equal(t.shooter, 0);
  assert.deepEqual(t.groups, ['solids', 'stripes']);
});

test('первый контакт с чужим шаром приводит к фолу', () => {
  let t = start();
  t.breakShot = false;
  t.groups = ['solids', 'stripes'];
  const after = resolveShot(t, simplePhysics(t, { firstHit: 10 }));
  assert.equal(after.shooter, 1);
  assert.equal(after.ballInHand, true);
  assert.equal(after.placement, 'anywhere');
  assert.equal(after.lastEvent.kind, 'foul');
});

test('фол если после касания шара нет борта и падения в лузу', () => {
  let t = start();
  t.breakShot = false;
  t.groups = ['solids', 'stripes'];
  const after = resolveShot(t, simplePhysics(t, { rail: false }));
  assert.equal(after.ballInHand, true);
});

test('попадание битка в лузу даёт сопернику биток с руки', () => {
  let t = start();
  t.breakShot = false;
  t.groups = ['solids', 'stripes'];
  const after = resolveShot(t, simplePhysics(t, { potted: [{ id: 0, pocket: 0 }] }));
  assert.equal(after.shooter, 1);
  assert.equal(after.ballInHand, true);
  assert.equal(after.balls.find(b => b.id === 0).pocketed, false);
});

test('ранняя восьмёрка проигрывает (loss), законная выигрывает (win), счёт растёт и реванш меняет разбойника', () => {
  let t = start();
  t.breakShot = false;
  t.groups = ['solids', 'stripes'];
  const early = resolveShot(t, simplePhysics(t, { firstHit: 8, potted: [{ id: 8, pocket: 1 }] }));
  assert.equal(early.status, 'finished');
  assert.equal(early.winner, 1);
  assert.equal(early.lastEvent.kind, 'loss');
  assert.deepEqual(early.scores, [0, 1]);

  t = pocket(t, [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(legalTargetIds(t), [8]);
  const won = resolveShot(t, simplePhysics(t, { firstHit: 8, potted: [{ id: 8, pocket: 1 }] }));
  assert.equal(won.status, 'finished');
  assert.equal(won.winner, 0);
  assert.equal(won.lastEvent.kind, 'win');
  assert.deepEqual(won.scores, [1, 0]);

  const rematch = beginMatch(won);
  assert.equal(rematch.status, 'playing');
  assert.equal(rematch.breaker, 1);
  assert.equal(rematch.shooter, 1);
  assert.deepEqual(rematch.scores, [1, 0]);
});

test('режим одиночной тренировки: старт без соперника, перестановка битка, фол не завершает игру, пересборка пирамиды', () => {
  let t = createTable('practice1', 'Тренировка', 'solo', { mode: 'practice' });
  assert.equal(t.status, 'playing');
  assert.equal(t.mode, 'practice');
  assert.equal(t.ballInHand, true);
  assert.equal(t.placement, 'anywhere');
  assert.equal(legalTargetIds(t).length, 15);

  t = setCuePosition(t, 600, 200);
  assert.equal(t.balls.find(b => b.id === 0).x, 600);

  t = resolveShot(t, simplePhysics(t, { firstHit: null, potted: [{ id: 0, pocket: 0 }, { id: 8, pocket: 1 }] }));
  assert.equal(t.status, 'playing');
  assert.equal(t.shooter, 0);
  assert.equal(t.ballInHand, true);
  assert.equal(t.balls.find(b => b.id === 0).pocketed, false);

  t = pocket(t, Array.from({ length: 15 }, (_, i) => i + 1));
  const cleared = resolveShot(t, simplePhysics(t, { firstHit: 15, potted: [] }));
  assert.equal(cleared.status, 'finished');
  assert.equal(cleared.lastEvent.kind, 'practice-complete');

  const reracked = reRackPractice(cleared);
  assert.equal(reracked.status, 'playing');
  assert.equal(reracked.balls.filter(b => !b.pocketed).length, 16);
});

test('недопустимые команды удара отклоняются', () => {
  const t = start();
  assert.throws(() => validateShot(t, 'playerB', { angle: 0, power: 50, english: 0, follow: 0 }), /не ваш ход/);
  assert.throws(() => validateShot(t, 'playerA', { angle: 0, power: 200, english: 0, follow: 0 }), /Неверная сила/);
  assert.throws(() => validateShot(t, 'playerA', { angle: 0, power: 2, english: 0, follow: 0 }), /Неверная сила/);
  assert.doesNotThrow(() => validateShot(t, 'playerA', { angle: 0, power: 5, english: 0, follow: 0 }));

  // Foul break without scratch sets ballInHand + placement: 'head'; cue outside head zone must be rejected until placed.
  const foulBreak = resolveShot(t, simplePhysics(t, { potted: [], breakRails: 2 }));
  foulBreak.balls.find(b => b.id === 0).x = HEAD_STRING_X + 120;
  assert.throws(() => validateShot(foulBreak, 'playerB', { angle: 0, power: 50, english: 0, follow: 0 }), /зоне дома/);
  const placed = setCuePosition(foulBreak, HEAD_SPOT.x, HEAD_SPOT.y);
  assert.doesNotThrow(() => validateShot(placed, 'playerB', { angle: 0, power: 50, english: 0, follow: 0 }));

  // Normal foul (placement: 'anywhere') allows shooting even if cue came to rest close to an object ball.
  const normalFoul = { ...foulBreak, placement: 'anywhere' };
  const cue = normalFoul.balls.find(b => b.id === 0);
  const obj = normalFoul.balls.find(b => b.id === 1 && !b.pocketed);
  cue.x = obj.x - (BOARD.radius * 2 + 0.1);
  cue.y = obj.y;
  assert.doesNotThrow(() => validateShot(normalFoul, 'playerB', { angle: 0, power: 40, english: 0, follow: 0 }));
});

test('физика: плотный удар по пирамиде, шаровые координаты и кадры корректны', () => {
  const t = start();
  const p = simulateShot(t.balls, { angle: 0, power: 100, english: 0, follow: 0 });
  assert.ok(p.firstHit > 0 && p.firstHit < 16);
  assert.ok(p.frames.length >= 20);
  assert.ok(p.duration > 0 && p.duration <= 30000);
  assert.deepEqual(p.balls.map(b => b.id).sort((a, b) => a - b), Array.from({ length: 16 }, (_, i) => i));
  assert.ok(p.balls.filter(b => !b.pocketed).every(b => (
    Number.isFinite(b.x) && Number.isFinite(b.y)
    && b.x >= BOARD.left && b.x <= BOARD.right && b.y >= BOARD.top && b.y <= BOARD.bottom
  )));
  assert.ok(p.balls.filter(b => b.id !== 0).some(b => Math.abs(b.x - t.balls.find(v => v.id === b.id).x) > 2));
});

test('физика попадает в лузу при направленном ударе', () => {
  const balls = [{ id: 0, x: 145, y: 135, pocketed: false }, { id: 1, x: 400, y: 295, pocketed: false }];
  const aim = Math.atan2(POCKETS[0].y - balls[0].y, POCKETS[0].x - balls[0].x);
  const p = simulateShot(balls, { angle: aim, power: 70, english: 0, follow: 0 });
  assert.ok(p.pocketed.length > 0, 'Ожидается хотя бы один забитый шар');
});
