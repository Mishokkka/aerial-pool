import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';

const root = new URL('../', import.meta.url);

function loadBundle(env) {
  const mods = {};
  env.__mods = mods;
  for (const file of [
    'scripts/table-geometry.js',
    'scripts/physics.js',
    'scripts/animation.js',
    'scripts/rules.js',
    'scripts/audio.js',
    'scripts/renderer.js'
  ]) {
    let code = fs.readFileSync(new URL(file, root), 'utf8');
    const exports = [];
    const reExports = [];
    code = code
      .replace(/^import\s+[\s\S]*?from\s+['"](\.[^'"]+)['"];\r?\n?/gm, '')
      .replace(/^export\s*\{([\s\S]*?)\}\s*from\s+['"](\.[^'"]+)['"];\r?\n?/gm, (_m, names, spec) => {
        for (const item of names.split(',').map(s => s.trim()).filter(Boolean)) reExports.push([spec, item]);
        return '';
      })
      .replace(/^export\s+(const|let|var|function|class)\s+([A-Za-z0-9_$]+)/gm, (_m, kw, name) => {
        exports.push(name);
        return `${kw} ${name}`;
      });
    const rePart = reExports.map(([spec, name]) => `${name}: __mods['${spec}'].${name}`).join(', ');
    const exported = vm.runInContext(`(() => {\n${code}\nreturn Object.assign({${exports.join(', ')}}, {${rePart}});\n})()`, env);
    mods[`./${file.replace('scripts/', '')}`] = exported;
    Object.assign(env, exported);
  }
  const mainCode = fs.readFileSync(new URL('scripts/main.js', root), 'utf8')
    .replace(/^import\s+[\s\S]*?from\s+['"](\.[^'"]+)['"];\r?\n?/gm, '');
  vm.runInContext(mainCode, env);
}

const strokeColors = [];
const transforms = [];
const dashes = [];
const ctx = {
  canvas: {},
  globalAlpha: 1,
  set strokeStyle(v) { strokeColors.push(v); },
  get strokeStyle() { return strokeColors.at(-1); },
  createLinearGradient: () => ({ addColorStop() {} }),
  createRadialGradient: () => ({ addColorStop() {} }),
  save() {}, restore() {}, beginPath() {}, closePath() {}, clip() {}, stroke() {}, fill() {},
  moveTo() {}, lineTo() {}, ellipse() {}, arc() {}, rect() {}, strokeRect() {}, fillRect() {},
  clearRect() {}, roundRect() {},
  setLineDash(pattern) { dashes.push(pattern); },
  translate() {}, scale() {}, fillText() {},
  setTransform() {},
  transform(...args) {
    assert.ok(args.every(Number.isFinite), 'Canvas transform has non-finite values');
    transforms.push(args);
  }
};

const hooks = {};
const user = { id: 'gm', name: 'GM', isGM: true, active: true };
const state = { revision: 0, tables: {} };
const played = [];
class App {
  constructor() { this.rendered = false; this.element = { querySelector: () => null }; }
  render() { return Promise.resolve(this); }
  _onClose() {}
  _onRender() {}
}
const settings = new Map([['soundEnabled', true], ['worldState', state]]);
const moduleObject = {};
const env = vm.createContext({
  console, Date, performance, structuredClone, Math, setTimeout, clearTimeout,
  game: {
    user,
    users: { activeGM: user, get: () => user },
    modules: { get: () => moduleObject },
    settings: {
      register: (_id, k, o) => { if (!settings.has(k)) settings.set(k, o.default); },
      get: (_id, k) => settings.get(k),
      set: async (_id, k, v) => settings.set(k, v)
    },
    keybindings: { register: () => {} },
    socket: { on: () => {}, emit: () => {} }
  },
  foundry: {
    utils: { randomID: () => 'unique' },
    audio: { AudioHelper: { play: o => played.push(o) } },
    applications: { api: { ApplicationV2: App, DialogV2: {} } }
  },
  Hooks: { once: (key, fn) => (hooks[key] ??= []).push(fn), on: () => {} },
  ui: { notifications: { error: () => {}, warn: () => {}, info: () => {} } }
});

loadBundle(env);
hooks.init.forEach(fn => fn());
hooks.ready.forEach(fn => fn());
const run = (fn, ...args) => { env.__args = args; return vm.runInContext(`${fn}(...__args)`, env); };

test('Canvas прорисовывает 4 темы сукна, прицел (вкл/запрет), 3D-вращение, биток с руки, удалённый кий и лузы', () => {
  const balls = [{ id: 0, x: 200, y: 250, pocketed: false }, { id: 2, x: 370, y: 262, pocketed: false }, { id: 10, x: 500, y: 262, pocketed: false }];
  const rotations = run('createBallRotations');
  run('advanceBallRotations', rotations, balls, [
    { id: 0, x: 215, y: 250, pocketed: false },
    { id: 2, x: 382, y: 266, pocketed: false },
    { id: 10, x: 508, y: 254, pocketed: false }
  ], 12.2, 0.2, { x: 2, y: 0 });

  for (const feltTheme of ['emerald', 'tournament', 'burgundy', 'slate']) {
    assert.doesNotThrow(() => run('drawScene', ctx, balls, {
      aim: true, showGuides: true, angle: 0, power: 100, pull: 120,
      placingCue: false, ballInHand: true, placement: 'head',
      feltTheme, legalTargets: [2], ballRotations: rotations,
      pocketFX: [{ id: 3, x: 80, y: 78, scale: 0.6, alpha: 0.6, progress: 0.3, pocket: 0 }]
    }));
  }

  // Illegal target ball draws forbidden marker (#ff6578)
  strokeColors.length = 0;
  transforms.length = 0;
  run('drawScene', ctx, balls, {
    aim: true, showGuides: true, angle: 0.05, power: 70, legalTargets: [10], ballRotations: rotations, pocketFX: []
  });
  assert.ok(strokeColors.includes('#ff6578'), 'Прицел в чужой шар должен рисовать красный знак запрета');
  assert.ok(transforms.some(m => Math.abs(m[0] - 1) > 1e-4 || Math.abs(m[1]) > 1e-4 || Math.abs(m[2]) > 1e-4),
    'Rolled numbered balls must project digits with non-identity 3D transforms');

  // Extreme oblique / end-on stripe cap orientation (-r < nz < r horizon clip) & 6/9 disc rendering
  transforms.length = 0;
  const tilted = new Map([[6, [0.9, 0.2, 0.387, -0.2, 0.979, 0.02, -0.375, -0.095, 0.922]], [12, [1, 0, 0, 0, 0, 1, 0, -1, 0]]]);
  assert.doesNotThrow(() => run('drawScene', ctx, [
    { id: 0, x: 200, y: 250, pocketed: false },
    { id: 6, x: 340, y: 250, pocketed: false },
    { id: 12, x: 460, y: 250, pocketed: false }
  ], { aim: false, ballRotations: tilted, pocketFX: [] }));
  assert.ok(transforms.length >= 1);

  // Foundry v13 Color object (with .css) formats userBadgeHTML without corrupting CSS color.
  const origGet = env.game.users.get;
  env.game.users.get = id => (id === 'p9'
    ? { id: 'p9', name: 'Anya', color: { css: '#e07a5f', toString() { return '#e07a5f'; } } }
    : origGet(id));
  const badgeHtml = vm.runInContext(`new PoolWindow().userBadgeHTML('p9', 0)`, env);
  assert.match(badgeHtml, /--avatar-bg:#e07a5f/);
  env.game.users.get = origGet;

  // Remote live aim + remote cuePos suppresses dashed guide line & remote cue stick
  dashes.length = 0;
  assert.doesNotThrow(() => run('drawScene', ctx, balls, {
    aim: false, remoteAim: { angle: 0.4, pull: 35, cuePos: { x: 200, y: 250 } }, pocketFX: []
  }));
  assert.equal(dashes.some(d => d[0] === 5 && d[1] === 8), false, 'Placing remote cuePos must suppress aim line');

  dashes.length = 0;
  assert.doesNotThrow(() => run('drawScene', ctx, balls, {
    aim: false, remoteAim: { angle: 0.4, pull: 35, cuePos: null }, pocketFX: []
  }));
  assert.equal(dashes.some(d => d[0] === 5 && d[1] === 8), true, 'Remote aim without cuePos must draw aim line');
});

test('Sound events используют локальные assets через AudioHelper fallback и отключаются по mute', () => {
  const scene = vm.runInContext('new PoolWindow()', env);
  scene.setSoundEnabled(true);
  scene.setSoundVolume(100);
  scene.playSound({ type: 'cue', t: 0, strength: 0.7, pan: 0.5 });
  scene.playSound({ type: 'ball', t: 100, strength: 0.7, pan: 0.3 });
  scene.playSound({ type: 'rail', t: 200, strength: 0.7, pan: 0.8 });
  scene.playSound({ type: 'pocket', t: 300, strength: 0.7, pan: 0.1 });
  assert.equal(played.length, 4);
  assert.ok(played.every(x => x.src.startsWith('modules/aerial-pool/sounds/') && x.autoplay === true));

  scene.setSoundEnabled(false);
  scene.playSound({ type: 'ball', t: 1000, strength: 1, pan: 0.5 });
  assert.equal(played.length, 4);
});
