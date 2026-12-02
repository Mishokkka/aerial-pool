import {
  BOARD, POCKETS, CUSHION_POLYGONS, CUSHION_KNUCKLES, DIAMONDS,
  HEAD_STRING_X, HEAD_SPOT, CENTER_SPOT, FOOT_SPOT
} from './table-geometry.js';
import { predictCuePath, canPlace } from './physics.js';

export const FELT_THEMES = Object.freeze({
  emerald: {
    label: 'Классика', swatch: '#176447', felt: ['#277e5c', '#176346', '#104732'],
    face: '#1b6147', bevel: '#3c9b73', shadow: '#0a3327', line: '#d9f6e5'
  },
  tournament: {
    label: 'Турнирный синий', swatch: '#176b9b', felt: ['#2b8ab6', '#176d9c', '#103c62'],
    face: '#1c6b96', bevel: '#4aa4cc', shadow: '#0a2b47', line: '#e1f3ff'
  },
  burgundy: {
    label: 'Бордовый клуб', swatch: '#792b41', felt: ['#a04356', '#79293d', '#4e172b'],
    face: '#782c40', bevel: '#b46770', shadow: '#39111c', line: '#f9e3e5'
  },
  slate: {
    label: 'Графитовый', swatch: '#375e64', felt: ['#4c747a', '#365e64', '#223a43'],
    face: '#365a60', bevel: '#679099', shadow: '#182b33', line: '#e1f4f3'
  }
});

const solids = ['#eac022', '#2352bb', '#c92531', '#663286', '#ed7b25', '#22774d', '#7e253d'];
export const BALL_COLORS = Object.freeze(['#f5f1e4', ...solids, '#16181e', ...solids]);

const { width, height, left, right, top, bottom, bedWidth, bedHeight, radius } = BOARD;
const TAU = Math.PI * 2;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const finite = (value, fallback = 0) => Number.isFinite(value) ? value : fallback;
const hasPoint = point => Number.isFinite(point?.x) && Number.isFinite(point?.y);

export function setupHiDPICanvas(canvas) {
  const dpr = Math.min(globalThis.devicePixelRatio || 1, 2);
  const pixelWidth = Math.round(width * dpr), pixelHeight = Math.round(height * dpr);
  if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
  if (canvas.style) canvas.style.aspectRatio = `${width} / ${height}`;
  const ctx = canvas.getContext('2d');
  ctx?.setTransform?.(dpr, 0, 0, dpr, 0, 0);
  return ctx;
}

function gradient(ctx, method, coordinates, stops) {
  const ramp = ctx[method]?.(...coordinates);
  if (!ramp?.addColorStop) return stops[Math.floor(stops.length / 2)][1];
  for (const [stop, color] of stops) ramp.addColorStop(stop, color);
  return ramp;
}

const linear = (ctx, coordinates, stops) => gradient(ctx, 'createLinearGradient', coordinates, stops);
const radial = (ctx, coordinates, stops) => gradient(ctx, 'createRadialGradient', coordinates, stops);

function circle(ctx, x, y, size) {
  ctx.beginPath();
  ctx.arc(x, y, size, 0, TAU);
}

function fillCircle(ctx, x, y, size, color) {
  circle(ctx, x, y, size);
  ctx.fillStyle = color;
  ctx.fill();
}

function strokeCircle(ctx, x, y, size, color, weight) {
  circle(ctx, x, y, size);
  ctx.strokeStyle = color;
  ctx.lineWidth = weight;
  ctx.stroke();
}

function line(ctx, x1, y1, x2, y2, color, weight) {
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.strokeStyle = color;
  ctx.lineWidth = weight;
  ctx.stroke();
}

function polygon(ctx, points, closed = true) {
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (const { x, y } of points.slice(1)) ctx.lineTo(x, y);
  if (closed) ctx.closePath();
}

function rounded(ctx, x, y, w, h, r) {
  ctx.beginPath();
  if (ctx.roundRect) {
    ctx.roundRect(x, y, w, h, r);
    return;
  }
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
  ctx.lineTo(x + w, y + h - r);
  ctx.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
  ctx.lineTo(x + r, y + h);
  ctx.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
  ctx.lineTo(x, y + r);
  ctx.arc(x + r, y + r, r, Math.PI, 1.5 * Math.PI);
  ctx.closePath();
}

function drawCabinet(ctx) {
  ctx.save();
  rounded(ctx, 14, 11, width - 28, height - 23, 38);
  ctx.shadowColor = '#100a08bb';
  ctx.shadowBlur = 16;
  ctx.shadowOffsetY = 6;
  ctx.fillStyle = '#21110f';
  ctx.fill();
  ctx.restore();

  ctx.save();
  rounded(ctx, 14, 11, width - 28, height - 23, 38);
  ctx.fillStyle = linear(ctx, [30, 0, width - 45, height], [
    [0, '#9a6241'], [0.09, '#623626'], [0.29, '#3f221b'], [0.55, '#70442f'],
    [0.72, '#3e241e'], [0.91, '#6d4933'], [1, '#2b1714']
  ]);
  ctx.fill();
  ctx.clip();
  for (let layer = 0; layer < 2; layer++) {
    ctx.beginPath();
    for (const [horizontal, start, stop, span] of [
      [true, 19, top + 2, width], [true, bottom - 2, height - 14, width],
      [false, 19, left + 2, height], [false, right - 2, width - 18, height]
    ]) {
      for (let row = start + layer * 2; row < stop; row += 5) {
        const margin = horizontal ? 14 : top;
        ctx.moveTo(horizontal ? margin : row, horizontal ? row : margin);
        for (let along = margin + 30; along < span - margin + 30; along += 30) {
          const drift = Math.sin(along * 0.013 + row * 0.11) * 2.4 + Math.sin(along * 0.033 + row * 0.07) * 1.25;
          const held = Math.min(along, span - margin);
          ctx.lineTo(horizontal ? held : row + drift, horizontal ? row + drift : held);
        }
      }
    }
    ctx.strokeStyle = layer ? '#e2a76e1a' : '#1f0c0a35';
    ctx.lineWidth = layer ? 0.58 : 0.78;
    ctx.stroke();
  }
  ctx.restore();

  for (const [inset, color, weight] of [[0, '#281613', 2], [4, '#dfad724d', 1.4], [8, '#2514109c', 1.1]]) {
    rounded(ctx, 14 + inset, 11 + inset, width - 28 - 2 * inset, height - 23 - 2 * inset, 38 - inset);
    ctx.strokeStyle = color;
    ctx.lineWidth = weight;
    ctx.stroke();
  }
  rounded(ctx, left - 12, top - 12, bedWidth + 24, bedHeight + 24, 16);
  ctx.fillStyle = '#251a13';
  ctx.fill();
  ctx.strokeStyle = '#a06c47';
  ctx.lineWidth = 3;
  ctx.stroke();
}

function drawFelt(ctx, theme, kitchen) {
  ctx.fillStyle = radial(ctx, [width * 0.45, height * 0.38, 38, width / 2, height / 2, 520], [
    [0, theme.felt[0]], [0.66, theme.felt[1]], [1, theme.felt[2]]
  ]);
  ctx.fillRect(left, top, bedWidth, bedHeight);
  for (let axis = 0; axis < 2; axis++) {
    ctx.beginPath();
    const along = axis ? bedWidth : bedHeight;
    for (let index = 2; index < along; index += 3) {
      ctx.moveTo(left + (axis ? index : 0), top + (axis ? 0 : index));
      ctx.lineTo(left + (axis ? index : bedWidth), top + (axis ? bedHeight : index));
    }
    ctx.strokeStyle = axis ? '#01080913' : '#f6ffff0c';
    ctx.lineWidth = 0.55;
    ctx.stroke();
  }
  if (kitchen) {
    ctx.fillStyle = linear(ctx, [left, top, HEAD_STRING_X, top], [[0, '#94ffce26'], [1, '#bbffda13']]);
    ctx.fillRect(left, top, HEAD_STRING_X - left, bedHeight);
  }

  for (const [x, y, w, h, dx, dy] of [
    [left, top, bedWidth, 20, 0, 20], [left, bottom - 20, bedWidth, 20, 0, -20],
    [left, top, 20, bedHeight, 20, 0], [right - 20, top, 20, bedHeight, -20, 0]
  ]) {
    const startX = dx < 0 ? x + w : x, startY = dy < 0 ? y + h : y;
    ctx.fillStyle = linear(ctx, [startX, startY, startX + dx, startY + dy], [[0, '#07100e80'], [0.45, '#07100e29'], [1, '#07100e00']]);
    ctx.fillRect(x, y, w, h);
  }

  line(ctx, HEAD_STRING_X, top + 1, HEAD_STRING_X, bottom - 1, kitchen ? '#caffddce' : `${theme.line}57`, kitchen ? 1.5 : 1);
  for (const { x, y } of [HEAD_SPOT, CENTER_SPOT, FOOT_SPOT]) {
    fillCircle(ctx, x, y, 2.4, `${theme.shadow}c8`);
    strokeCircle(ctx, x, y, 2.7, `${theme.line}64`, 0.85);
    fillCircle(ctx, x, y, 0.8, `${theme.line}9c`);
  }
}

function drawCushions(ctx, theme) {
  ctx.save();
  ctx.lineJoin = 'round';
  for (const { id, noseStart, noseEnd, points } of CUSHION_POLYGONS) {
    const dx = id === 'left' ? -1 : id === 'right' ? 1 : 0;
    const dy = id.startsWith('top') ? -1 : id.startsWith('bottom') ? 1 : 0;
    const depth = [noseStart.x, noseStart.y, noseStart.x + 42 * dx, noseStart.y + 42 * dy];
    polygon(ctx, points);
    ctx.fillStyle = linear(ctx, depth, [
      [0, theme.shadow], [0.09, theme.face], [0.17, theme.bevel], [0.31, theme.face],
      [0.46, theme.shadow], [0.54, '#201811'], [0.59, '#b38159'], [0.67, '#3d251a'], [0.86, '#291b1300']
    ]);
    ctx.fill();
    polygon(ctx, points, false);
    ctx.strokeStyle = linear(ctx, depth, [[0, '#071312e0'], [0.26, '#0b100cb8'], [0.9, '#19100b00']]);
    ctx.lineWidth = 2.3;
    ctx.stroke();
    line(ctx, noseStart.x + dx * 6.5, noseStart.y + dy * 6.5, noseEnd.x + dx * 6.5,
      noseEnd.y + dy * 6.5, `${theme.line}2d`, 0.82);
    for (const knuckle of CUSHION_KNUCKLES) {
      if (Math.min(Math.hypot(noseStart.x - knuckle.x, noseStart.y - knuckle.y),
        Math.hypot(noseEnd.x - knuckle.x, noseEnd.y - knuckle.y)) > knuckle.r + 0.01) continue;
      fillCircle(ctx, knuckle.x, knuckle.y, knuckle.r * 0.69, radial(ctx, [knuckle.x, knuckle.y, 0,
        knuckle.x, knuckle.y, knuckle.r * 0.69], [[0, `${theme.line}26`], [1, `${theme.line}00`]]));
    }
  }
  ctx.restore();
}

function drawDiamonds(ctx) {
  for (const { x, y } of DIAMONDS) {
    polygon(ctx, [{ x, y: y - 4.7 }, { x: x + 5.2, y }, { x, y: y + 4.7 }, { x: x - 5.2, y }]);
    ctx.fillStyle = linear(ctx, [x, y - 4.7, x, y + 4.7], [[0, '#f4dbab'], [0.42, '#fff0d3'], [0.53, '#b78c52'], [1, '#6f4a2c']]);
    ctx.fill();
    ctx.strokeStyle = '#291911';
    ctx.lineWidth = 0.8;
    ctx.stroke();
  }
}

function drawPockets(ctx) {
  for (const { x, y, type, visualRadius: size } of POCKETS) {
    const side = type === 'side', outer = size + (side ? 8 : 10);
    const above = y < height / 2 ? -1 : 1;
    const flank = x < width / 2 ? -1 : 1;
    const metal = linear(ctx, [x - outer, y - outer, x + outer, y + outer], [
      [0, '#573919'], [0.18, '#b88850'], [0.34, '#f1cc86'], [0.50, '#b3814a'],
      [0.66, '#74502e'], [0.81, '#c19c62'], [1, '#422c1d']
    ]);
    if (side) {
      rounded(ctx, x - 43, y + above * 9 - 18, 86, 36, 12);
      ctx.fillStyle = metal;
      ctx.fill();
      ctx.strokeStyle = '#51351f';
      ctx.lineWidth = 1.4;
      ctx.stroke();
    }
    fillCircle(ctx, x, y, outer, metal);
    strokeCircle(ctx, x, y, outer - 0.25, '#372517ba', 1.3);
    for (const [stepX, stepY] of (side ? [[-36, above * 9], [36, above * 9]] : [[flank * 26, above * 14], [flank * 14, above * 26]])) {
      fillCircle(ctx, x + stepX, y + stepY, 2.55, '#614124');
      fillCircle(ctx, x + stepX - 0.45, y + stepY - 0.45, 1.45, '#f0d7a2');
    }
    fillCircle(ctx, x, y, size + 4.4, radial(ctx, [x - 3, y - 5, size - 7, x, y, size + 4.4], [
      [0, '#1a110e'], [0.74, '#2c1b15'], [0.91, '#65452f'], [1, '#241511']
    ]));
    fillCircle(ctx, x, y, size, radial(ctx, [x + 3, y + 7, 0, x, y, size], [
      [0, '#14110f'], [0.54, '#090807'], [0.88, '#030404'], [1, '#281d18']
    ]));
    strokeCircle(ctx, x, y, size + 0.6, '#160e0a', 1.4);
  }
}

function drawPlacement(ctx, balls, cue, ui, kitchen) {
  if (cue) {
    const pulse = (Math.sin(finite(ui.now) * 0.006) + 1) / 2;
    strokeCircle(ctx, cue.x, cue.y, radius + 4 + 2 * pulse, `rgba(207,255,224,${0.38 + 0.35 * pulse})`, 1.6);
  }
  const preview = (ui.draggingCueBall && ui.cuePreview) || (ui.placingCue && ui.hover);
  if (!hasPoint(preview)) return;
  const { x, y } = preview;
  const legal = preview.valid !== false && canPlace(balls, x, y, { headOnly: kitchen });
  const accent = legal ? '#c1ffe4' : '#ff818f';
  const halo = legal ? '#ffd990' : '#e72f4d';
  fillCircle(ctx, x, y, radius + 8, radial(ctx, [x, y, 0, x, y, radius + 8], [[0, `${halo}3b`], [1, `${halo}00`]]));
  strokeCircle(ctx, x, y, radius + 4, halo, 2);
  line(ctx, x - 5, y, x + 5, y, accent, 1);
  line(ctx, x, y - 5, x, y + 5, accent, 1);
}

function drawAim(ctx, path, legal) {
  ctx.save();
  ctx.lineCap = 'round';
  for (const [index, { from, to, phase, kind }] of path.segments.entries()) {
    if (!hasPoint(from) || !hasPoint(to) || (phase === 'post' && !legal)) continue;
    const after = phase === 'post';
    let color = after ? '#87f2e7cb' : index ? '#eaf2f0bf' : '#fffff4ea';
    if (path.cuePocketRisk && kind === 'pocket') {
      color = linear(ctx, [from.x, from.y, to.x, to.y], [[0, color], [0.71, color], [1, '#ff926c']]);
    }
    ctx.setLineDash?.(after ? [4, 5] : index ? [8, 5] : []);
    line(ctx, from.x, from.y, to.x, to.y, color, after ? 1.9 : 1.7);
  }
  ctx.setLineDash?.([]);

  if (hasPoint(path.ghost)) {
    const { x, y } = path.ghost;
    if (legal) {
      fillCircle(ctx, x, y, radius, '#fffbed17');
      strokeCircle(ctx, x, y, radius, '#fffbedde', 1.4);
    } else {
      const slash = radius * Math.SQRT1_2;
      fillCircle(ctx, x, y, radius, '#34121d80');
      strokeCircle(ctx, x, y, radius, '#ff6578', 2.2);
      line(ctx, x - slash, y + slash, x + slash, y - slash, '#ff6578', 2.2);
    }
  }
  if (legal && hasPoint(path.objectPath?.from) && hasPoint(path.objectPath.to)) {
    const { from, to } = path.objectPath;
    const distance = Math.hypot(to.x - from.x, to.y - from.y);
    if (distance > radius) {
      const color = linear(ctx, [from.x, from.y, to.x, to.y], [[0, '#fff5cb'], [0.5, '#ffe18d'], [1, '#ffd372ab']]);
      line(ctx, from.x, from.y, to.x, to.y, color, 2.1);
      fillCircle(ctx, to.x, to.y, 2.5, '#ffe8aa');
    }
  }
  ctx.restore();
}

const STRIPE_CAP_COS = 0.54;
const NUMBER_DISC_RADIUS = 0.47;
const NUMBER_CAP_COS = Math.sqrt(1 - NUMBER_DISC_RADIUS * NUMBER_DISC_RADIUS);
const CUE_SPOT_COS = Math.sqrt(1 - 0.155 * 0.155);
const IDENTITY_ROTATION = [1, 0, 0, 0, 1, 0, 0, 0, 1];

function getRotation(rotation) {
  if (rotation?.length >= 9) {
    let ok = true;
    for (let i = 0; i < 9; i++) {
      if (!Number.isFinite(rotation[i])) {
        ok = false;
        break;
      }
    }
    if (ok) return rotation;
  }
  return IDENTITY_ROTATION;
}

/** Orthographic 2D boundary polygon of a front-facing spherical cap (clipped cleanly at the ball horizon). */
function sphericalCapPoints(x, y, size, nx, ny, nz, cosHalfAngle) {
  const len = Math.hypot(nx, ny, nz);
  if (len < 1e-8) return null;
  const ux = nx / len, uy = ny / len, uz = nz / len;
  const d = clamp(cosHalfAngle, -0.999, 0.999);
  const r = Math.sqrt(1 - d * d);
  if (uz <= -r + 1e-5) return null;

  const rho = Math.hypot(ux, uy);
  let e1x, e1y, e2x, e2y;
  if (rho > 1e-6) {
    const hx = ux / rho, hy = uy / rho;
    e1x = -uz * hx;
    e1y = -uz * hy;
    e2x = -hy;
    e2y = hx;
  } else {
    e1x = 1;
    e1y = 0;
    e2x = 0;
    e2y = 1;
  }

  if (uz >= r) {
    const points = [];
    const steps = 28;
    for (let step = 0; step < steps; step++) {
      const t = (step / steps) * Math.PI * 2;
      const cos = Math.cos(t), sin = Math.sin(t);
      const px = d * ux + r * (cos * e1x + sin * e2x);
      const py = d * uy + r * (cos * e1y + sin * e2y);
      points.push({ x: x + px * size, y: y + py * size });
    }
    return points;
  }

  const phiMax = Math.acos(clamp(-(d * uz) / (r * rho), -1, 1));
  const points = [];
  const arcSteps = 20;
  for (let step = 0; step <= arcSteps; step++) {
    const phi = -phiMax + (2 * phiMax * step) / arcSteps;
    const cos = Math.cos(phi), sin = Math.sin(phi);
    const px = d * ux + r * (cos * e1x + sin * e2x);
    const py = d * uy + r * (cos * e1y + sin * e2y);
    points.push({ x: x + px * size, y: y + py * size });
  }

  const baseAngle = Math.atan2(uy / rho, ux / rho);
  const delta = Math.acos(clamp(d / rho, -1, 1));
  const rimSteps = 12;
  for (let step = 1; step < rimSteps; step++) {
    const theta = baseAngle + delta - (2 * delta * step) / rimSteps;
    points.push({ x: x + Math.cos(theta) * size, y: y + Math.sin(theta) * size });
  }
  return points;
}

function drawStripeCaps(ctx, x, y, size, rotation) {
  for (const sign of [1, -1]) {
    const cap = sphericalCapPoints(x, y, size, sign * rotation[1], sign * rotation[4], sign * rotation[7], STRIPE_CAP_COS);
    if (!cap) continue;
    polygon(ctx, cap);
    ctx.fillStyle = BALL_COLORS[0];
    ctx.fill();
  }
}

function drawNumberPoles(ctx, id, x, y, size, rotation) {
  for (const sign of [1, -1]) {
    const nx = sign * rotation[2], ny = sign * rotation[5], nz = sign * rotation[8];
    if (nz <= -NUMBER_DISC_RADIUS + 0.02) continue;
    const disc = sphericalCapPoints(x, y, size, nx, ny, nz, NUMBER_CAP_COS);
    if (!disc) continue;
    polygon(ctx, disc);
    ctx.fillStyle = '#fbf3de';
    ctx.fill();
    if (size >= 3) {
      ctx.strokeStyle = '#15171d2e';
      ctx.lineWidth = Math.max(0.5, size * 0.028);
      ctx.stroke();
    }
    if (nz <= 0.16 || size < 3) continue;
    const ux = sign * rotation[0], uy = sign * rotation[3];
    const vx = rotation[1], vy = rotation[4];
    const det = ux * vy - uy * vx;
    if (det <= 0.14) continue;

    const cx = x + nx * NUMBER_CAP_COS * size;
    const cy = y + ny * NUMBER_CAP_COS * size;
    ctx.save();
    const prevAlpha = Number.isFinite(ctx.globalAlpha) ? ctx.globalAlpha : 1;
    ctx.globalAlpha = prevAlpha * clamp((nz - 0.16) / 0.2, 0, 1);
    ctx.transform(ux, uy, vx, vy, cx, cy);
    ctx.fillStyle = '#171a20';
    ctx.font = `700 ${size * (id >= 10 ? 0.62 : 0.72)}px Arial, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText?.(String(id), 0, size * 0.02);
    if (id === 6 || id === 9) {
      ctx.fillRect(-size * 0.18, size * 0.3, size * 0.36, Math.max(0.8, size * 0.075));
    }
    ctx.restore();
  }
}

function drawCueDots(ctx, x, y, size, rotation) {
  for (const axis of [0, 1, 2]) {
    for (const sign of [1, -1]) {
      const nx = sign * rotation[axis];
      const ny = sign * rotation[axis + 3];
      const nz = sign * rotation[axis + 6];
      if (nz <= 0.08) continue;
      const spot = sphericalCapPoints(x, y, size, nx, ny, nz, CUE_SPOT_COS);
      if (!spot) continue;
      polygon(ctx, spot);
      ctx.fillStyle = `rgba(176,23,39,${clamp(nz * 1.25, 0.25, 0.92)})`;
      ctx.fill();
    }
  }
}

function drawBall(ctx, { id, x, y }, theme, rotation, { highlight = false, size = radius, sink = 0 } = {}) {
  if (!Number.isFinite(x) || !Number.isFinite(y) || size <= 0) return;
  const color = Object.hasOwn(BALL_COLORS, id) ? BALL_COLORS[id] : '#b9b3a5';
  const rot = getRotation(rotation);
  if (highlight) {
    fillCircle(ctx, x, y, size + 8, radial(ctx, [x, y, size, x, y, size + 8], [[0, '#ffdb8669'], [1, '#ffdb8600']]));
    strokeCircle(ctx, x, y, size + 3.2, '#ffe393d9', 1.3);
  }
  if (!sink) {
    const shadowX = x + size * 0.31, shadowY = y + size * 0.35;
    fillCircle(ctx, shadowX, shadowY, size * 1.45, radial(ctx, [shadowX, shadowY, size * 0.30,
      shadowX, shadowY, size * 1.45], [[0, '#081312a8'], [0.59, '#09191776'], [1, '#0c141400']]));
    fillCircle(ctx, x + size * 0.10, y + size * 0.32, size * 0.92, '#0a100f73');
  }
  ctx.save();
  circle(ctx, x, y, size);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.clip();
  if (id >= 9) drawStripeCaps(ctx, x, y, size, rot);
  if (id === 0) drawCueDots(ctx, x, y, size, rot);
  else if (Number.isInteger(id) && id > 0) drawNumberPoles(ctx, id, x, y, size, rot);

  const ballRect = [x - size, y - size, 2 * size, 2 * size];
  ctx.fillStyle = radial(ctx, [x - size * 0.36, y - size * 0.47, 0,
    x + size * 0.14, y + size * 0.22, size * 1.38], [
    [0, '#fffef3a6'], [0.31, '#fffef32e'], [0.51, '#fffef300'], [0.79, '#0c0e1e32'], [1, '#0b0b16d1']
  ]);
  ctx.fillRect(...ballRect);
  ctx.fillStyle = radial(ctx, [x + size * 0.13, y + size * 1.07, 0,
    x + size * 0.13, y + size * 1.07, size * 0.91], [[0, `${theme.bevel}a3`], [1, `${theme.bevel}00`]]);
  ctx.fillRect(...ballRect);

  const gleamX = x - size * 0.39, gleamY = y - size * 0.59, gleamSize = size * 0.28;
  fillCircle(ctx, gleamX, gleamY, gleamSize, radial(ctx, [gleamX, gleamY, 0, gleamX, gleamY, gleamSize],
    [[0, '#ffffffdd'], [0.34, '#ffffff90'], [1, '#ffffff00']]));
  if (sink) {
    ctx.fillStyle = `rgba(8,5,4,${sink * 0.8})`;
    ctx.fillRect(...ballRect);
  }
  ctx.restore();
}

function drawPocketDrop(ctx, drop, theme, rotations) {
  const pocket = POCKETS[drop?.pocket];
  if (!pocket || !hasPoint(drop)) return;
  const progress = clamp(finite(drop.progress), 0, 1);
  const size = radius * clamp(finite(drop.scale, 1 - 0.91 * (1 - (1 - progress) ** 2)), 0, 1);
  const alpha = clamp(finite(drop.alpha, 1 - Math.max(0, (progress - 0.7) / 0.3)), 0, 1);
  if (!size || !alpha) return;
  ctx.save();
  circle(ctx, pocket.x, pocket.y, pocket.visualRadius);
  ctx.clip();
  ctx.globalAlpha = alpha;
  drawBall(ctx, drop, theme, rotations?.get?.(drop.id), { size, sink: 0.12 + 0.88 * progress });
  ctx.restore();
}

function drawCue(ctx, cue, angle, { pull = 0, strikeOffset = 0, remote = false } = {}) {
  if (!hasPoint(cue) || !Number.isFinite(angle)) return;
  const dx = Math.cos(angle), dy = Math.sin(angle);
  const tip = Math.max(radius - 0.6, radius + 7 + clamp(finite(pull), 0, 180) * 0.67 - clamp(finite(strikeOffset), -180, 180));
  const end = 204;
  const at = (length, across) => ({ x: cue.x - dx * (tip + length) - dy * across, y: cue.y - dy * (tip + length) + dx * across });
  const half = length => 1.7 + 4.0 * length / end;
  const segment = (start, stop, color) => {
    polygon(ctx, [at(start, -half(start)), at(stop, -half(stop)), at(stop, half(stop)), at(start, half(start))]);
    ctx.fillStyle = color;
    ctx.fill();
  };
  const varnish = (start, stop, stops) => {
    const across = half(stop), near = at((start + stop) / 2, -across), far = at((start + stop) / 2, across);
    segment(start, stop, linear(ctx, [near.x, near.y, far.x, far.y], stops));
  };
  ctx.save();
  if (remote) ctx.globalAlpha = 0.48;
  const near = at(0, 0), far = at(end, 0);
  ctx.lineCap = 'round';
  ctx.shadowBlur = 5;
  ctx.shadowColor = '#1011098c';
  line(ctx, near.x + 2, near.y + 3, far.x + 2, far.y + 3, '#080c0980', 7.5);
  ctx.shadowBlur = 0;
  varnish(0, 3, [[0, '#255d79'], [0.38, '#8ad3ed'], [1, '#163859']]);
  varnish(3, 12, [[0, '#b8a981'], [0.34, '#fff5db'], [1, '#ad936a']]);
  varnish(12, 118, [[0, '#91643b'], [0.31, '#f2d6a5'], [0.55, '#d6a873'], [1, '#9c6937']]);
  varnish(118, 144, [[0, '#331b1d'], [0.31, '#955d43'], [1, '#2b1a1b']]);
  varnish(144, 182, [[0, '#211e1d'], [0.36, '#615749'], [1, '#221c1d']]);
  varnish(182, end - 3, [[0, '#291b21'], [0.34, '#855741'], [1, '#291a1e']]);
  segment(end - 3, end, '#1b181a');
  for (const ring of [118, 121, 142, 181, 184, 197]) segment(ring, ring + 1.35, '#d8b27d');
  const inlay = [at(123, 0), at(136, -1.6), at(141, 0), at(136, 1.6)];
  polygon(ctx, inlay);
  ctx.fillStyle = '#1c171d';
  ctx.fill();
  ctx.beginPath();
  for (let wrap = 146; wrap < 181; wrap += 2.1) {
    const start = at(wrap, -half(wrap)), stop = at(wrap + 0.9, half(wrap));
    ctx.moveTo(start.x, start.y);
    ctx.lineTo(stop.x, stop.y);
  }
  ctx.strokeStyle = '#e2d6bb3b';
  ctx.lineWidth = 0.56;
  ctx.stroke();
  ctx.restore();
}

function drawRemoteLine(ctx, balls, angle) {
  const path = predictCuePath(balls, angle, { maxBounces: 0 });
  const segment = path.segments[0];
  if (!hasPoint(segment?.from) || !hasPoint(segment?.to)) return;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.setLineDash?.([5, 8]);
  line(ctx, segment.from.x, segment.from.y, segment.to.x, segment.to.y, '#eafff557', 1.4);
  ctx.restore();
}

export function drawScene(ctx, balls, ui = {}) {
  const theme = Object.hasOwn(FELT_THEMES, ui.feltTheme) ? FELT_THEMES[ui.feltTheme] : FELT_THEMES.emerald;
  const active = balls.filter(ball => !ball?.pocketed && hasPoint(ball));
  const cue = active.find(ball => ball.id === 0);
  const placing = ui.aim && (ui.placingCue || ui.draggingCueBall);
  const ballInHand = ui.aim && (ui.ballInHand || placing);
  const kitchen = ballInHand && ui.placement === 'head';
  const remote = !ui.aim && ui.remoteAim;
  const remotePlacing = Boolean(remote && hasPoint(remote.cuePos));
  let highlightedId;

  ctx.save();
  ctx.clearRect?.(0, 0, width, height);
  drawCabinet(ctx);
  drawFelt(ctx, theme, kitchen);
  drawCushions(ctx, theme);
  drawDiamonds(ctx);
  drawPockets(ctx);

  if (ui.aim && ui.showGuides && !placing) {
    const path = predictCuePath(active, ui.angle, {
      power: finite(ui.power, 55), follow: finite(ui.follow), english: finite(ui.english), maxBounces: 1
    });
    const targets = ui.legalTargets;
    const legal = !path.hit || targets == null || (Array.isArray(targets) ? targets.includes(path.hit.id) : targets.has?.(path.hit.id));
    drawAim(ctx, path, legal);
    if (legal) highlightedId = path.hit?.id;
  } else if (remote && !remotePlacing) {
    drawRemoteLine(ctx, active, remote.angle);
  }
  if (ballInHand) drawPlacement(ctx, active, cue, ui, kitchen);
  else if (remotePlacing) {
    const { x, y } = remote.cuePos;
    fillCircle(ctx, x, y, radius + 7, radial(ctx, [x, y, 0, x, y, radius + 7], [[0, 'rgba(207,255,224,0.20)'], [1, 'rgba(207,255,224,0)']]));
    strokeCircle(ctx, x, y, radius + 4, 'rgba(207,255,224,0.45)', 1.5);
  }
  for (const ball of active) drawBall(ctx, ball, theme, ui.ballRotations?.get?.(ball.id), { highlight: ball.id === highlightedId });
  for (const drop of ui.pocketFX ?? []) drawPocketDrop(ctx, drop, theme, ui.ballRotations);

  if (ui.strikeCue) {
    const strike = ui.strikeCue;
    const origin = hasPoint(strike.cue) ? strike.cue : hasPoint(strike) ? strike : cue;
    drawCue(ctx, origin, finite(strike.angle, ui.angle), { pull: strike.pull ?? ui.pull, strikeOffset: strike.strikeOffset ?? ui.strikeOffset });
  } else if (ui.aim && !placing) {
    drawCue(ctx, cue, ui.angle, ui);
  } else if (remote && !remotePlacing) {
    drawCue(ctx, cue, remote.angle, { pull: remote.pull, remote: true });
  }
  ctx.restore();
}
