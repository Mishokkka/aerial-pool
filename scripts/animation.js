import { POCKETS } from './table-geometry.js';

const POCKET_DROP_MS = 320;
const clamp01 = value => Math.max(0, Math.min(1, value));
const lerp = (from, to, alpha) => from + (to - from) * alpha;

export function interpolateShotFrame(frames, events, elapsed) {
  if (!frames?.length) return { balls: [], pockets: [] };
  const time = Math.max(0, elapsed);
  let lo = 0, hi = frames.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (frames[mid].t <= time) lo = mid;
    else hi = mid - 1;
  }
  const before = frames[lo], after = frames[Math.min(lo + 1, frames.length - 1)];
  const future = new Map(after.b.map(([id, x, y]) => [id, { x, y, t: after.t }]));
  const drops = new Map((events ?? []).filter(event => event.type === 'pocket').map(event => [event.id, event]));
  const balls = [];
  for (const [id, x, y] of before.b) {
    const drop = drops.get(id);
    if (drop && time >= drop.t) continue;
    const target = drop && drop.t <= after.t ? drop : future.get(id);
    const alpha = target && target.t > before.t ? clamp01((time - before.t) / (target.t - before.t)) : 0;
    balls.push({ id, x: target ? lerp(x, target.x, alpha) : x, y: target ? lerp(y, target.y, alpha) : y });
  }

  const pockets = [];
  for (const drop of drops.values()) {
    const progress = (time - drop.t) / POCKET_DROP_MS;
    const pocket = POCKETS[drop.pocket];
    if (!pocket || progress < 0 || progress >= 1) continue;
    const eased = 1 - (1 - progress) ** 2;
    pockets.push({
      id: drop.id, x: lerp(drop.x, pocket.x, eased), y: lerp(drop.y, pocket.y, eased),
      scale: lerp(1, 0.09, eased), alpha: 1 - clamp01((progress - 0.7) / 0.3),
      pocket: drop.pocket, progress
    });
  }
  return { balls, pockets };
}

const identity = () => [1, 0, 0, 0, 1, 0, 0, 0, 1];
const cross = (first, second) => [
  first[1] * second[2] - first[2] * second[1],
  first[2] * second[0] - first[0] * second[2],
  first[0] * second[1] - first[1] * second[0]
];
function unit(vector) {
  const magnitude = Math.hypot(...vector);
  return vector.map(component => component / magnitude);
}

export function createBallRotations() {
  return new Map();
}

/** Update row-major orientation matrices; cueSpin rotates around Z and cueSlide adds surface roll (spin). */
export function advanceBallRotations(rotations, prevBalls, nextBalls, radius, cueSpin = 0, cueSlide = null) {
  if (!Number.isFinite(radius) || radius <= 0) return rotations;
  const previous = new Map(prevBalls.filter(ball => !ball.pocketed).map(ball => [ball.id, ball]));
  for (const ball of nextBalls) {
    if (ball.pocketed) continue;
    const from = previous.get(ball.id);
    const matrix = rotations.get(ball.id) ?? identity();
    if (!rotations.has(ball.id)) rotations.set(ball.id, matrix);
    if (!from) continue;

    const extraX = ball.id === 0 && cueSlide && Number.isFinite(cueSlide.x) ? cueSlide.x : 0;
    const extraY = ball.id === 0 && cueSlide && Number.isFinite(cueSlide.y) ? cueSlide.y : 0;
    const rollX = (from.y - ball.y - extraY) / radius;
    const rollY = (ball.x - from.x + extraX) / radius;
    const rollZ = ball.id === 0 && Number.isFinite(cueSpin) ? cueSpin : 0;
    const angle = Math.hypot(rollX, rollY, rollZ);
    if (angle < 1e-10) continue;
    const axisX = rollX / angle, axisY = rollY / angle, axisZ = rollZ / angle;
    const cosine = Math.cos(angle), sine = Math.sin(angle), bias = 1 - cosine;
    const delta = [
      cosine + axisX * axisX * bias, axisX * axisY * bias - axisZ * sine, axisX * axisZ * bias + axisY * sine,
      axisY * axisX * bias + axisZ * sine, cosine + axisY * axisY * bias, axisY * axisZ * bias - axisX * sine,
      axisZ * axisX * bias - axisY * sine, axisZ * axisY * bias + axisX * sine, cosine + axisZ * axisZ * bias
    ];
    const updated = delta.map((_, index) => {
      const row = Math.floor(index / 3) * 3, column = index % 3;
      return delta[row] * matrix[column] + delta[row + 1] * matrix[column + 3] + delta[row + 2] * matrix[column + 6];
    });
    const first = unit(updated.slice(0, 3));
    const third = unit(cross(first, updated.slice(3, 6)));
    const second = cross(third, first);
    rotations.set(ball.id, [...first, ...second, ...third]);
  }
  return rotations;
}
