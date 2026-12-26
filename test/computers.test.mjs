// COMPUTERS tab (shadow90): registry, code entry, connect validation, and the settings-panel input
// intercept. main.js is a browser module, so its input functions are extracted from source and run
// against stub state (same approach as the other source-level guards).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  COMPUTERS_KEY, loadComputers, findComputer, registerComputer, cycleCodeChar, connectComputer,
  LAPTOP_CODE_ALPHABET, makeLaptopCode, laptopComputer, clamp, mirrorComputer, pushComputers, remoteFindComputer,
} from '../js/util.js';

const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8');

function memStorage(init = {}) {
  const m = new Map(Object.entries(init));
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), raw: m };
}

test('registry: ENTER LAPTOP code becomes a computer with a stable 4-digit server number', () => {
  const st = memStorage();
  const a = registerComputer(st, '123456');
  assert.equal(a.code, '123456');
  assert.ok(Number.isInteger(a.server) && a.server >= 1000 && a.server <= 9999);
  // registry hit: same computer, same server number, no duplicate entry
  const again = registerComputer(st, '123456');
  assert.equal(again.server, a.server);
  assert.equal(loadComputers(st).length, 1);
  // persisted as JSON [{code, server}] under mrh-computers; a "reload" (fresh read) sees it
  assert.equal(COMPUTERS_KEY, 'mrh-computers');
  assert.deepEqual(JSON.parse(st.raw.get('mrh-computers')), [{ code: '123456', server: a.server }]);
  const reloaded = memStorage({ 'mrh-computers': st.raw.get('mrh-computers') });
  assert.deepEqual(findComputer(reloaded, '123456'), a);
  assert.equal(registerComputer(reloaded, '123456').server, a.server);
});

test('registry: different computers get different server numbers (even when the RNG collides)', () => {
  const st = memStorage();
  const seq = [0.5, 0.5, 0.5, 0.1];   // second computer first draws the same number, must redraw
  let i = 0;
  const rand = () => seq[i++ % seq.length];
  const a = registerComputer(st, '111111', rand);
  const b = registerComputer(st, '222222', rand);
  assert.notEqual(a.server, b.server);
  for (let k = 0; k < 200; k++) registerComputer(st, makeLaptopCode());
  assert.equal(new Set(loadComputers(st).map((c) => c.server)).size, loadComputers(st).length, 'all unique');
});

test('registry: corrupt or foreign storage reads as empty, never throws', () => {
  assert.deepEqual(loadComputers(memStorage({ 'mrh-computers': '{not json' })), []);
  assert.deepEqual(loadComputers(memStorage({ 'mrh-computers': '{"a":1}' })), []);
  assert.deepEqual(loadComputers(memStorage({ 'mrh-computers': '[{"code":"X"},null,{"code":"ABCDEF","server":1234},{"code":"654321","server":4321}]' })),
    [{ code: '654321', server: 4321 }]);
  assert.equal(findComputer(memStorage(), '654321'), null);
});

test('code entry: slot cycling walks the ten digits both ways and wraps', () => {
  let c = '0';
  const seen = [c];
  for (let i = 1; i < LAPTOP_CODE_ALPHABET.length; i++) seen.push((c = cycleCodeChar(c, 1)));
  assert.equal(seen.join(''), '0123456789');
  assert.equal(cycleCodeChar('9', 1), '0');
  assert.equal(cycleCodeChar('0', -1), '9');
  assert.equal(cycleCodeChar('5', -1), '4');
});

test('laptop view: repeated presses return the SAME computer, registry stays length 1', () => {
  const st = memStorage();
  const a = laptopComputer(st);
  assert.match(a.code, /^\d{6}$/);
  for (let i = 0; i < 3; i++) assert.deepEqual(laptopComputer(st), a);
  assert.equal(loadComputers(st).length, 1);
  const reloaded = memStorage({ 'mrh-computers': st.raw.get('mrh-computers') });
  assert.deepEqual(laptopComputer(reloaded), a);
  assert.equal(loadComputers(reloaded).length, 1);
});

test('registry: legacy alphanumeric entries are dropped on load, numeric kept', () => {
  const st = memStorage({ 'mrh-computers': '[{"code":"K7M2QX","server":1111},{"code":"482916","server":2222}]' });
  assert.deepEqual(loadComputers(st), [{ code: '482916', server: 2222 }]);
  assert.deepEqual(laptopComputer(st), { code: '482916', server: 2222 });
});

test('connect validation: unknown code fails, known code connects, re-connect is "already"', () => {
  const st = memStorage();
  const comp = registerComputer(st, '482916');
  const connected = new Map();
  assert.deepEqual(connectComputer(connected, st, '999999'), { ok: false });
  const r = connectComputer(connected, st, '482916');
  assert.equal(r.ok, true);
  assert.equal(r.already, false);
  assert.equal(r.computer.server, comp.server);
  connected.set('482916', {});
  assert.equal(connectComputer(connected, st, '482916').already, true);
});

// -- settings-panel intercept: the real functions from main.js against stub state --
function extractFn(name) {
  const m = main.match(new RegExp('function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}\\n'));
  assert.ok(m, name);
  return m[0];
}
function makePanel(storage, fetchStub = async () => ({ ok: true, json: async () => ({ found: false }) })) {
  const spawned = [];
  const src = ['settingsComputerInput', 'settingsComputerKey', 'settingsComputerStick', 'submitComputerCode'].map(extractFn).join('\n');
  const keyActs = main.match(/const COMPUTER_KEY_ACTS = \{[^}]*\};/)[0];
  const f = new Function('d', `
    let settingsCursor = 0, settingsTab = 'main', computerEntry = null, computerStatus = '';
    let settingsStickWasZero = true, settingsDownHeld = 0, settingsDownAcc = 0, settingsSideDir = 0, settingsSideHeld = 0, settingsSideAcc = 0;
    const { clamp, cycleCodeChar, LAPTOP_CODE_ALPHABET, connectComputer, localStorage, computerScreens, spawnComputerScreen, updateSettingsPanel, mirrorComputer, remoteFindComputer, fetch } = d;
    const SETTINGS_TABS = ['main', 'computers', 'lighting'];
    function stepMonLight() {}
    ${keyActs}
    ${src}
    return {
      input: settingsComputerInput, key: settingsComputerKey, stick: settingsComputerStick,
      st: () => ({ settingsCursor, settingsTab, computerEntry, computerStatus, settingsStickWasZero }),
      setCursor: (c) => { settingsCursor = c; },
    };`);
  const computerScreens = new Map();
  const p = f({
    clamp, cycleCodeChar, LAPTOP_CODE_ALPHABET, connectComputer, localStorage: storage, computerScreens, mirrorComputer, remoteFindComputer, fetch: fetchStub,
    spawnComputerScreen: (c) => { spawned.push(c); return { code: c.code }; }, updateSettingsPanel: () => {},
  });
  return { p, spawned, computerScreens };
}

test('tab row: up from MAIN row 0 reaches it, left/right switches tabs, down returns to row 0', () => {
  const { p } = makePanel(memStorage());
  assert.equal(p.input('down'), false, 'MAIN rows keep their own down');
  assert.equal(p.input('left'), false, 'MAIN rows keep their own adjust');
  assert.equal(p.input('select'), false, 'MAIN rows keep their own select');
  assert.equal(p.input('cancel'), false, 'Escape still closes the panel');
  p.setCursor(5);
  assert.equal(p.input('up'), false, 'MAIN up below row 0 is the unchanged clamp logic');
  p.setCursor(0);
  assert.equal(p.input('up'), true);
  assert.equal(p.st().settingsCursor, -1);
  assert.equal(p.input('up'), true, 'nothing above the tab row');
  assert.equal(p.st().settingsCursor, -1);
  assert.equal(p.input('right'), true);
  assert.equal(p.st().settingsTab, 'computers');
  assert.equal(p.input('left'), true);
  assert.equal(p.st().settingsTab, 'main');
  assert.equal(p.input('select'), true, 'trigger on the tab row does nothing to MAIN rows');
  assert.equal(p.input('down'), true);
  assert.equal(p.st().settingsCursor, 0);
  assert.equal(p.st().settingsTab, 'main');
});

test('COMPUTERS tab: exactly one button row; down cannot leave it; status line is not a row', () => {
  const { p } = makePanel(memStorage());
  p.setCursor(-1);
  p.input('right');
  p.input('down');
  assert.equal(p.st().settingsCursor, 0);
  for (let i = 0; i < 5; i++) assert.equal(p.input('down'), true);
  assert.equal(p.st().settingsCursor, 0, 'no second row to move to');
  assert.equal(p.input('left'), true);
  assert.equal(p.input('right'), true);
  assert.equal(p.st().settingsTab, 'computers', 'left/right only switches tabs from the tab row');
  assert.equal(p.input('up'), true);
  assert.equal(p.st().settingsCursor, -1);
  const draw = extractFn('drawComputersTab');
  assert.equal((draw.match(/fillText\('ADD COMPUTER'/g) || []).length, 1);
});

test('code entry: cycle/move slots, unknown code errors and spawns nothing, known code connects once, X cancels', async () => {
  const st = memStorage();
  const comp = registerComputer(st, '120005');
  const { p, spawned, computerScreens } = makePanel(st);
  p.setCursor(-1); p.input('right'); p.input('down');
  // X/Escape cancels cleanly back to the COMPUTERS tab
  p.input('select');
  assert.deepEqual(p.st().computerEntry.slots.join(''), '000000');
  assert.equal(p.input('cancel'), true);
  assert.equal(p.st().computerEntry, null);
  assert.equal(p.st().settingsTab, 'computers');
  assert.equal(p.st().settingsCursor, 0);
  // enter an unknown code
  p.input('select');
  p.input('up');                                   // slot 0: 0 -> 1
  p.input('select');
  await new Promise((r) => setTimeout(r, 0));      // server lookup (stub: not found) settles
  assert.equal(p.st().computerEntry.error, 'NO COMPUTER WITH THAT CODE (ENTERED 100000)');
  assert.equal(spawned.length, 0);
  assert.equal(computerScreens.size, 0);
  assert.equal(p.st().computerStatus, '');
  // fix it via slot cycling: 1 2 0 0 0 5
  p.input('right'); p.input('up'); p.input('up');  // slot 1: 0 -> 2
  assert.equal(p.st().computerEntry.error, '', 'editing clears the error');
  for (let i = 0; i < 4; i++) p.input('right');
  for (let i = 0; i < 5; i++) p.input('up');       // slot 5: 0 -> 5
  assert.equal(p.st().computerEntry.slots.join(''), '120005');
  for (let i = 0; i < 9; i++) p.input('right');
  assert.equal(p.st().computerEntry.slot, 5, 'slot index clamps');
  assert.equal(p.input('select'), true);
  assert.equal(p.st().computerEntry, null, 'back to the COMPUTERS tab');
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].server, comp.server);
  assert.match(p.st().computerStatus, new RegExp('^CONNECTED 120005 - SERVER ' + comp.server + '$'));
  // re-connect: reports the existing connection, no second panel
  p.input('select');
  for (const ch of '120005') p.key({ code: 'Digit' + ch, key: ch });
  p.key({ code: 'Enter', key: 'Enter' });
  assert.equal(spawned.length, 1);
  assert.match(p.st().computerStatus, /^ALREADY CONNECTED 120005/);
});

test('keyboard + stick share the path; stick hold-repeat cannot reach MAIN rows from tab row / COMPUTERS', () => {
  const { p } = makePanel(memStorage());
  // MAIN row 1 held right: stick is NOT consumed (MAIN adjusts as before)
  p.setCursor(1);
  assert.equal(p.stick(0.9, 0), false);
  assert.equal(p.st().settingsStickWasZero, true, 'MAIN latch untouched');
  // MAIN row 0: only the up edge is consumed
  p.setCursor(0);
  assert.equal(p.stick(0, 0.9), false, 'down from row 0 is MAIN logic');
  assert.equal(p.stick(0.9, 0), false);
  assert.equal(p.stick(0, -0.9), true);
  assert.equal(p.st().settingsCursor, -1);
  // held: no repeat, latch requires release
  assert.equal(p.stick(0, -0.9), true);
  assert.equal(p.stick(0.9, 0), true);
  assert.equal(p.st().settingsTab, 'main', 'no edge without passing through rest');
  assert.equal(p.stick(0, 0), true);
  assert.equal(p.stick(0.9, 0), true);
  assert.equal(p.st().settingsTab, 'computers');
  // Escape on the tab row / COMPUTERS tab still closes the panel (not consumed); in entry it cancels
  assert.equal(p.key({ code: 'Escape', key: 'Escape' }), false);
  assert.equal(p.key({ code: 'KeyZ', key: 'z' }), false, 'stray keys outside entry fall to the MAIN handler (ignored there)');
});

test('MAIN row logic untouched: intercepts are single guarded entry points; MAIN code has no computer state', () => {
  assert.ok(main.includes("  if (settingsPanelOpen) {\n    if (settingsComputerKey(e)) return;"));
  assert.ok(main.includes("if (triggerDown && !settingsTriggerWasDown && settingsPanelOpen && !settingsComputerInput('select')) {"));
  assert.ok(main.includes('if (settingsPanelOpen && gp.axes.length >= 4 && !settingsComputerStick(gp.axes[2], gp.axes[3])) {'));
  for (const name of ['adjustSettingValue']) assert.ok(!/computer|settingsTab/i.test(extractFn(name)), name);
  const upd = extractFn('updateSettingsPanel');
  const rowsPart = upd.slice(upd.indexOf("ctx.clearRect(0, 0, W, H);"));
  assert.ok(!/computer|settingsTab/i.test(rowsPart), 'MAIN drawing below the tab branch is untouched');
  // outside the COMPUTERS block the intercept is entered from exactly 4 places: key, X button, trigger, stick
  const blkStart = main.indexOf('// One input path for controllers and keyboard'), blkEnd = main.indexOf('function submitComputerCode');
  const outside = main.slice(0, blkStart) + main.slice(blkEnd);
  assert.equal((outside.match(/settingsComputer(Input|Key|Stick)\(/g) || []).length, 4);
});

test('new source is ASCII-only', () => {
  const util = readFileSync(new URL('../js/util.js', import.meta.url), 'utf8');
  const blk = main.slice(main.indexOf('function settingsComputerInput'), main.indexOf('// Debug handle for console-driven'));
  for (const [n, s] of [['COMPUTERS block', blk], ['util registry', util.slice(util.indexOf('// Computer registry'))]]) {
    assert.ok(/^[\x00-\x7f]*$/.test(s), n);
  }
});

// -- server-backed registry (shadow101): stubbed fetch, no real network --
const tick = () => new Promise((r) => setTimeout(r, 0));
const typeCode = (p, code) => { p.input('select'); for (const ch of code) p.key({ code: 'Digit' + ch, key: ch }); p.key({ code: 'Enter', key: 'Enter' }); };
const toTab = (p) => { p.setCursor(-1); p.input('right'); p.input('down'); };
const jsonRes = (o, ok = true) => ({ ok, json: async () => o });

test('server registry: local hit connects without touching the network', () => {
  const st = memStorage();
  registerComputer(st, '246801');
  let calls = 0;
  const { p, spawned } = makePanel(st, async () => { calls++; return jsonRes({ found: false }); });
  toTab(p); typeCode(p, '246801');
  assert.equal(calls, 0);
  assert.equal(spawned.length, 1);
  assert.match(p.st().computerStatus, /^CONNECTED 246801/);
});

test('server registry: local miss + server hit connects and mirrors into the local registry', async () => {
  const st = memStorage();
  const urls = [];
  const { p, spawned } = makePanel(st, async (u) => { urls.push(u); return jsonRes({ found: true, server: 4321 }); });
  toTab(p); typeCode(p, '135790');
  assert.equal(p.st().computerEntry.pending, true);
  typeCode(p, '135790');                           // extra submit while pending is ignored
  await tick();
  assert.deepEqual(urls, ['/computers?code=135790']);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].server, 4321);
  assert.equal(p.st().computerEntry, null);
  assert.deepEqual(findComputer(st, '135790'), { code: '135790', server: 4321 });
  assert.match(p.st().computerStatus, /^CONNECTED 135790 - SERVER 4321$/);
});

test('server registry: server miss keeps the NO COMPUTER error; network/HTTP failure says SERVER UNREACHABLE', async () => {
  let p = makePanel(memStorage(), async () => jsonRes({ found: false })).p;
  toTab(p); typeCode(p, '111222'); await tick();
  assert.equal(p.st().computerEntry.error, 'NO COMPUTER WITH THAT CODE (ENTERED 111222)');
  p = makePanel(memStorage(), async () => { throw new TypeError('network'); }).p;
  toTab(p); typeCode(p, '111222'); await tick();
  assert.equal(p.st().computerEntry.error, 'SERVER UNREACHABLE');
  assert.equal(p.st().computerEntry.pending, false, 'can retry');
  p = makePanel(memStorage(), async () => jsonRes({}, false)).p;
  toTab(p); typeCode(p, '111222'); await tick();
  assert.equal(p.st().computerEntry.error, 'SERVER UNREACHABLE');
});

test('server registry: push payload shape, failures are silent, mirror never duplicates', async () => {
  const sent = [];
  pushComputers(async (u, o) => { sent.push([u, o]); throw new Error('down'); }, [{ code: '222333', server: 1234 }]);
  pushComputers(() => { throw new Error('sync'); }, [{ code: '222333', server: 1234 }]);
  await tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], '/computers');
  assert.equal(sent[0][1].method, 'POST');
  assert.deepEqual(JSON.parse(sent[0][1].body), { code: '222333', server: 1234 });
  const st = memStorage();
  mirrorComputer(st, { code: '222333', server: 1234 });
  mirrorComputer(st, { code: '222333', server: 9999 });
  assert.deepEqual(loadComputers(st), [{ code: '222333', server: 1234 }]);
  assert.deepEqual(await remoteFindComputer(async () => jsonRes({ found: true, server: 'x' }), '222333'), { found: false });
});

test('server.py validates code format and caps the registry (real handler, temp dir)', async () => {
  const { spawnSync } = await import('node:child_process');
  const py = `
import json, os, sys, tempfile, io
sys.path.insert(0, '.')
import server
d = tempfile.mkdtemp()
server.DATA_DIR = d; server.COMPUTERS_FILE = os.path.join(d, 'c.json')
assert not server.CODE_RE.match('12345a') and not server.CODE_RE.match('1234567') and not server.CODE_RE.match('12345') and not server.CODE_RE.match('123456\\n')
for i in range(70): server.register_computer('%06d' % i, 1000 + i)
server.register_computer('000069', 5000)
lst = server.load_computers()
assert len(lst) == 64 and lst[0]['code'] == '000006' and lst[-1] == {'code': '000069', 'server': 5000}, lst[:2]
assert sum(c['code'] == '000069' for c in lst) == 1
print('ok')`;
  const r = spawnSync('python3', ['-c', py], { cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8' });
  assert.equal(r.stdout.trim(), 'ok', r.stderr);
});
