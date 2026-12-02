export const BOARD = Object.freeze({
  width: 1040, height: 590, left: 90, right: 950, top: 80, bottom: 510,
  bedWidth: 860, bedHeight: 430, radius: 12.2, cornerMouth: 48.8, sideMouth: 53.7,
  pocketVisualRadius: 23.5, pocketDropRadius: 21.5, pocketShelfRadius: 27.5
});

export const HEAD_STRING_X = BOARD.left + BOARD.bedWidth * 0.25;
const centerX = BOARD.left + BOARD.bedWidth * 0.5;
const centerY = BOARD.top + BOARD.bedHeight * 0.5;
export const HEAD_SPOT = Object.freeze({ x: HEAD_STRING_X, y: centerY });
export const CENTER_SPOT = Object.freeze({ x: centerX, y: centerY });
export const FOOT_SPOT = Object.freeze({ x: BOARD.left + BOARD.bedWidth * 0.75, y: centerY });

const point = (x, y) => Object.freeze({ x, y });
const pocket = (x, y, type) => Object.freeze({
  x, y, type, visualRadius: BOARD.pocketVisualRadius,
  dropRadius: BOARD.pocketDropRadius, shelfRadius: BOARD.pocketShelfRadius
});
export const POCKETS = Object.freeze([
  pocket(BOARD.left - 6, BOARD.top - 6, 'corner'),
  pocket(centerX, BOARD.top - 13, 'side'),
  pocket(BOARD.right + 6, BOARD.top - 6, 'corner'),
  pocket(BOARD.left - 6, BOARD.bottom + 6, 'corner'),
  pocket(centerX, BOARD.bottom + 13, 'side'),
  pocket(BOARD.right + 6, BOARD.bottom + 6, 'corner')
]);

const cornerInset = BOARD.cornerMouth / Math.SQRT2;
const sideInset = BOARD.sideMouth / 2;
const knuckleRadius = 4.5;
const jawDepth = 58;
const sideSlope = Math.tan(Math.PI / 9);
const polygons = [];
const segments = [];
const knuckles = [];

function addCushion(id, edge, horizontal, inward, start, end, startSlope, endSlope) {
  const at = (along, depth = 0) => horizontal
    ? point(along, edge - inward * depth)
    : point(edge - inward * depth, along);
  const railNormal = horizontal ? point(0, inward) : point(inward, 0);
  const segment = (from, to, normal, kind) => Object.freeze({
    x1: from.x, y1: from.y, x2: to.x, y2: to.y,
    nx: normal.x, ny: normal.y, kind, cushionId: id
  });

  function jaw(vertex, direction, slope) {
    const length = Math.hypot(1, slope);
    const along = direction / length;
    const across = inward * slope / length;
    const normal = horizontal ? point(along, across) : point(across, along);
    const turn = Math.atan2(1, slope);
    const setback = knuckleRadius * Math.tan(turn / 2);
    const nose = at(vertex - direction * setback);
    const center = at(vertex - direction * setback, knuckleRadius);
    const tangent = point(center.x + normal.x * knuckleRadius, center.y + normal.y * knuckleRadius);
    const tip = at(vertex + direction * jawDepth * slope, jawDepth);
    knuckles.push(Object.freeze({ ...center, r: knuckleRadius }));

    const startAngle = Math.atan2(normal.y, normal.x);
    const endAngle = Math.atan2(railNormal.y, railNormal.x);
    const sweep = Math.atan2(Math.sin(endAngle - startAngle), Math.cos(endAngle - startAngle));
    const arc = [tangent];
    for (let index = 1; index < 6; index++) {
      const angle = startAngle + sweep * index / 6;
      arc.push(point(center.x + knuckleRadius * Math.cos(angle), center.y + knuckleRadius * Math.sin(angle)));
    }
    arc.push(nose);
    return { nose, tangent, tip, normal, arc };
  }

  const first = jaw(start, -1, startSlope);
  const last = jaw(end, 1, endSlope);
  segments.push(
    segment(first.tip, first.tangent, first.normal, 'jaw'),
    segment(first.nose, last.nose, railNormal, 'rail'),
    segment(last.tangent, last.tip, last.normal, 'jaw')
  );
  polygons.push(Object.freeze({
    id, noseStart: first.nose, noseEnd: last.nose,
    points: Object.freeze([first.tip, ...first.arc, ...last.arc.reverse(), last.tip])
  }));
}

for (const [edge, inward, side] of [[BOARD.top, 1, 'top'], [BOARD.bottom, -1, 'bottom']]) {
  addCushion(`${side}-left`, edge, true, inward, BOARD.left + cornerInset, centerX - sideInset, 1, sideSlope);
  addCushion(`${side}-right`, edge, true, inward, centerX + sideInset, BOARD.right - cornerInset, sideSlope, 1);
}
addCushion('left', BOARD.left, false, 1, BOARD.top + cornerInset, BOARD.bottom - cornerInset, 1, 1);
addCushion('right', BOARD.right, false, -1, BOARD.top + cornerInset, BOARD.bottom - cornerInset, 1, 1);

export const CUSHION_POLYGONS = Object.freeze(polygons);
export const CUSHION_SEGMENTS = Object.freeze(segments);
export const CUSHION_KNUCKLES = Object.freeze(knuckles);

export const DIAMONDS = Object.freeze([
  ...[42, BOARD.height - 42].flatMap(y => [1, 2, 3, 5, 6, 7].map(index =>
    point(BOARD.left + index * BOARD.bedWidth / 8, y))),
  ...[47, BOARD.width - 47].flatMap(x => [1, 2, 3].map(index =>
    point(x, BOARD.top + index * BOARD.bedHeight / 4)))
]);

export function isRailGap(axis, value) {
  const coordinate = axis === 'horizontal' ? 'x' : 'y';
  return !CUSHION_POLYGONS.some(({ noseStart, noseEnd }) =>
    noseStart[coordinate] !== noseEnd[coordinate]
    && value >= noseStart[coordinate] && value <= noseEnd[coordinate]);
}
