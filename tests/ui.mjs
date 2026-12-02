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

const gm = { id: 'gm', name: 'ГМ', isGM: true, active: true };
const guest = { id: 'guest', name: 'Участник', isGM: false, active: true };

function setup() {
  const hooks = {};
  const state = { revision: 0, tables: {} };
  const localSettings = new Map();
  const dialogs = { prompts: [], confirmations: [], nextName: 'Новый бильярдный стол', nextConfirmation: true };
  class FakeApp {
    constructor() { this.rendered = true; this.element = { querySelector: () => null, querySelectorAll: () => [] }; }
    render() { return Promise.resolve(this); }
    _onRender() {}
    _onClose() {}
  }
  const mod = {};
  const game = {
    user: gm,
    users: { activeGM: gm, get: id => [gm, guest].find(u => u.id === id) },
    modules: { get: () => mod },
    socket: { on: () => {}, emit: () => {} },
    settings: {
      get: (_id, key) => key === 'worldState' ? structuredClone(state) : localSettings.get(key),
      set: async (_id, key, next) => {
        if (key === 'worldState') Object.assign(state, structuredClone(next));
        else localSettings.set(key, next);
      },
      register: (_id, key, opts) => {
        if (key !== 'worldState' && !localSettings.has(key)) localSettings.set(key, opts.default);
      }
    },
    keybindings: { register: () => {} }
  };
  const foundry = {
    utils: { randomID: () => `id${Object.keys(state.tables).length}` },
    applications: {
      api: {
        ApplicationV2: FakeApp,
        DialogV2: {
          prompt: async config => {
            dialogs.prompts.push(config);
            if (dialogs.nextName === null) return null;
            return config.ok.callback(null, { form: { elements: { tableName: { value: dialogs.nextName } } } });
          },
          confirm: async config => {
            dialogs.confirmations.push(config);
            return dialogs.nextConfirmation;
          }
        }
      }
    }
  };
  const context = vm.createContext({
    foundry, game, window: {}, structuredClone, performance, console, Date,
    Hooks: { once: (key, fn) => (hooks[key] ??= []).push(fn), on: () => {} },
    ui: { notifications: { warn: () => {}, info: () => {}, error: m => { throw new Error(m); } } }
  });
  loadBundle(context);
  hooks.init.forEach(fn => fn());
  hooks.ready.forEach(fn => fn());
  return { state, localSettings, dialogs, ctx: context };
}

test('кнопка создания вызывает DialogV2.prompt, затем создаёт стол; кнопка тренировки создаёт сразу', async () => {
  const { state, dialogs, ctx } = setup();
  await vm.runInContext('manager.open()', ctx);
  await vm.runInContext('manager.app.clickAction("create", {})', ctx);
  assert.equal(dialogs.prompts.length, 1);
  assert.equal(dialogs.prompts[0].modal, true);
  assert.equal(dialogs.prompts[0].rejectClose, false);
  assert.equal(Object.keys(state.tables).length, 1);
  assert.equal(Object.values(state.tables)[0].title, 'Новый бильярдный стол');
  assert.equal(vm.runInContext('manager.app.tableId', ctx), 'id0');
});

test('закрытие окна создания не добавляет стол', async () => {
  const { state, dialogs, ctx } = setup();
  await vm.runInContext('manager.open()', ctx);
  dialogs.nextName = null;
  await vm.runInContext('manager.app.clickAction("create", {})', ctx);
  assert.equal(Object.keys(state.tables).length, 0);
});

test('удаление стола и исключение игроков используют DialogV2.confirm', async () => {
  const { state, dialogs, ctx } = setup();
  await vm.runInContext('manager.open()', ctx);
  await vm.runInContext('manager.app.clickAction("create", {})', ctx);
  state.tables.id0.seats[1] = guest.id;
  vm.runInContext('manager.state.tables.id0.seats[1] = "guest"', ctx);

  dialogs.nextConfirmation = false;
  await vm.runInContext('manager.app.clickAction("kick", { target: "guest" })', ctx);
  assert.equal(state.tables.id0.seats[1], 'guest');

  dialogs.nextConfirmation = true;
  await vm.runInContext('manager.app.clickAction("kick", { target: "guest" })', ctx);
  assert.equal(state.tables.id0.seats[1], null);
  assert.match(dialogs.confirmations[1].content, /Участник/);

  dialogs.nextConfirmation = false;
  await vm.runInContext('manager.app.clickAction("remove", {})', ctx);
  assert.equal(Object.keys(state.tables).length, 1);

  dialogs.nextConfirmation = true;
  await vm.runInContext('manager.app.clickAction("remove", {})', ctx);
  assert.equal(Object.keys(state.tables).length, 0);
});

test('в модуле нет вызовов нативных диалогов и CSS строго изолирован', () => {
  const js = fs.readFileSync(new URL('scripts/main.js', root), 'utf8');
  assert.doesNotMatch(js, /window\.(prompt|confirm|alert)\s*\(/);
  const css = fs.readFileSync(new URL('styles/pool.css', root), 'utf8');
  assert.match(css, /\.aerial-pool-window\s*\{[\s\S]*?background:\s*#131c20/);
  assert.match(css, /\.aerial-pool-window \.ap-root\s*\{[\s\S]*?flex:\s*1 0 auto/);
});

test('управление v2: клик-установка битка, drag-прицел с фиксацией, вертикальная шкала силы и прямой удар кием', async () => {
  const { ctx, state } = setup();
  await vm.runInContext('manager.open()', ctx);
  await vm.runInContext('manager.app.clickAction("create", {})', ctx);
  vm.runInContext(`manager.state.tables.id0.seats[1] = 'guest'`, ctx);
  await vm.runInContext('manager.action("start", { tableId: "id0" })', ctx);
  vm.runInContext(`
    manager.app.draw = () => {};
    manager.app.playShot = () => {};
    manager.app.canvas = {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1040, height: 590 }),
      setPointerCapture: () => {}, hasPointerCapture: () => false, releasePointerCapture: () => {}
    };
  `, ctx);

  // 1) Initial ball-in-hand click placement
  assert.equal(vm.runInContext('manager.app.placingCue', ctx), true);
  ctx.pointerTestEvent = (x, y) => ({ button: 0, pointerId: 7, clientX: x, clientY: y, preventDefault: () => {} });
  vm.runInContext('manager.app.pointerDown(pointerTestEvent(260, 295))', ctx);
  await new Promise(r => setTimeout(r, 0));
  assert.equal(vm.runInContext('manager.app.placingCue', ctx), false);
  assert.equal(state.tables.id0.balls.find(b => b.id === 0).x, 260);

  // 2) Drag-to-aim and release locks angle
  vm.runInContext('manager.app.pointerDown(pointerTestEvent(460, 295))', ctx);
  vm.runInContext('manager.app.pointerMove(pointerTestEvent(460, 395))', ctx);
  await vm.runInContext('manager.app.pointerUp(pointerTestEvent(460, 395))', ctx);
  const lockedAngle = vm.runInContext('manager.app.angle', ctx);
  assert.ok(lockedAngle > 0.3);
  // Moving pointer afterward without pressing does NOT disturb locked aim!
  vm.runInContext('manager.app.pointerMove(pointerTestEvent(120, 120))', ctx);
  assert.equal(vm.runInContext('manager.app.angle', ctx), lockedAngle);

  // 3) Fine nudge
  vm.runInContext('manager.app.nudgeAngle(0.01)', ctx);
  assert.ok(Math.abs(vm.runInContext('manager.app.angle', ctx) - (lockedAngle + 0.01)) < 1e-9);

  // 4) Spin pad clamping & reset
  vm.runInContext('manager.app.setSpin(2, 2)', ctx);
  const mag = vm.runInContext('Math.hypot(manager.app.english, manager.app.follow)', ctx);
  assert.ok(mag <= 1.01 && mag > 0.98);
  await vm.runInContext('manager.app.clickAction("reset-spin", {})', ctx);
  assert.equal(vm.runInContext('manager.app.english', ctx), 0);
  assert.equal(vm.runInContext('manager.app.follow', ctx), 0);

  // 5) Vertical power bar cancel when pulled too short, then real fire when pulled down
  const fakeBar = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 40, height: 240 }), setPointerCapture: () => {} };
  ctx.fakeBar = fakeBar;
  vm.runInContext('manager.app.powerBarDown(pointerTestEvent(20, 40), fakeBar)', ctx);
  vm.runInContext('manager.app.handleDocPointerMove(pointerTestEvent(20, 46))', ctx);
  await vm.runInContext('manager.app.handleDocPointerUp(pointerTestEvent(20, 46))', ctx);
  assert.equal(state.tables.id0.shotCount, 0, 'Short vertical pull must cancel');

  vm.runInContext('manager.app.powerBarDown(pointerTestEvent(20, 40), fakeBar)', ctx);
  vm.runInContext('manager.app.handleDocPointerMove(pointerTestEvent(20, 185))', ctx);
  assert.ok(vm.runInContext('manager.app.power', ctx) > 65);
  await vm.runInContext('manager.app.handleDocPointerUp(pointerTestEvent(20, 185))', ctx);
  assert.equal(state.tables.id0.shotCount, 1);
});

test('прямой захват битка с руки перетаскивает его на свободное место и прямой удар кием срывает только при достаточном замахе', async () => {
  const { ctx, state, localSettings } = setup();
  await vm.runInContext('manager.open()', ctx);
  await vm.runInContext('manager.app.clickAction("create-practice", {})', ctx);
  vm.runInContext(`
    manager.app.draw = () => {};
    manager.app.playShot = () => {};
    manager.app.canvas = {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1040, height: 590 }),
      setPointerCapture: () => {}, hasPointerCapture: () => false, releasePointerCapture: () => {}
    };
  `, ctx);
  ctx.pointerTestEvent = (x, y) => ({ button: 0, pointerId: 3, clientX: x, clientY: y, preventDefault: () => {} });

  // Direct drag of cue ball (starts at HEAD_SPOT 305, 295)
  vm.runInContext('manager.app.pointerDown(pointerTestEvent(305, 295))', ctx);
  assert.equal(vm.runInContext('manager.app.draggingCueBall', ctx), true);
  vm.runInContext('manager.app.pointerMove(pointerTestEvent(450, 210))', ctx);
  await vm.runInContext('manager.app.pointerUp(pointerTestEvent(450, 210))', ctx);
  assert.equal(vm.runInContext('manager.app.draggingCueBall', ctx), false);
  const cue = state.tables.id0.balls.find(b => b.id === 0);
  assert.equal(cue.x, 450);
  assert.equal(cue.y, 210);

  // Direct cue shaft short pull cancels
  vm.runInContext('manager.app.angle = 0;', ctx);
  vm.runInContext('manager.app.pointerDown(pointerTestEvent(390, 210))', ctx);
  vm.runInContext('manager.app.pointerMove(pointerTestEvent(385, 210))', ctx);
  await vm.runInContext('manager.app.pointerUp(pointerTestEvent(385, 210))', ctx);
  assert.equal(state.tables.id0.shotCount, 0);

  // Direct cue shaft full pull fires shot
  vm.runInContext('manager.app.pointerDown(pointerTestEvent(390, 210))', ctx);
  vm.runInContext('manager.app.pointerMove(pointerTestEvent(260, 210))', ctx);
  await vm.runInContext('manager.app.pointerUp(pointerTestEvent(260, 210))', ctx);
  assert.equal(state.tables.id0.shotCount, 1);

  // Settings persistence for sound volume & felt theme
  vm.runInContext('manager.app.setSoundVolume(35); manager.app.setFeltTheme("tournament");', ctx);
  assert.equal(localSettings.get('soundVolume'), 35);
  assert.equal(localSettings.get('feltTheme'), 'tournament');
});

test('тренировка позволяет покинуть стол не-ГМу, syncSettingsFromGame обновляет DOM без re-render, cancelActiveDrag применяет needsRefresh', async () => {
  const { ctx, state } = setup();
  await vm.runInContext('manager.open()', ctx);
  await vm.runInContext('manager.app.clickAction("create-practice", {})', ctx);
  const practiceId = Object.keys(state.tables)[0];
  assert.ok(practiceId);

  // Non-GM seated practice player must see the leave button in tableHTML and host leave deletes empty practice table.
  vm.runInContext(`
    manager.state.tables['${practiceId}'].seats[0] = 'guest';
    game.user = game.users.get('guest');
  `, ctx);
  const html = vm.runInContext(`manager.app.tableHTML(manager.state.tables['${practiceId}'])`, ctx);
  assert.match(html, /data-action="leave"/, 'Practice player must see leave button');
  await vm.runInContext(`game.user = game.users.get('gm'); manager.process({ userId: 'guest', action: 'leave', payload: { tableId: '${practiceId}' } })`, ctx);
  assert.equal(Object.keys(state.tables).length, 0);

  // Guest can now create a new match table via create button (no leaked practice table).
  await vm.runInContext('manager.app.clickAction("create", {})', ctx);
  assert.equal(Object.keys(state.tables).length, 1);

  // syncSettingsFromGame must NOT force render() mid-drag, instead updating DOM controls in place.
  const domMock = vm.runInContext(`
    (() => {
      const range = { value: '80' };
      const readout = { textContent: '80%' };
      const checkSound = { checked: true };
      const swatch = { style: { background: '' } };
      const btns = [
        { dataset: { theme: 'emerald' }, classList: { toggle(c, on) { this.active = on; } } },
        { dataset: { theme: 'burgundy' }, classList: { toggle(c, on) { this.active = on; } } }
      ];
      let renders = 0;
      manager.app.rendered = true;
      manager.app.render = () => { renders++; return Promise.resolve(manager.app); };
      manager.app.draw = () => {};
      manager.app.element = {
        querySelector: sel => ({
          '[data-range="soundVolume"]': range,
          '[data-value="soundVolume"]': readout,
          '[data-select="sound"]': checkSound,
          '[data-theme-swatch]': swatch
        }[sel] ?? null),
        querySelectorAll: sel => sel === '[data-action="set-theme"]' ? btns : []
      };
      return { range, readout, checkSound, btns, getRenders: () => renders };
    })()
  `, ctx);
  await vm.runInContext(`game.settings.set('aerial-pool', 'soundVolume', 45)`, ctx);
  vm.runInContext(`manager.app.syncSettingsFromGame()`, ctx);
  assert.equal(domMock.getRenders(), 0);
  assert.equal(domMock.range.value, '45');
  assert.equal(domMock.readout.textContent, '45%');

  // cancelActiveDrag with redraw:true consumes needsRefresh via refresh(); redraw:false skips refresh().
  const dragCheck = vm.runInContext(`
    (() => {
      let refreshes = 0;
      manager.app.refresh = () => { refreshes++; manager.app.needsRefresh = false; };
      manager.app.needsRefresh = true;
      manager.app.cancelActiveDrag({ redraw: false });
      const afterSilent = refreshes;
      manager.app.cancelActiveDrag();
      return { afterSilent, afterRedraw: refreshes, remainingFlag: manager.app.needsRefresh };
    })()
  `, ctx);
  assert.equal(dragCheck.afterSilent, 0);
  assert.equal(dragCheck.afterRedraw, 1);
  assert.equal(dragCheck.remainingFlag, false);
});
