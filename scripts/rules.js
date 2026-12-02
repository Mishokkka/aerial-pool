import { BOARD, FOOT_SPOT, canPlace, clampCuePlacement, findCueSpot, newRack } from './physics.js';

export function ballGroup(id) {
  if (id >= 1 && id <= 7) return 'solids';
  if (id >= 9 && id <= 15) return 'stripes';
  return null;
}

function record(table, kind, title, detail) {
  table.lastEvent = { kind, title, detail };
  table.lastMessage = `${title} ${detail}`.trim();
  table.history = [table.lastMessage, ...(table.history ?? [])].slice(0, 12);
  return table;
}

export function createTable(id, title, ownerId, { mode = 'match' } = {}) {
  if (mode !== 'match' && mode !== 'practice') throw new Error('Неизвестный режим игры');
  const now = Date.now();
  const table = {
    id, title, mode, seats: [ownerId, null], status: 'waiting',
    shooter: 0, groups: [null, null], scores: [0, 0], breaker: 0,
    ballInHand: false, placement: null, breakShot: true,
    shotCount: 0, winner: null, lastEvent: null, lastMessage: 'Ожидание второго игрока',
    history: [], created: now, updated: now
  };
  if (mode === 'practice') return { ...beginMatch(table), lastEvent: null };
  return { ...table, balls: newRack() };
}

export function beginMatch(table) {
  const [first, second] = table.seats;
  const practice = table.mode === 'practice';
  if (practice ? !first : !first || !second || first === second) {
    throw new Error(practice ? 'Для тренировки нужен игрок' : 'Для начала нужны два разных игрока');
  }
  const previousBreaker = table.breaker ?? 0;
  const isRematch = table.shotCount > 0 || table.status === 'finished';
  const breaker = practice ? 0 : isRematch ? 1 - previousBreaker : previousBreaker;
  const result = {
    ...table, mode: practice ? 'practice' : 'match', status: 'playing', shooter: breaker, breaker,
    scores: [...(table.scores ?? [0, 0])], groups: [null, null], balls: newRack(),
    ballInHand: true, placement: practice ? 'anywhere' : 'head', breakShot: true,
    shotCount: 0, winner: null, history: [], updated: Date.now()
  };
  return record(result, 'break', 'Разбой.', practice ? 'Поставьте биток в любом месте стола.' : 'Поставьте биток за линией дома.');
}

export function legalTargetIds(table) {
  if (table.status !== 'playing') return [];
  const objects = table.balls.filter(ball => ball.id > 0 && ball.id <= 15 && !ball.pocketed);
  const sortedIds = balls => balls.map(ball => ball.id).sort((first, second) => first - second);
  if (table.mode === 'practice') return sortedIds(objects);
  const group = table.groups[table.shooter];
  if (!group) {
    const grouped = objects.filter(ball => ballGroup(ball.id));
    if (grouped.length) return sortedIds(grouped);
    return objects.some(ball => ball.id === 8) ? [8] : [];
  }
  const remaining = objects.filter(ball => ballGroup(ball.id) === group);
  if (remaining.length) return sortedIds(remaining);
  return objects.some(ball => ball.id === 8) ? [8] : [];
}

export const validCalledBalls = legalTargetIds;

export function validateShot(table, playerId, shot) {
  if (table.status !== 'playing') throw new Error('Партия не началась');
  if (!playerId || table.seats[table.shooter] !== playerId) throw new Error('Сейчас не ваш ход');
  const cue = table.balls?.find?.(ball => ball.id === 0);
  if (!cue || cue.pocketed) throw new Error('Биток не установлен');
  if (table.ballInHand && table.placement === 'head' && !canPlace(table.balls, cue.x, cue.y, { headOnly: true })) {
    throw new Error('Сначала установите биток в зоне дома');
  }
  const { angle, power, english, follow } = shot ?? {};
  if (!Number.isFinite(angle) || !Number.isFinite(power) || power < 5 || power > 100) {
    throw new Error('Неверная сила или направление удара');
  }
  if (!Number.isFinite(english) || Math.abs(english) > 1 || !Number.isFinite(follow) || Math.abs(follow) > 1) {
    throw new Error('Неверная подкрутка');
  }
}

export function setCuePosition(table, x, y) {
  if (table.status !== 'playing' || !(table.ballInHand || table.mode === 'practice')) {
    throw new Error('Сейчас нельзя двигать биток');
  }
  if (!canPlace(table.balls, x, y, { headOnly: table.placement === 'head' })) {
    throw new Error('Здесь нельзя установить биток');
  }
  const balls = table.balls.map(ball => ball.id === 0 ? { ...ball, x, y, pocketed: false } : ball);
  return { ...table, balls, updated: Date.now() };
}

function respotEight(balls) {
  const eight = balls.find(ball => ball.id === 8);
  if (!eight) return;
  const blockers = balls.filter(ball => ball !== eight).map(ball => ball.id === 0 ? { ...ball, id: -1 } : ball);
  const { x, y } = FOOT_SPOT;
  for (const [direction, end] of [[1, BOARD.right - BOARD.radius], [-1, BOARD.left + BOARD.radius]]) {
    for (let spotX = x; direction * (end - spotX) >= 0; spotX += direction) {
      if (canPlace(blockers, spotX, y)) {
        Object.assign(eight, { x: spotX, y, pocketed: false });
        return;
      }
    }
  }
  const spot = clampCuePlacement(blockers, x, y);
  if (spot) Object.assign(eight, spot, { pocketed: false });
}

function respotCue(table, headOnly = false) {
  const cue = table.balls.find(ball => ball.id === 0);
  const spot = findCueSpot(table.balls, headOnly);
  if (cue && spot) Object.assign(cue, spot, { pocketed: false });
}

function resolvePractice(result, scratch, madeBalls) {
  result.shooter = 0;
  result.ballInHand = true;
  result.placement = 'anywhere';
  if (scratch) respotCue(result);
  if (!result.balls.some(ball => ball.id > 0 && !ball.pocketed)) {
    result.status = 'finished';
    return record(result, 'practice-complete', 'Стол очищен!', 'Все 15 шаров забиты. Можно выставить новую пирамиду.');
  }
  if (scratch) return record(result, 'foul', 'Биток в лузе.', 'Поставьте биток в любом месте стола.');
  if (madeBalls.length) return record(result, 'pot', 'Удачный удар!', `Шары в лузах: ${madeBalls.map(ball => ball.id).join(', ')}.`);
  return record(result, 'miss', 'Тренировка продолжается.', 'Готовьтесь к следующему удару.');
}

export function resolveShot(table, physics) {
  if (table.status !== 'playing') throw new Error('Партия не началась');
  const result = {
    ...table, balls: physics.balls.map(ball => ({ ...ball })), groups: [...table.groups],
    scores: [...(table.scores ?? [0, 0])], updated: Date.now(), shotCount: table.shotCount + 1, breakShot: false
  };
  const scratch = physics.pocketed.some(ball => ball.id === 0);
  const madeBalls = physics.pocketed.filter(ball => ball.id > 0);
  if (table.mode === 'practice') return resolvePractice(result, scratch, madeBalls);

  const striker = table.shooter;
  const opponent = 1 - striker;
  const group = table.groups[striker];
  const eightPotted = madeBalls.some(ball => ball.id === 8);
  const isBreak = table.breakShot;
  const breakObjectPots = isBreak ? madeBalls.filter(ball => ball.id !== 8) : madeBalls;
  const targets = isBreak ? [] : legalTargetIds(table);
  let foul = null;
  if (scratch) foul = 'Биток в лузе';
  else if (physics.firstHit == null) foul = 'Нет касания прицельного шара';
  else if (isBreak && !breakObjectPots.length && physics.breakRails < 4) foul = 'Недостаточно шаров коснулось бортов при разбое';
  else if (!isBreak && !targets.includes(physics.firstHit)) foul = 'Первым задет недопустимый шар';
  else if (!isBreak && !madeBalls.length && !physics.afterContactRail) foul = 'После контакта ни один шар не дошёл до борта';

  if (!isBreak && eightPotted) {
    if (!foul && !targets.includes(8)) foul = 'Восьмёрка забита до завершения своей группы';
    result.status = 'finished';
    result.winner = foul ? opponent : striker;
    result.scores[result.winner]++;
    result.ballInHand = false;
    result.placement = null;
    if (scratch) respotCue(result);
    return record(result, foul ? 'loss' : 'win', foul ? 'Восьмёрка забита с нарушением. Победа соперника!' : 'Восьмёрка забита! Победа!', foul ? `Фол: ${foul}.` : '');
  }

  let detail = '';
  if (isBreak && eightPotted) {
    respotEight(result.balls);
    detail = 'Восьмёрка на разбое выставлена обратно. ';
  }
  const ownPots = isBreak ? breakObjectPots : madeBalls.filter(ball => {
    const pottedGroup = ballGroup(ball.id);
    return pottedGroup && (!group || pottedGroup === group);
  });
  const keepTurn = !foul && ownPots.length > 0;
  let assignedGroups = false;
  if (keepTurn && !isBreak && !group) {
    const assigned = ballGroup(ownPots[0].id);
    result.groups[striker] = assigned;
    result.groups[opponent] = assigned === 'solids' ? 'stripes' : 'solids';
    detail += `Группы определены: ${assigned === 'solids' ? 'цельные против полосатых' : 'полосатые против цельных'}. `;
    assignedGroups = true;
  }
  result.shooter = keepTurn ? striker : opponent;
  result.ballInHand = Boolean(foul);
  result.placement = foul ? (isBreak ? 'head' : 'anywhere') : null;
  if (scratch) respotCue(result, isBreak);

  if (foul) return record(result, 'foul', `Фол: ${foul}.`, `${detail}Ход переходит сопернику.`);
  if (keepTurn) return record(result, assignedGroups ? 'groups' : 'pot', 'Удачный удар.', `${detail}Игрок продолжает.`);
  return record(result, 'miss', 'Ход переходит сопернику.', detail.trim());
}

export function reRackPractice(table) {
  if (table.mode !== 'practice') throw new Error('Новая пирамида доступна только в режиме тренировки');
  return beginMatch(table);
}
