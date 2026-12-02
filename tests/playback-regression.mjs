import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import { newRack, predictCuePath, simulateShot } from '../scripts/physics.js';
import { interpolateShotFrame } from '../scripts/animation.js';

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

function setup() {
  const drawings = { circles: [], ellipses: [], lines: [] };
  const ctx = {
    createLinearGradient: () => ({ addColorStop() {} }),
    createRadialGradient: () => ({ addColorStop() {} }),
    save() {}, restore() {}, beginPath() {}, closePath() {}, clip() {}, stroke() {}, fill() {},
    moveTo(x, y) { drawings.lines.push([x, y]); },
    lineTo(x, y) { drawings.lines.push([x, y]); },
    ellipse(...args) { drawings.ellipses.push(args); },
    arc(x, y, r) {
      assert.ok([x, y, r].every(Number.isFinite), 'Canvas arc has non-finite coordinates');
      drawings.circles.push([x, y, r]);
    },
    rect() {}, strokeRect() {}, fillRect() {}, clearRect() {}, roundRect() {},
    setLineDash() {}, translate() {}, scale() {}, fillText() {}, setTransform() {}, transform() {}
  };
  const callbacks = [];
  const errors = [];
  const hooks = {};
  const gm = { id: 'gm', name: 'GM', active: true, isGM: true };
  class App {
    constructor() { this.rendered = false; this.element = { querySelector: () => null }; }
    render() { return Promise.resolve(this); }
    _onClose() {}
    _onRender() {}
  }
  const settings = new Map([['soundEnabled', false], ['worldState', { revision: 0, tables: {} }]]);
  const moduleObject = {};
  const env = vm.createContext({
    console, Date, performance, structuredClone, Math, setTimeout, clearTimeout,
    requestAnimationFrame: cb => (callbacks.push(cb), callbacks.length),
    cancelAnimationFrame: () => {},
    game: {
      user: gm,
      users: { activeGM: gm, get: () => gm },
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
      audio: { AudioHelper: { play: () => {} } },
      applications: { api: { ApplicationV2: App, DialogV2: {} } }
    },
    Hooks: { once: (name, fn) => (hooks[name] ??= []).push(fn), on: () => {} },
    ui: { notifications: { error: message => errors.push(message), warn: () => {}, info: () => {} } }
  });
  loadBundle(env);
  hooks.init.forEach(fn => fn());
  hooks.ready.forEach(fn => fn());
  const evaluate = (code, ...args) => { env.testArgs = args; return vm.runInContext(`${code}(...testArgs)`, env); };
  return { env, evaluate, ctx, callbacks, errors, drawings };
}

test('v2 regression: first animated frame renders and animation unlocks UI afterward', () => {
  const { env, callbacks, errors, ctx } = setup();
  const app = vm.runInContext('new PoolWindow()', env);
  vm.runInContext('manager.state.tables["t1"] = createTable("t1", "Test", "gm")', env);
  app.tableId = 't1'; app.rendered = true; app.canvas = { getContext: () => ctx }; app.element = { querySelector: () => null };
  let refreshed = 0; app.refresh = () => { refreshed++; };
  const frames = [{ t: 0, b: [[0, 305, 295], [1, 735, 295]] }, { t: 16, b: [[0, 310, 295], [1, 736, 295]] }, { t: 32, b: [[0, 315, 295], [1, 737, 295]] }];
  app.playShot({ tableId: 't1', frames, events: [], duration: 32 });
  assert.equal(callbacks.length, 1);
  const start = app.anim.start;
  callbacks.shift()(start + 8);
  assert.ok(app.anim);
  assert.equal(errors.length, 0);
  callbacks.shift()(start + 18);
  assert.ok(app.anim);
  callbacks.shift()(start + 355);
  assert.equal(app.anim, null);
  assert.equal(refreshed, 1);
  assert.equal(errors.length, 0);
});

test('cue strike lunge plays lead-in before physics frames and completes cleanly', () => {
  const { env, callbacks, errors, ctx } = setup();
  const app = vm.runInContext('new PoolWindow()', env);
  vm.runInContext('manager.state.tables["lunge"] = createTable("lunge", "Test", "gm")', env);
  app.tableId = 'lunge'; app.rendered = true; app.canvas = { getContext: () => ctx }; app.element = { querySelector: () => null };
  let refreshed = 0; app.refresh = () => { refreshed++; };
  const frames = [{ t: 0, b: [[0, 305, 295]] }, { t: 20, b: [[0, 340, 295]] }];
  app.playShot({ tableId: 'lunge', frames, events: [], duration: 20, shotAngle: 0, shotPull: 90 });
  const start = app.anim.start;
  callbacks.shift()(start + 45);
  assert.ok(app.anim, 'must still be in lead-in strike lunge');
  callbacks.shift()(start + 105);
  assert.ok(app.anim, 'must continue into physics frames');
  callbacks.shift()(start + 95 + 20 + 325);
  assert.equal(app.anim, null);
  assert.equal(refreshed, 1);
  assert.deepEqual(errors, []);
});

test('animation frames use a consistent array of ball objects accepted by renderer', () => {
  const { env, errors, ctx } = setup();
  const app = vm.runInContext('new PoolWindow()', env);
  vm.runInContext('manager.state.tables["t2"] = createTable("t2", "Test", "gm")', env);
  app.tableId = 't2'; app.canvas = { getContext: () => ctx }; app.element = { querySelector: () => null };
  const frames = [{ t: 0, b: [[0, 100, 200]] }, { t: 20, b: [[0, 120, 200]] }];
  const rendered = interpolateShotFrame(frames, [], 10);
  assert.deepEqual(rendered.balls.map(b => [b.id, b.x, b.y]), [[0, 110, 200]]);
  assert.doesNotThrow(() => app.draw(rendered.balls, rendered.pockets));
  assert.equal(errors.length, 0);
});

test('all six pocket mouths, including side pockets, render as circles', () => {
  const { evaluate, ctx, drawings } = setup();
  evaluate('drawScene', ctx, [], { aim: false, showGuides: false, pocketFX: [] });
  assert.equal(drawings.ellipses.length, 0);
  assert.ok(drawings.circles.length >= 12);
});

test('cue guide shows no more than one white rail reflection', () => {
  const balls = [{ id: 0, x: 360, y: 240, pocketed: false }];
  const path = predictCuePath(balls, -Math.PI / 2, { maxBounces: 1 });
  assert.equal(path.segments.length, 2);
  assert.ok(path.segments.every(s => s.phase === 'cue'));
  assert.ok(path.segments[0].to.y < path.segments[0].from.y);
  assert.ok(path.segments[1].to.y > path.segments[1].from.y);
});

test('after an object-ball collision, continuation is marked as post impact', () => {
  const balls = [{ id: 0, x: 200, y: 245, pocketed: false }, { id: 2, x: 370, y: 257, pocketed: false }];
  const path = predictCuePath(balls, 0, { power: 85, maxBounces: 1 });
  assert.ok(path.hit);
  assert.equal(path.segments[0].phase, 'cue');
  assert.ok(path.segments.slice(1).every(s => s.phase === 'post'));
});

test('real full-power rack break plays frames, collisions and reaches final state without freezing', () => {
  const { env, callbacks, errors, ctx } = setup();
  const app = vm.runInContext('new PoolWindow()', env);
  vm.runInContext('manager.state.tables["rack"] = createTable("rack", "Test", "gm")', env);
  app.tableId = 'rack'; app.rendered = true; app.canvas = { getContext: () => ctx }; app.element = { querySelector: () => null };
  let refreshes = 0; app.refresh = () => { refreshes++; };
  const physics = simulateShot(newRack(() => 0.42), { angle: 0, power: 100, english: 0, follow: 0 });
  app.playShot({ tableId: 'rack', frames: physics.frames, events: physics.events, duration: physics.duration });
  const start = app.anim.start;
  for (const ms of [5, 20, 100, 330, Math.max(physics.duration - 3, 400), physics.duration + 325]) {
    assert.ok(callbacks.length);
    callbacks.shift()(start + ms);
    if (ms < physics.duration) assert.ok(app.anim);
  }
  assert.equal(app.anim, null);
  assert.equal(refreshes, 1);
  assert.deepEqual(errors, []);
});

test('if Canvas throws, animation unlocks and gives feedback instead of trapping the game', () => {
  const { env, callbacks, errors } = setup();
  const app = vm.runInContext('new PoolWindow()', env);
  vm.runInContext('manager.state.tables["err"] = createTable("err", "Test", "gm")', env);
  app.tableId = 'err'; app.rendered = true;
  app.canvas = { getContext: () => { throw new Error('simulated graphics failure'); } };
  app.element = { querySelector: () => null };
  let refreshes = 0; app.refresh = () => { refreshes++; };
  app.playShot({ tableId: 'err', frames: [{ t: 0, b: [[0, 200, 260]] }, { t: 20, b: [[0, 208, 260]] }], events: [], duration: 20 });
  const start = app.anim.start;
  callbacks.shift()(start + 10);
  assert.equal(app.anim, null);
  assert.equal(refreshes, 1);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /анимации/);
});
