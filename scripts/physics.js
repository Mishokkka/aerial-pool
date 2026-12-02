import { BOARD, HEAD_STRING_X, HEAD_SPOT, FOOT_SPOT, POCKETS, CUSHION_SEGMENTS, CUSHION_KNUCKLES } from './table-geometry.js';

export {
  BOARD, HEAD_STRING_X, HEAD_SPOT, CENTER_SPOT, FOOT_SPOT, POCKETS,
  CUSHION_POLYGONS, CUSHION_SEGMENTS, CUSHION_KNUCKLES, DIAMONDS, isRailGap
} from './table-geometry.js';

const DT = 1 / 240;
const MAX_STEPS = 7200;
const FRAME_STRIDE = 4;
const SLIDE_ACCEL = 420;
const ROLL_ACCEL = 115;
const SHELF_ACCEL = 185;
const BALL_RESTITUTION = 0.95;
const SPIN_DECAY = Math.exp(-0.9 * DT);
const EPS = 1e-8;
const SKIN = 1e-5;
const RADIUS = BOARD.radius;
const DIAMETER = 2 * RADIUS;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const round = value => Math.round(value * 100) / 100;

export function shuffle(array, rand = Math.random) {
  const shuffled = [...array];
  for (let index = shuffled.length - 1; index > 0; index--) {
    const swap = Math.floor(rand() * (index + 1));
    [shuffled[index], shuffled[swap]] = [shuffled[swap], shuffled[index]];
  }
  return shuffled;
}

export function newRack(rand = Math.random) {
  const solids = shuffle([1, 2, 3, 4, 5, 6, 7], rand);
  const stripes = shuffle([9, 10, 11, 12, 13, 14, 15], rand);
  const solidCorner = solids.pop();
  const stripeCorner = stripes.pop();
  const corners = rand() < 0.5 ? [solidCorner, stripeCorner] : [stripeCorner, solidCorner];
  const remaining = shuffle([...solids, ...stripes], rand);
  const fixed = new Map([[4, 8], [10, corners[0]], [14, corners[1]]]);
  const span = DIAMETER + 0.35;
  const balls = [{ id: 0, ...HEAD_SPOT, pocketed: false }];
  let slot = 0;
  for (let row = 0; row < 5; row++) {
    for (let column = 0; column <= row; column++, slot++) {
      balls.push({
        id: fixed.get(slot) ?? remaining.pop(),
        x: FOOT_SPOT.x + row * span * Math.sqrt(3) / 2,
        y: FOOT_SPOT.y + (column - row / 2) * span,
        pocketed: false
      });
    }
  }
  return balls;
}

export function pocketAt(x, y) {
  return POCKETS.findIndex(pocket => Math.hypot(x - pocket.x, y - pocket.y) <= pocket.dropRadius);
}

function placementBounds(headOnly) {
  return {
    minX: BOARD.left + RADIUS, maxX: headOnly ? HEAD_STRING_X : BOARD.right - RADIUS,
    minY: BOARD.top + RADIUS, maxY: BOARD.bottom - RADIUS
  };
}

function placementObstacles(balls) {
  return [
    ...POCKETS.map(({ x, y, dropRadius }) => ({ x, y, clearance: dropRadius + RADIUS + 2 })),
    ...balls.filter(ball => ball.id !== 0 && !ball.pocketed).map(({ x, y }) => ({ x, y, clearance: DIAMETER + 0.8 }))
  ];
}

function freeSpot(bounds, obstacles, x, y) {
  return x >= bounds.minX && x <= bounds.maxX && y >= bounds.minY && y <= bounds.maxY
    && obstacles.every(obstacle => Math.hypot(x - obstacle.x, y - obstacle.y) >= obstacle.clearance - EPS);
}

export function canPlace(balls, x, y, { headOnly = false } = {}) {
  return Number.isFinite(x) && Number.isFinite(y)
    && freeSpot(placementBounds(headOnly), placementObstacles(balls), x, y);
}

export function clampCuePlacement(balls, x, y, { headOnly = false } = {}) {
  const bounds = placementBounds(headOnly);
  const { minX, maxX, minY, maxY } = bounds;
  const obstacles = placementObstacles(balls);
  const targetX = clamp(Number.isFinite(x) ? x : HEAD_SPOT.x, minX, maxX);
  const targetY = clamp(Number.isFinite(y) ? y : HEAD_SPOT.y, minY, maxY);
  if (freeSpot(bounds, obstacles, targetX, targetY)) return { x: targetX, y: targetY };

  let best = null;
  let bestDistance = Infinity;
  function candidate(px, py) {
    if (px < minX - EPS || px > maxX + EPS || py < minY - EPS || py > maxY + EPS) return;
    px = clamp(px, minX, maxX);
    py = clamp(py, minY, maxY);
    const distance = Math.hypot(px - targetX, py - targetY);
    if (distance < bestDistance && freeSpot(bounds, obstacles, px, py)) {
      best = { x: px, y: py };
      bestDistance = distance;
    }
  }

  for (const edgeX of [minX, maxX]) {
    candidate(edgeX, targetY);
    for (const edgeY of [minY, maxY]) candidate(edgeX, edgeY);
  }
  for (const edgeY of [minY, maxY]) candidate(targetX, edgeY);

  for (let index = 0; index < obstacles.length; index++) {
    const { x: cx, y: cy, clearance } = obstacles[index];
    const dx = targetX - cx, dy = targetY - cy;
    const distance = Math.hypot(dx, dy);
    if (distance > EPS) candidate(cx + clearance * dx / distance, cy + clearance * dy / distance);
    else {
      candidate(cx - clearance, cy);
      candidate(cx + clearance, cy);
      candidate(cx, cy - clearance);
      candidate(cx, cy + clearance);
    }

    for (const edgeX of [minX, maxX]) {
      const offset = Math.sqrt(clearance ** 2 - (edgeX - cx) ** 2);
      if (Number.isFinite(offset)) {
        candidate(edgeX, cy + offset);
        candidate(edgeX, cy - offset);
      }
    }
    for (const edgeY of [minY, maxY]) {
      const offset = Math.sqrt(clearance ** 2 - (edgeY - cy) ** 2);
      if (Number.isFinite(offset)) {
        candidate(cx + offset, edgeY);
        candidate(cx - offset, edgeY);
      }
    }
    for (const other of obstacles.slice(index + 1)) {
      const ox = other.x - cx, oy = other.y - cy;
      const separation = Math.hypot(ox, oy);
      if (separation < EPS || separation > clearance + other.clearance || separation < Math.abs(clearance - other.clearance)) continue;
      const along = (separation ** 2 + clearance ** 2 - other.clearance ** 2) / (2 * separation);
      const offset = Math.sqrt(Math.max(0, clearance ** 2 - along ** 2));
      const ux = ox / separation, uy = oy / separation;
      candidate(cx + ux * along - uy * offset, cy + uy * along + ux * offset);
      candidate(cx + ux * along + uy * offset, cy + uy * along - ux * offset);
    }
  }
  return best;
}

export function findCueSpot(balls, headOnly = false) {
  return clampCuePlacement(balls, HEAD_SPOT.x, HEAD_SPOT.y, { headOnly });
}

const faces = CUSHION_SEGMENTS.map(segment => {
  const dx = segment.x2 - segment.x1, dy = segment.y2 - segment.y1;
  const length = Math.hypot(dx, dy);
  return { ...segment, length, ux: dx / length, uy: dy / length };
});

function circleEntry(x, y, dx, dy, cx, cy, radius, includeTangent = false) {
  const ox = cx - x, oy = cy - y;
  const along = ox * dx + oy * dy;
  if (along <= EPS) return Infinity;
  const across = ox * dy - oy * dx;
  const discriminant = radius ** 2 - across ** 2;
  if (includeTangent ? discriminant < -EPS : discriminant <= EPS) return Infinity;
  const distance = along - Math.sqrt(Math.max(0, discriminant));
  return distance >= -EPS ? Math.max(0, distance) : Infinity;
}

function nearestBoundary(x, y, dx, dy, limit) {
  let best = null;
  let nearest = limit + EPS;
  for (let index = 0; index < POCKETS.length; index++) {
    const pocket = POCKETS[index];
    const distance = circleEntry(x, y, dx, dy, pocket.x, pocket.y, pocket.dropRadius, true);
    if (distance < nearest) {
      nearest = distance;
      best = { distance, kind: 'pocket', index };
    }
  }
  for (const face of faces) {
    const { x1, y1, nx, ny, length, ux, uy } = face;
    const approach = dx * nx + dy * ny;
    if (approach >= -EPS) continue;
    const signed = (x - x1) * nx + (y - y1) * ny;
    const distance = (RADIUS - signed) / approach;
    if (distance < -EPS || distance >= nearest) continue;
    const along = (x + dx * distance - x1) * ux + (y + dy * distance - y1) * uy;
    if (along < -EPS || along > length + EPS) continue;
    nearest = distance;
    best = { distance: Math.max(0, distance), kind: 'rail', nx, ny, faceKind: face.kind, cushionId: face.cushionId };
  }
  for (const knuckle of CUSHION_KNUCKLES) {
    const radius = RADIUS + knuckle.r;
    const distance = circleEntry(x, y, dx, dy, knuckle.x, knuckle.y, radius);
    if (distance >= nearest - EPS) continue;
    nearest = distance;
    best = {
      distance, kind: 'rail', faceKind: 'knuckle',
      nx: (x + dx * distance - knuckle.x) / radius,
      ny: (y + dy * distance - knuckle.y) / radius
    };
  }
  return best;
}

function trace(balls, from, dx, dy, limit, ignored) {
  let hit = pocketAt(from.x, from.y);
  if (hit !== -1) return { distance: 0, kind: 'pocket', index: hit };
  hit = nearestBoundary(from.x, from.y, dx, dy, limit) ?? { distance: limit, kind: 'end' };
  for (const ball of balls) {
    if (ball.pocketed || ignored.includes(ball.id)) continue;
    const distance = circleEntry(from.x, from.y, dx, dy, ball.x, ball.y, DIAMETER);
    if (distance < hit.distance) hit = { distance, kind: 'ball', ball };
  }
  return hit;
}

const alongRay = (from, dx, dy, distance) => ({ x: from.x + dx * distance, y: from.y + dy * distance });

function spinVector(english, follow) {
  const magnitude = Math.max(1, Math.hypot(english, follow));
  return { english: english / magnitude, follow: follow / magnitude };
}

export function predictCuePath(balls, angle, { power = 55, follow = 0, english = 0, maxBounces = 1 } = {}) {
  const result = { segments: [], hit: null, ghost: null, objectPath: null, cuePocketRisk: false };
  const cue = balls.find(ball => ball.id === 0 && !ball.pocketed);
  if (!cue || !Number.isFinite(angle)) return result;

  const spin = spinVector(clamp(english, -1, 1), clamp(follow, -1, 1));
  const guideLength = 220 + clamp(power, 5, 100) * 1.4;
  const tableDiagonal = Math.hypot(BOARD.width, BOARD.height);
  let from = { x: cue.x, y: cue.y };
  let dx = Math.cos(angle), dy = Math.sin(angle);
  const bounceLimit = maxBounces >= 1 ? 1 : 0;
  for (let bounce = 0; bounce <= bounceLimit; bounce++) {
    const contact = trace(balls, from, dx, dy, tableDiagonal, [0]);
    const to = alongRay(from, dx, dy, contact.distance);
    result.segments.push({ from, to, kind: contact.kind, phase: 'cue' });
    if (contact.kind === 'pocket') result.cuePocketRisk = true;
    if (contact.kind === 'ball') {
      const { id, x, y } = contact.ball;
      const nx = (x - to.x) / DIAMETER, ny = (y - to.y) / DIAMETER;
      const dot = dx * nx + dy * ny;
      result.hit = { id, x, y };
      result.ghost = to;
      const objectFrom = { x, y };
      const object = trace(balls, objectFrom, nx, ny, guideLength, [0, id]);
      result.objectPath = { from: objectFrom, to: alongRay(objectFrom, nx, ny, object.distance), kind: object.kind };

      const postX = dx - nx * dot + dx * spin.follow * dot * 0.55;
      const postY = dy - ny * dot + dy * spin.follow * dot * 0.55;
      const magnitude = Math.hypot(postX, postY);
      if (magnitude > EPS) {
        const px = postX / magnitude, py = postY / magnitude;
        const post = trace(balls, to, px, py, guideLength * Math.min(1, magnitude), [0, id]);
        result.segments.push({ from: to, to: alongRay(to, px, py, post.distance), kind: post.kind, phase: 'post' });
        result.cuePocketRisk = post.kind === 'pocket';
      }
      break;
    }
    if (contact.kind !== 'rail' || bounce === bounceLimit) break;

    const { nx, ny } = contact;
    const dot = dx * nx + dy * ny;
    const kick = spin.english * 0.22;
    dx += -2 * dot * nx + kick * ny;
    dy += -2 * dot * ny - kick * nx;
    const magnitude = Math.hypot(dx, dy);
    dx /= magnitude;
    dy /= magnitude;
    from = to;
  }
  return result;
}

function applyCloth(ball, dt = DT) {
  if (dt <= EPS) return;
  const slipX = ball.vx - ball.rx, slipY = ball.vy - ball.ry;
  const slip = Math.hypot(slipX, slipY);
  const change = SLIDE_ACCEL * dt;
  if (slip > 1.5 && slip > 3.5 * change) {
    const dvx = slipX * change / slip, dvy = slipY * change / slip;
    ball.vx -= dvx;
    ball.vy -= dvy;
    ball.rx += 2.5 * dvx;
    ball.ry += 2.5 * dvy;
  } else {
    const vx = (5 * ball.vx + 2 * ball.rx) / 7;
    const vy = (5 * ball.vy + 2 * ball.ry) / 7;
    const speed = Math.hypot(vx, vy);
    const rollTime = Math.max(0, dt - (slip > 1.5 ? slip / (3.5 * SLIDE_ACCEL) : 0));
    const factor = speed > EPS ? Math.max(0, speed - ROLL_ACCEL * rollTime) / speed : 0;
    ball.vx = ball.rx = vx * factor;
    ball.vy = ball.ry = vy * factor;
  }
  ball.wz *= Math.pow(SPIN_DECAY, dt / DT);
}

function shelfAt(ball) {
  return POCKETS.find(pocket => Math.hypot(pocket.x - ball.x, pocket.y - ball.y) < pocket.shelfRadius);
}

export function simulateShot(sourceBalls, shot) {
  const { angle, power, english, follow } = shot ?? {};
  if (!Number.isFinite(angle) || !Number.isFinite(power) || power < 5 || power > 100) {
    throw new Error('Недопустимые параметры удара');
  }
  if (!Number.isFinite(english) || Math.abs(english) > 1 || !Number.isFinite(follow) || Math.abs(follow) > 1) {
    throw new Error('Недопустимая подкрутка');
  }
  const balls = sourceBalls.map(({ id, x, y, pocketed }) => ({ id, x, y, vx: 0, vy: 0, rx: 0, ry: 0, wz: 0, pocketed: Boolean(pocketed) }));
  const cue = balls.find(ball => ball.id === 0 && !ball.pocketed);
  if (!cue) throw new Error('Биток не установлен');

  const speed = 85 + (power / 100) ** 1.55 * 1060;
  const spin = spinVector(english, follow);
  cue.vx = Math.cos(angle) * speed;
  cue.vy = Math.sin(angle) * speed;
  cue.rx = cue.vx * spin.follow * 1.65;
  cue.ry = cue.vy * spin.follow * 1.65;
  cue.wz = spin.english * speed * 0.95;

  let firstHit = null;
  let afterContactRail = false;
  let time = 0;
  const breakRails = new Set(), pocketed = [], events = [], frames = [];
  const deferredAdvances = new Map();
  const snapshot = () => ({
    t: Math.round(time * 1000),
    b: balls.filter(ball => !ball.pocketed).map(ball => [ball.id, round(ball.x), round(ball.y)])
  });
  function mark(type, at, strength, x, detail) {
    events.push({ type, t: Math.round(at * 1000), strength: round(clamp(strength, 0, 1)), pan: clamp((x - BOARD.left) / BOARD.bedWidth, 0, 1), ...detail });
  }
  function drop(ball, index, at) {
    mark('pocket', at, Math.hypot(ball.vx, ball.vy) / 650, ball.x, { id: ball.id, pocket: index, x: round(ball.x), y: round(ball.y) });
    ball.pocketed = true;
    ball.vx = ball.vy = ball.rx = ball.ry = ball.wz = 0;
    pocketed.push({ id: ball.id, pocket: index, time: at });
  }
  function bounce(ball, nx, ny, faceKind, at) {
    const vn = ball.vx * nx + ball.vy * ny;
    if (vn >= -EPS) return;
    const restitution = faceKind === 'rail' ? 0.82 : 0.72;
    const kickLimit = Math.abs(vn) * 0.85;
    const kick = clamp(ball.wz * 0.34, -kickLimit, kickLimit);
    ball.vx += -(1 + restitution) * vn * nx + kick * ny;
    ball.vy += -(1 + restitution) * vn * ny - kick * nx;
    ball.wz *= 0.48;
    const rollNormal = ball.rx * nx + ball.ry * ny;
    ball.rx -= (1 + restitution) * rollNormal * nx;
    ball.ry -= (1 + restitution) * rollNormal * ny;
    if (firstHit !== null) {
      afterContactRail = true;
      if (ball.id !== 0) breakRails.add(ball.id);
    }
    mark('rail', at, Math.abs(vn) / 750, ball.x, { id: ball.id, kind: faceKind });
  }
  function advance(ball, stepRemaining = DT) {
    if (stepRemaining <= EPS || ball.pocketed) return;
    const startTime = time - stepRemaining;
    const initialPocket = pocketAt(ball.x, ball.y);
    if (initialPocket !== -1) return drop(ball, initialPocket, startTime);

    applyCloth(ball, stepRemaining);
    const shelf = shelfAt(ball);
    if (shelf) {
      const dx = shelf.x - ball.x, dy = shelf.y - ball.y;
      const pull = SHELF_ACCEL * stepRemaining / Math.hypot(dx, dy);
      ball.vx += dx * pull;
      ball.vy += dy * pull;
    }

    let remaining = stepRemaining;
    for (let impact = 0; impact < 4 && remaining > EPS; impact++) {
      const speed = Math.hypot(ball.vx, ball.vy);
      if (speed < EPS) return;
      const dx = ball.vx / speed, dy = ball.vy / speed;
      const limit = speed * remaining;
      const hit = nearestBoundary(ball.x, ball.y, dx, dy, limit);

      let earliestBall = null;
      let earliestDist = hit ? hit.distance : limit + EPS;
      if (ball.id === 0 && firstHit === null) {
        // Before first impact, object balls are stationary; compute continuous TOI
        // so firstHit never depends on the order of balls in the array.
        for (const other of balls) {
          if (other.id === 0 || other.pocketed) continue;
          const ox = other.x - ball.x, oy = other.y - ball.y;
          let distance = Infinity;
          if (ox * ox + oy * oy <= DIAMETER ** 2 + EPS) {
            if (ox * dx + oy * dy > EPS) distance = 0;
          } else {
            distance = circleEntry(ball.x, ball.y, dx, dy, other.x, other.y, DIAMETER);
          }
          if (distance <= limit && distance < earliestDist) {
            earliestDist = distance;
            earliestBall = other;
          }
        }
      }

      if (earliestBall) {
        ball.x += dx * earliestDist;
        ball.y += dy * earliestDist;
        remaining -= earliestDist / speed;
        const at = time - remaining;
        const bx = earliestBall.x - ball.x, by = earliestBall.y - ball.y;
        const sep = Math.hypot(bx, by);
        const nx = sep > EPS ? bx / sep : dx;
        const ny = sep > EPS ? by / sep : dy;
        if (sep < DIAMETER) {
          ball.x -= (DIAMETER - sep) * nx;
          ball.y -= (DIAMETER - sep) * ny;
        }
        const relative = (earliestBall.vx - ball.vx) * nx + (earliestBall.vy - ball.vy) * ny;
        if (relative < -EPS) {
          firstHit = earliestBall.id;
          const impulse = -(1 + BALL_RESTITUTION) * relative / 2;
          ball.vx -= impulse * nx;
          ball.vy -= impulse * ny;
          earliestBall.vx += impulse * nx;
          earliestBall.vy += impulse * ny;
          ball.rx *= 0.94;
          ball.ry *= 0.94;
          mark('ball', at, Math.abs(relative) / 750, (ball.x + earliestBall.x) / 2, { a: ball.id, b: earliestBall.id });
          deferredAdvances.set(earliestBall, remaining);
        }
        continue;
      }

      if (!hit) {
        ball.x += ball.vx * remaining;
        ball.y += ball.vy * remaining;
        return;
      }
      const distance = Math.min(hit.distance, limit);
      ball.x += dx * distance;
      ball.y += dy * distance;
      remaining -= distance / speed;
      const at = time - remaining;
      if (hit.kind === 'pocket') return drop(ball, hit.index, at);
      bounce(ball, hit.nx, hit.ny, hit.faceKind, at);
      ball.x += hit.nx * SKIN;
      ball.y += hit.ny * SKIN;
    }
  }
  function settleAgainstCushions(ball) {
    const limit = BOARD.pocketShelfRadius;
    if (ball.x < BOARD.left - limit || ball.x > BOARD.right + limit || ball.y < BOARD.top - limit || ball.y > BOARD.bottom + limit) {
      ball.x = clamp(ball.x, BOARD.left + RADIUS, BOARD.right - RADIUS);
      ball.y = clamp(ball.y, BOARD.top + RADIUS, BOARD.bottom - RADIUS);
      ball.vx = ball.vy = ball.rx = ball.ry = ball.wz = 0;
      return;
    }

    for (const face of faces) {
      const dx = ball.x - face.x1, dy = ball.y - face.y1;
      const signed = dx * face.nx + dy * face.ny;
      if (signed >= RADIUS - EPS || signed < -RADIUS) continue;
      const along = dx * face.ux + dy * face.uy;
      if (along < 0 || along > face.length) continue;
      ball.x += (RADIUS - signed) * face.nx;
      ball.y += (RADIUS - signed) * face.ny;
      bounce(ball, face.nx, face.ny, face.kind, time);
    }
    for (const knuckle of CUSHION_KNUCKLES) {
      const dx = ball.x - knuckle.x, dy = ball.y - knuckle.y;
      const distance = Math.hypot(dx, dy), radius = RADIUS + knuckle.r;
      if (distance >= radius - EPS || distance <= EPS) continue;
      const nx = dx / distance, ny = dy / distance;
      ball.x = knuckle.x + nx * radius;
      ball.y = knuckle.y + ny * radius;
      bounce(ball, nx, ny, 'knuckle', time);
    }
  }
  function collideBalls() {
    for (let index = 0; index < balls.length; index++) {
      const first = balls[index];
      if (first.pocketed) continue;
      for (let next = index + 1; next < balls.length; next++) {
        const second = balls[next];
        if (second.pocketed) continue;
        const dx = second.x - first.x, dy = second.y - first.y;
        const squared = dx * dx + dy * dy;
        if (squared > DIAMETER ** 2) continue;
        const distance = Math.sqrt(squared);
        const nx = distance > EPS ? dx / distance : 1;
        const ny = distance > EPS ? dy / distance : 0;
        const correction = (DIAMETER - distance) / 2;
        first.x -= correction * nx;
        first.y -= correction * ny;
        second.x += correction * nx;
        second.y += correction * ny;

        const relative = (second.vx - first.vx) * nx + (second.vy - first.vy) * ny;
        if (relative >= -EPS) continue;
        if (firstHit === null && (first.id === 0 || second.id === 0)) firstHit = first.id === 0 ? second.id : first.id;
        const impulse = -(1 + BALL_RESTITUTION) * relative / 2;
        first.vx -= impulse * nx;
        first.vy -= impulse * ny;
        second.vx += impulse * nx;
        second.vy += impulse * ny;
        first.rx *= 0.94;
        first.ry *= 0.94;
        second.rx *= 0.94;
        second.ry *= 0.94;
        mark('ball', time, Math.abs(relative) / 750, (first.x + second.x) / 2, { a: first.id, b: second.id });
      }
    }
  }

  mark('cue', 0, power / 100, cue.x, { id: cue.id });
  frames.push(snapshot());
  for (let step = 1; step <= MAX_STEPS; step++) {
    time = step * DT;
    deferredAdvances.clear();
    for (const ball of balls) {
      if (!ball.pocketed && !deferredAdvances.has(ball)) advance(ball);
    }
    for (const [struck, remaining] of deferredAdvances) {
      if (!struck.pocketed) advance(struck, remaining);
    }
    for (let iteration = 0; iteration < 2; iteration++) {
      collideBalls();
      for (const ball of balls) {
        if (ball.pocketed) continue;
        const index = pocketAt(ball.x, ball.y);
        if (index !== -1) drop(ball, index, time);
        else settleAgainstCushions(ball);
      }
    }
    if (step % FRAME_STRIDE === 0) frames.push(snapshot());
    if (balls.every(ball => ball.pocketed || (
      Math.hypot(ball.vx, ball.vy) < 1.2 && Math.hypot(ball.rx, ball.ry) < 1.8 && Math.abs(ball.wz) < 3 && !shelfAt(ball)
    ))) break;
  }
  const last = snapshot();
  if (frames.at(-1).t !== last.t) frames.push(last);
  return {
    balls: balls.map(({ id, x, y, pocketed }) => ({ id, x, y, pocketed })),
    pocketed: pocketed.sort((first, second) => first.time - second.time).map(({ id, pocket }) => ({ id, pocket })),
    firstHit, afterContactRail, breakRails: breakRails.size,
    frames, events: events.sort((first, second) => first.t - second.t), duration: last.t
  };
}
