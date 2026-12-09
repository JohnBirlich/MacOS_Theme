// Runs the real functions from MacOSify.ps1 against an in-memory registry and
// file system, then asserts on the observable effects.
//
//   node tests/run-tests.js
//
// Exit code 0 means every check passed.

'use strict';
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');
const path = require('path');
const { Interpreter, Scope, PSObject, PSArray, makePSArray, toStr, truthy } = require('./ps/interp');
const { Parser, tokenize } = require('./ps/parser');
const { Registry, MemoryFs, buildHost } = require('./ps/host');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'MacOSify.ps1');
// PowerShell accepts (and prefers, for 5.1 and CJK) a UTF-8 BOM; the lexer
// must not choke on it.
const SOURCE = fs.readFileSync(SCRIPT, 'utf8').replace(/^\uFEFF/, '');

let passed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    passed++;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (err) {
    failures.push({ name, err });
    process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`);
  }
}

// Some checks need a POSIX shell. Windows runners have no bash, and skipping
// them silently would be exactly the kind of quiet gap this project is trying
// to stop shipping - so each one says how far it got.
function note(message) {
  process.stdout.write(`       note ${message}\n`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message || 'assertion failed');
}

function assertEqual(actual, expected, message) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message || 'not equal'}: got ${a}, expected ${e}`);
}

// ---------------------------------------------------------------------------
// Boot: parse the script once, then create a fresh interpreter per scenario.
// ---------------------------------------------------------------------------

const AST = (() => {
  const parser = new Parser(tokenize(SOURCE));
  return parser.parseProgram();
})();

function boot(options = {}) {
  const host = buildHost(options);
  const interp = new Interpreter({ host });
  interp.host = host;
  const envScope = interp.globals;

  // $env:NAME lookups go through the interpreter-wide environment scope
  for (const [k, v] of Object.entries(host.env)) {
    envScope.set('env:' + k, v);
  }
  // automatics the script expects from PowerShell
  envScope.vars.set('psscriptroot', options.scriptRoot || ROOT);
  envScope.vars.set('pscommandpath', path.join(ROOT, 'MacOSify.ps1'));
  envScope.vars.set('myinvocation', { InvocationName: '&' });

  // The script reads its translations from lang\ next to itself. On a real
  // machine those are ordinary files, so copy them into the in-memory file
  // system under the same root the script believes it runs from.
  seedLangFiles(host, options.scriptRoot || ROOT);

  // Run the script's own top-level statements (constants, $script:* setup)
  // but never the entry point at the bottom. Each statement gets its own block
  // scope so a stray `if` does not swallow the rest of the file.
  for (const stmt of AST.body) {
    if (isEntryPoint(stmt)) continue;
    try {
      interp.execBlock([stmt], envScope);
    } catch (err) {
      throw new Error(`Top-level setup failed at line ${firstLine(stmt)}: ${err.message}`);
    }
  }

  // Swap the real registry provider for the in-memory double after the script
  // has built its own, so the suite can inspect reads and writes.
  envScope.vars.set('registry', makeRegistryProvider(host.registry, host.config));
  envScope.set('script:Registry', envScope.vars.get('registry'));

  return { interp, host, scope: envScope };
}

// The app talks to $script:Registry with a small verb contract; back it with
// the in-memory Registry so the suite can inspect reads and writes.
function makeRegistryProvider(reg, config) {
  const cfg = config || {};
  // A key that refuses to be deleted: the adapter must notice, and the restore
  // must keep it in the journal instead of claiming it is gone.
  const removalBlocked = (key) => (cfg.keyRemoveFails || [])
    .some((prefix) => String(key).toUpperCase().startsWith(String(prefix).toUpperCase()));
  const provider = new PSObject([
    ['Name', 'memory'],
    ['Get', (key, name) => {
      const entry = reg.get(key, name);
      if (!entry) return null;
      return new PSObject([['Kind', entry.Kind], ['Value', entry.Value]]);
    }],
    ['Set', (key, name, kind, value) => { reg.set(key, name, kind, value); }],
    ['Remove', (key, name) => { reg.remove(key, name); }],
    ['KeyExists', (key) => reg.keyExists(key)],
    ['GetValueNames', (key) => makePSArray(reg.valueNames(key))],
    ['GetSubKeyNames', (key) => makePSArray(reg.subKeyNames(key))],
    ['EnsureKey', (key) => { reg.ensure(key); }],
    ['RemoveKey', (key) => {
      if (removalBlocked(key)) throw new PSThrow(`Cannot delete key '${key}': access denied.`);
      reg.removeKey(key);
      if (reg.keyExists(key)) throw new PSThrow(`The registry key ${key} could not be removed.`);
    }],
  ]);
  return provider;
}

// lang\<code>.txt is loaded by the app with Get-Content; put the real files
// into the fake file system at <scriptRoot>\lang\<code>.txt.
function seedLangFiles(host, scriptRoot) {
  const dir = path.join(ROOT, 'lang');
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.txt')) continue;
    host.fs.write(path.join(scriptRoot, 'lang', name), fs.readFileSync(path.join(dir, name), 'utf8'));
  }
}

function firstLine(node) {
  const walk = (n) => {
    if (!n || typeof n !== 'object') return null;
    if (typeof n.line === 'number') return n.line;
    for (const key of Object.keys(n)) {
      if (key === 'closure') continue;
      const found = walk(n[key]);
      if (found) return found;
    }
    return null;
  };
  return walk(node) || '?';
}

function isEntryPoint(stmt) {
  // `if ($MyInvocation.InvocationName -ne '.') { ... }`
  if (stmt.type !== 'if' || !stmt.cond) return false;
  const text = JSON.stringify(stmt.cond);
  return text.includes('MyInvocation') || text.includes('myinvocation');
}

function call(ctx, name, named = {}, positional = []) {
  // parameter names are case-insensitive in PowerShell
  const namedLower = {};
  for (const [k, v] of Object.entries(named)) namedLower[k.toLowerCase()] = v;
  named = namedLower;
  const fn = ctx.scope.get(name);
  if (!fn || !fn.__function) throw new Error(`Function ${name} was not defined by the script`);
  const scope = new Scope(ctx.scope, 'function');
  const params = fn.node.params || [];
  for (const p of params) {
    const key = p.name.toLowerCase();
    let value;
    if (named[key] !== undefined) value = named[key];
    else if (positional.length) value = positional.shift();
    else value = p.defaultValue !== undefined ? ctx.interp.evalNode(p.defaultValue, ctx.scope) : undefined;
    if (value === undefined && p.defaultValue !== undefined) {
      // optional parameter: PowerShell fills in the declared default
      value = ctx.interp.evalNode(p.defaultValue, ctx.scope);
    }
    if (value === undefined) {
      if (!/\(mandatory\)/i.test(p.type || '')) { scope.vars.set(key, null); continue; }
      throw new Error(`test harness: no value for parameter $${p.name} of ${name}`);
    }
    if (/switch/i.test(p.type) && value === undefined) value = false;
    if (/\[int\]/i.test(p.type) && value !== undefined && typeof value !== 'boolean') value = Number(value);
    if (/\[string\]/i.test(p.type) && value !== undefined && typeof value !== 'boolean') value = toStr(value);
    if (value === undefined && /\(mandatory\)/i.test(p.type || '')) {
      throw new Error(`missing mandatory parameter $${p.name}`);
    }
    scope.vars.set(key, value);
  }
  scope.vars.set('args', makePSArray(positional));
  const result = ctx.interp.execBlock(fn.node.body.body, scope);
  if (result && result.__control && result.__control === 'return') return result.value;
  return result;
}

function run(ctx, name, named, positional) {
  return call(ctx, name, named || {}, positional || []);
}

// Invoke-Main reads the script's own param() block (no parameters of its own),
// so the "command line" is seeded into the global scope, exactly as PowerShell
// does before the script body runs.
function runMain(ctx, switches = {}) {
  const defaults = {
    Apply: false, Restore: false, Only: '', Version: false, KeepOpen: false,
    NoElevate: false, NoRestorePoint: false, NoExplorerRestart: false, Merge: false,
    SelfTest: false, Language: '',
  };
  const opts = Object.assign({}, defaults, switches);
  for (const [name, value] of Object.entries(opts)) ctx.scope.vars.set(name.toLowerCase(), value);
  // automatics a real PowerShell session always provides
  ctx.scope.vars.set('pid', 1234);
  return call(ctx, 'Invoke-Main', {}, []);
}

const PERSONALIZE = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize';
const DWM = 'HKCU:\\Software\\Microsoft\\Windows\\DWM';
const ADVANCED = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced';
const SEARCH = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Search';
const DESKTOP = 'HKCU:\\Control Panel\\Desktop';

function seedDefaultMachine(host) {
  // a plausible "fresh Windows with a custom wallpaper" starting point
  host.fs.write('C:\\Users\\tester\\Pictures\\my-wallpaper.jpg', 'PNGDATA');
  host.registry.seed(DESKTOP, 'WallPaper', 'String', 'C:\\Users\\tester\\Pictures\\my-wallpaper.jpg');
  host.registry.seed(DESKTOP, 'WallpaperStyle', 'String', '10');
  host.registry.seed(DESKTOP, 'TileWallpaper', 'String', '0');
  host.registry.seed(PERSONALIZE, 'AppsUseLightTheme', 'DWord', 1);
  host.registry.seed(PERSONALIZE, 'SystemUsesLightTheme', 'DWord', 1);
  host.registry.seed(PERSONALIZE, 'EnableTransparency', 'DWord', 1);
  host.registry.seed(ADVANCED, 'TaskbarAl', 'DWord', 0);
  host.registry.seed(ADVANCED, 'TaskbarDa', 'DWord', 1);
  host.registry.seed(ADVANCED, 'ShowTaskViewButton', 'DWord', 1);
}

// ---------------------------------------------------------------------------
console.log('\nmacOSify test suite\n===================\n');

console.log('Parsing and structure');
check('the script parses completely (68 functions expected)', () => {
  const fnCount = AST.body.filter((s) => s.type === 'function').length;
  assertEqual(fnCount, 68, 'function count');
});

check('the script is UTF-8 with a BOM, so 5.1 reads the localised text correctly', () => {
  const raw = fs.readFileSync(SCRIPT);
  assertEqual([raw[0], raw[1], raw[2]], [0xEF, 0xBB, 0xBF], 'missing UTF-8 BOM');
});

check('the language files are UTF-8 without a BOM and use LF line endings', () => {
  for (const code of ['en', 'ru', 'de', 'zh', 'ja', 'ko']) {
    const raw = fs.readFileSync(path.join(ROOT, 'lang', `${code}.txt`));
    assert(!(raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF), `${code}.txt has a BOM`);
    assert(!raw.includes(0x0D), `${code}.txt has CRLF line endings`);
  }
});

check('the entry point checks -Language before it asks for elevation', () => {
  const langBlock = SOURCE.indexOf('Test-LangCode');
  const mainAt = SOURCE.indexOf('function Invoke-Main');
  assert(langBlock > 0 && langBlock < mainAt, 'language detection lives in the entry path');
});

check('every function the entry point calls exists', () => {
  const names = new Set(AST.body.filter((s) => s.type === 'function').map((s) => s.name));
  for (const required of ['Invoke-Main', 'Invoke-Apply', 'Invoke-Restore', 'Show-Gui', 'Get-Modules', 'Resolve-ModuleIds', 'ConvertTo-AbgrColor', 'Compare-AppVersion', 'Split-RegistryPath']) {
    assert(names.has(required), `missing ${required}`);
  }
});

check('the entry point is guarded so dot-sourcing only defines functions', () => {
  assert(SOURCE.includes("$MyInvocation.InvocationName -ne '.'"), 'missing dot-source guard');
});

console.log('\nColour conversion');
check('macOS blue #0A84FF becomes 0x00FF840A (ABGR, not ARGB)', () => {
  const ctx = boot();
  const value = run(ctx, 'ConvertTo-AbgrColor', { R: 0x0A, G: 0x84, B: 0xFF });
  assertEqual(value, 0x00FF840A, 'ABGR');
  assert(value !== 0x000A84FF, 'red and blue must not be swapped');
});

check('pure red, green and blue map to the expected low bytes', () => {
  const ctx = boot();
  assertEqual(run(ctx, 'ConvertTo-AbgrColor', { R: 255, G: 0, B: 0 }), 0x000000FF, 'red');
  assertEqual(run(ctx, 'ConvertTo-AbgrColor', { R: 0, G: 255, B: 0 }), 0x0000FF00, 'green');
  assertEqual(run(ctx, 'ConvertTo-AbgrColor', { R: 0, G: 0, B: 255 }), 0x00FF0000, 'blue');
});

check('an out of range component is rejected', () => {
  const ctx = boot();
  let threw = false;
  try { run(ctx, 'ConvertTo-AbgrColor', { R: 300, G: 0, B: 0 }); } catch (e) { threw = true; }
  assert(threw, 'expected a throw for R=300');
});

check('ConvertFrom-ColorHex parses #0A84FF', () => {
  const ctx = boot();
  const c = run(ctx, 'ConvertFrom-ColorHex', { Hex: '#0A84FF' });
  assertEqual([c.get('R'), c.get('G'), c.get('B')], [10, 132, 255], 'rgb');
});

console.log('\nRegistry paths');
check('HKCU: resolves to hive HKCU with the full subkey', () => {
  const ctx = boot();
  const r = run(ctx, 'Split-RegistryPath', { Key: 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize' });
  assertEqual(r.get('Hive'), 'HKCU', 'hive');
  assertEqual(r.get('SubKey'), 'Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize', 'subkey');
});

check('a bare hive resolves to an empty subkey', () => {
  const ctx = boot();
  const r = run(ctx, 'Split-RegistryPath', { Key: 'HKCU:' });
  assertEqual(r.get('Hive'), 'HKCU', 'hive');
  assertEqual(r.get('SubKey'), '', 'subkey');
});

check('a trailing backslash does not change the split', () => {
  const ctx = boot();
  const r = run(ctx, 'Split-RegistryPath', { Key: 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\' });
  assertEqual(r.get('Hive'), 'HKLM', 'hive');
  assertEqual(r.get('SubKey'), 'SOFTWARE\\WOW6432Node\\Microsoft', 'subkey');
});

console.log('\nVersion comparison');
check('v1.2.0 is newer than 1.0.0', () => {
  const ctx = boot();
  assertEqual(run(ctx, 'Compare-AppVersion', { Left: 'v1.2.0', Right: '1.0.0' }), 1, 'compare');
});
check('1.0.0 equals v1.0.0', () => {
  const ctx = boot();
  assertEqual(run(ctx, 'Compare-AppVersion', { Left: '1.0.0', Right: 'v1.0.0' }), 0, 'compare');
});
check('1.0 is older than 1.0.1', () => {
  const ctx = boot();
  assertEqual(run(ctx, 'Compare-AppVersion', { Left: '1.0', Right: '1.0.1' }), -1, 'compare');
});
check('10.0.0 is newer than 9.9.9 (numeric, not string, compare)', () => {
  const ctx = boot();
  assertEqual(run(ctx, 'Compare-AppVersion', { Left: '10.0.0', Right: '9.9.9' }), 1, 'compare');
});

console.log('\nModule catalogue');
check('there are seven modules with unique ids', () => {
  const ctx = boot();
  const mods = run(ctx, 'Get-Modules');
  assertEqual(mods.length, 7, 'module count');
  const ids = mods.map((m) => m.get('Id'));
  assertEqual(new Set(ids).size, 7, 'ids are unique');
});

check('the default set is core, taskbar, seelen, translucenttb, mica', () => {
  const ctx = boot();
  const defaults = run(ctx, 'Get-DefaultModuleIds');
  assertEqual(defaults, ['core', 'taskbar', 'seelen', 'translucenttb', 'mica'], 'defaults');
});

check('Resolve-ModuleIds rejects an unknown id', () => {
  const ctx = boot();
  let message = null;
  try { run(ctx, 'Resolve-ModuleIds', { List: 'core,nope' }); } catch (e) { message = e.message; }
  assert(message && message.includes('nope'), 'expected an error naming the bad id');
  assert(message.includes('core'), 'the error should list the valid ids');
});

check('Resolve-ModuleIds trims, lowercases and de-duplicates', () => {
  const ctx = boot();
  const ids = run(ctx, 'Resolve-ModuleIds', { List: ' Core , taskbar;core ' });
  assertEqual(ids, ['core', 'taskbar'], 'ids');
});

check('Resolve-ModuleIds with no list falls back to the defaults', () => {
  const ctx = boot();
  assertEqual(run(ctx, 'Resolve-ModuleIds', { List: '' }), ['core', 'taskbar', 'seelen', 'translucenttb', 'mica'], 'defaults');
});

check('every module has a title, a detail line and an Apply block', () => {
  const ctx = boot();
  for (const m of run(ctx, 'Get-Modules')) {
    assert(toStr(m.get('Title')).length > 0, `${m.get('Id')} has no title`);
    assert(toStr(m.get('Detail')).length > 5, `${m.get('Id')} has no detail`);
    assert(m.get('Apply') && m.get('Apply').__scriptblock, `${m.get('Id')} has no Apply block`);
  }
});

check('only the two optional modules are off by default', () => {
  const ctx = boot();
  const off = run(ctx, 'Get-Modules').filter((m) => !truthy(m.get('Default'))).map((m) => m.get('Id'));
  assertEqual(off, ['powertoys', 'windhawk'], 'off by default');
});

// ---------------------------------------------------------------------------
console.log('\nApply: happy path');
// ---------------------------------------------------------------------------

function applyDefaults(options = {}) {
  const ctx = boot(options);
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  const result = run(ctx, 'Invoke-Apply', {
    ModuleIds: ['core', 'taskbar', 'seelen', 'translucenttb', 'mica'],
    SkipRestorePoint: false,
    SkipExplorerRestart: false,
  });
  return { ctx, result };
}

check('accent colour written is macOS blue in ABGR', () => {
  const { ctx } = applyDefaults();
  const v = ctx.host.registry.get(DWM, 'AccentColor');
  assert(v, 'AccentColor missing');
  assertEqual(v.Value, 0x00FF840A, 'AccentColor');
  assertEqual(ctx.host.registry.get(DWM, 'AccentColorInactive').Value, 0x00FF840A, 'AccentColorInactive');
  assertEqual(ctx.host.registry.get(DWM, 'ColorPrevalence').Value, 1, 'ColorPrevalence');
});

check('dark mode, transparency and the taskbar tweaks are applied', () => {
  const { ctx } = applyDefaults();
  const r = ctx.host.registry;
  assertEqual(r.get(PERSONALIZE, 'AppsUseLightTheme').Value, 0, 'AppsUseLightTheme');
  assertEqual(r.get(PERSONALIZE, 'SystemUsesLightTheme').Value, 0, 'SystemUsesLightTheme');
  assertEqual(r.get(PERSONALIZE, 'EnableTransparency').Value, 1, 'EnableTransparency');
  assertEqual(r.get(ADVANCED, 'TaskbarAl').Value, 1, 'TaskbarAl');
  assertEqual(r.get(ADVANCED, 'TaskbarDa').Value, 0, 'Widgets off');
  assertEqual(r.get(ADVANCED, 'TaskbarMn').Value, 0, 'Chat off');
  assertEqual(r.get(ADVANCED, 'ShowTaskViewButton').Value, 0, 'Task View off');
  assertEqual(r.get(SEARCH, 'SearchboxTaskbarMode').Value, 1, 'search icon');
});

check('the three winget packages are installed and none of the optional ones', () => {
  const { ctx } = applyDefaults();
  assertEqual(ctx.host.calls.packages, ['Seelen.SeelenUI', 'TranslucentTB.TranslucentTB', 'MicaForEveryone.MicaForEveryone'], 'packages');
});

check('a System Restore point is requested once', () => {
  const { ctx } = applyDefaults();
  assertEqual(ctx.host.calls.restorePoints, 1, 'restore points');
});

check('Explorer is restarted once at the end', () => {
  const { ctx } = applyDefaults();
  assertEqual(ctx.host.calls.explorerRestarts, 1, 'explorer restarts');
});

check('the module list reports all five as ok', () => {
  const { result } = applyDefaults();
  assertEqual(result.get('Failed'), 0, 'failures');
  const statuses = result.get('Modules').map((m) => `${m.Id}:${m.Status}`);
  assertEqual(statuses, ['core:ok', 'taskbar:ok', 'seelen:ok', 'translucenttb:ok', 'mica:ok'], 'statuses');
});

check('the wallpaper is set to the bundled Sonoma image', () => {
  const { ctx } = applyDefaults();
  const set = ctx.host.calls.wallpapers;
  assertEqual(set.length, 1, 'wallpaper calls');
  assert(set[0].path.includes('wallpaper-sonoma.jpg'), 'wrong wallpaper path');
});

check('the desktop wallpaper fit style is 10/0 (fill)', () => {
  const { ctx } = applyDefaults();
  assertEqual(ctx.host.registry.get(DESKTOP, 'WallpaperStyle').Value, '10', 'style');
  assertEqual(ctx.host.registry.get(DESKTOP, 'TileWallpaper').Value, '0', 'tile');
});

check('a TranslucentTB acrylic preset is written', () => {
  const { ctx } = applyDefaults();
  const cfg = ctx.host.fs.read('C:\\Users\\tester\\AppData\\Local\\TranslucentTB\\settings.json');
  assert(cfg, 'settings.json missing');
  const parsed = JSON.parse(cfg);
  assertEqual(parsed.desktop_appearance.accent, 'acrylic', 'desktop accent');
  assertEqual(parsed.maximized_window_appearance.accent, 'acrylic', 'maximized accent');
});

check('an existing TranslucentTB config is never overwritten', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  ctx.host.fs.write('C:\\Users\\tester\\AppData\\Local\\TranslucentTB\\settings.json', '{"mine":true}');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['translucenttb'], SkipRestorePoint: true, SkipExplorerRestart: true });
  assertEqual(ctx.host.fs.read('C:\\Users\\tester\\AppData\\Local\\TranslucentTB\\settings.json'), '{"mine":true}', 'config preserved');
});

check('state.json is written and lists the applied modules', () => {
  const { ctx } = applyDefaults();
  const raw = ctx.host.fs.read('C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json');
  assert(raw, 'state.json missing');
  const state = JSON.parse(raw);
  assertEqual(state.Modules, ['core', 'taskbar', 'seelen', 'translucenttb', 'mica'], 'modules');
  assert(state.Values.length >= 10, `expected >= 10 backed-up values, got ${state.Values.length}`);
  assertEqual(state.Wallpaper.OriginalPath, 'C:\\Users\\tester\\Pictures\\my-wallpaper.jpg', 'original wallpaper');
});

check('the original wallpaper is copied into the backup folder', () => {
  const { ctx } = applyDefaults();
  assert(ctx.host.fs.exists('C:\\Users\\tester\\AppData\\Local\\macOSify\\backup\\wallpaper.jpg'), 'wallpaper backup missing');
});

check('activity.log records the run', () => {
  const { ctx } = applyDefaults();
  const log = ctx.host.fs.read('C:\\Users\\tester\\AppData\\Local\\macOSify\\activity.log');
  assert(log && log.includes('Done'), 'activity log missing or incomplete');
});

// ---------------------------------------------------------------------------
console.log('\nApply: resilience');
// ---------------------------------------------------------------------------

check('a failing package install fails one module but keeps the rest', () => {
  const ctx = boot({ config: { packageInstallFails: { 'Seelen.SeelenUI': 1603 } } });
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  const result = run(ctx, 'Invoke-Apply', {
    ModuleIds: ['core', 'seelen', 'translucenttb'],
    SkipRestorePoint: true,
    SkipExplorerRestart: true,
  });
  assertEqual(result.get('Failed'), 1, 'one failure');
  assertEqual(result.get('Modules').map((m) => m.Status), ['ok', 'failed', 'ok'], 'statuses');
  // the core module's work must still be there
  assertEqual(ctx.host.registry.get(DWM, 'AccentColor').Value, 0x00FF840A, 'accent still applied');
});

check('a missing wallpaper asset warns but the rest of the core module still applies', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  // deliberately do NOT create the asset
  const result = run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true });
  assertEqual(result.get('Failed'), 0, 'no failures');
  assertEqual(ctx.host.registry.get(DWM, 'AccentColor').Value, 0x00FF840A, 'accent applied');
  assertEqual(ctx.host.registry.get(PERSONALIZE, 'AppsUseLightTheme').Value, 0, 'dark mode applied');
});

check('an unknown module id is skipped, never a crash', () => {
  const ctx = boot();
  // Invoke-Apply itself never elevates; make sure a bad id is contained.
  const result = run(ctx, 'Invoke-Apply', { ModuleIds: ['bogus'], SkipRestorePoint: true, SkipExplorerRestart: true });
  assertEqual(result.get('Modules')[0].Status, 'skipped', 'unknown module is skipped');
});

check('a declined elevation prompt is reported, not treated as a crash', () => {
  const ctx = boot({ config: { elevationRefused: true } });
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  const code = runMain(ctx, { Apply: true, Only: 'core' });
  assertEqual(code, 1, 'exit code 1 when the user says no to UAC');
  assert(ctx.host.calls.elevated, 'an elevated child was attempted');
});

check('the elevated child inherits -Language, -Only, -Merge and the skip switches', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  runMain(ctx, {
    Apply: true, Only: 'core,taskbar', Language: 'de', NoRestorePoint: true, NoExplorerRestart: true, Merge: true
  });
  const forwarded = ctx.host.calls.elevated.args.join(' ');
  for (const needle of ['-Language', 'de', '-Only', 'core,taskbar', '-Merge', '-NoRestorePoint', '-NoExplorerRestart', '-Apply']) {
    assert(forwarded.includes(needle), `-Language/-Only were forwarded (${needle} missing)`);
  }
});

check('the elevated run is waited for and its exit code becomes ours', () => {
  const ctx = boot({ config: { elevationExitCode: 2 } });
  seedDefaultMachine(ctx.host);
  const code = runMain(ctx, { Apply: true, Only: 'core' });
  assertEqual(code, 2, 'the child exit code is propagated');
  assert(ctx.host.calls.elevatedWaited, 'Start-Process was asked to wait');
});

check('a disabled System Restore point only warns', () => {
  const ctx = boot({ config: { restorePointFails: true } });
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  const result = run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: false, SkipExplorerRestart: true });
  assertEqual(result.get('Failed'), 0, 'apply still succeeds');
  assertEqual(ctx.host.registry.get(DWM, 'AccentColor').Value, 0x00FF840A, 'accent applied');
});

check('a missing WebView2 runtime warns instead of aborting the dock module', () => {
  const ctx = boot({ config: { webView2: false } });
  seedDefaultMachine(ctx.host);
  const result = run(ctx, 'Invoke-Apply', { ModuleIds: ['seelen'], SkipRestorePoint: true, SkipExplorerRestart: true });
  assertEqual(result.get('Failed'), 0, 'module still succeeds');
  assertEqual(ctx.host.calls.packages, ['Seelen.SeelenUI'], 'package installed');
});

check('winget being unavailable is a per-module failure, not a crash', () => {
  const ctx = boot({ config: { wingetAvailable: false } });
  seedDefaultMachine(ctx.host);
  const result = run(ctx, 'Invoke-Apply', { ModuleIds: ['seelen'], SkipRestorePoint: true, SkipExplorerRestart: true });
  assertEqual(result.get('Failed'), 1, 'reported as failed');
  assert(result.get('Modules')[0].Message.includes('winget'), 'message mentions winget');
});

check('the desktop shortcut is created only when asked', () => {
  const a = applyDefaults();
  assertEqual(a.ctx.host.calls.shortcuts.length, 0, 'no shortcut by default');

  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  ctx.host.fs.write(path.join(ROOT, 'Launch.cmd'), '@echo off');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true, CreateDesktopShortcut: true });
  assertEqual(ctx.host.calls.shortcuts.length, 1, 'shortcut created');
  assert(ctx.host.calls.shortcuts[0].path.toLowerCase().startsWith('c:\\users\\tester\\desktop'), 'shortcut is on the desktop');
});

// ---------------------------------------------------------------------------
console.log('\nRestore round trip');
// ---------------------------------------------------------------------------

check('apply then restore returns the machine to its exact starting state', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  const before = ctx.host.registry.snapshot();

  run(ctx, 'Invoke-Apply', { ModuleIds: ['core', 'taskbar', 'seelen', 'translucenttb', 'mica'], SkipRestorePoint: true, SkipExplorerRestart: true });
  const themed = ctx.host.registry.snapshot();
  assert(JSON.stringify(themed) !== JSON.stringify(before), 'apply must change something');

  const result = run(ctx, 'Invoke-Restore');
  const after = ctx.host.registry.snapshot();

  assertEqual(result.get('RestoredValues'), 8, 'restored values');
  // Anything the theme created (AccentColor, AccentColorInactive, ColorPrevalence,
  // TaskbarMn, SearchboxTaskbarMode on a fresh machine) must be deleted, not zeroed.
  assertEqual(result.get('RemovedValues'), 5, 'removed values that did not exist before');
  assertEqual(after[PERSONALIZE.toLowerCase()].appsuselighttheme, before[PERSONALIZE.toLowerCase()].appsuselighttheme, 'light theme restored');
  assertEqual(after[ADVANCED.toLowerCase()].taskbaral, before[ADVANCED.toLowerCase()].taskbaral, 'taskbar position restored');
  assertEqual(after[ADVANCED.toLowerCase()].taskbarda, before[ADVANCED.toLowerCase()].taskbarda, 'widgets restored');
  // The whole DWM key was created by us on this fresh machine, so it is gone.
  const dwmAfter = after[DWM.toLowerCase()] || {};
  assert(!('accentcolor' in dwmAfter), 'AccentColor removed again');
});

check('restore uninstalls exactly the packages it installed', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['seelen', 'mica'], SkipRestorePoint: true, SkipExplorerRestart: true });
  const result = run(ctx, 'Invoke-Restore');
  assertEqual(ctx.host.calls.uninstalled, ['Seelen.SeelenUI', 'MicaForEveryone.MicaForEveryone'], 'uninstalled');
  assertEqual(result.get('RemovedPackages'), 2, 'removed packages');
});

check('restore puts the original wallpaper back', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true });
  ctx.host.calls.wallpapers.length = 0;
  const result = run(ctx, 'Invoke-Restore');
  assertEqual(result.get('Wallpaper'), true, 'wallpaper restored');
  assertEqual(ctx.host.calls.wallpapers.length, 1, 'one wallpaper call');
  // The user's own file is preferred; our copy is only a fallback.
  assertEqual(ctx.host.calls.wallpapers[0].path, 'C:\\Users\\tester\\Pictures\\my-wallpaper.jpg', 'used the original file');
  assertEqual(ctx.host.calls.wallpapers[0].style, '10', 'original fit style reused');
});

check('the backup copy is used when the original wallpaper file is gone', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true });
  ctx.host.fs.delete('C:\\Users\\tester\\Pictures\\my-wallpaper.jpg');
  ctx.host.calls.wallpapers.length = 0;
  const result = run(ctx, 'Invoke-Restore');
  assertEqual(result.get('Wallpaper'), true, 'wallpaper restored from the copy');
  assert(ctx.host.calls.wallpapers[0].path.toLowerCase().includes('backup'), 'used the backed-up copy');
});

check('restore removes the TranslucentTB preset it wrote', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['translucenttb'], SkipRestorePoint: true, SkipExplorerRestart: true });
  assert(ctx.host.fs.exists('C:\\Users\\tester\\AppData\\Local\\TranslucentTB\\settings.json'), 'preset written');
  run(ctx, 'Invoke-Restore');
  assert(!ctx.host.fs.exists('C:\\Users\\tester\\AppData\\Local\\TranslucentTB\\settings.json'), 'preset removed');
});

check('restore deletes the desktop shortcut and clears state.json', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  ctx.host.fs.write(path.join(ROOT, 'Launch.cmd'), '@echo off');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true, CreateDesktopShortcut: true });
  const statePath = 'C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json';
  assert(ctx.host.fs.exists(statePath), 'state written');
  run(ctx, 'Invoke-Restore');
  assert(!ctx.host.fs.exists(statePath), 'state cleared');
  assert(!ctx.host.fs.exists('C:\\Users\\tester\\Desktop\\macOSify.lnk'), 'shortcut removed');
});

check('restoring twice is harmless', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true });
  run(ctx, 'Invoke-Restore');
  const second = run(ctx, 'Invoke-Restore');
  assertEqual(second.get('RemovedPackages'), 0, 'nothing to do');
});

check('restore on a machine that was never themed does nothing', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  const before = ctx.host.registry.snapshot();
  const result = run(ctx, 'Invoke-Restore');
  assertEqual(result.get('RestoredValues'), 0, 'no writes');
  assertEqual(ctx.host.registry.snapshot(), before, 'registry untouched');
});

check('values that did not exist before are deleted, not zeroed', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true });
  run(ctx, 'Invoke-Restore');
  const dwm = ctx.host.registry.snapshot()[DWM.toLowerCase()] || {};
  assert(!('accentcolor' in dwm), 'AccentColor must be gone');
  assert(!('colorprevalence' in dwm), 'ColorPrevalence must be gone');
  assert(!('accentcolorinactive' in dwm), 'AccentColorInactive must be gone');
});

check('a non-default original value comes back exactly', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.registry.seed(ADVANCED, 'TaskbarAl', 'DWord', 0);
  ctx.host.registry.seed(SEARCH, 'SearchboxTaskbarMode', 'DWord', 0);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['taskbar'], SkipRestorePoint: true, SkipExplorerRestart: true });
  assertEqual(ctx.host.registry.get(SEARCH, 'SearchboxTaskbarMode').Value, 1, 'applied');
  run(ctx, 'Invoke-Restore');
  assertEqual(ctx.host.registry.get(SEARCH, 'SearchboxTaskbarMode').Value, 0, 'original search mode back');
});

check('registry value kinds survive the round trip (String stays String)', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true });
  run(ctx, 'Invoke-Restore');
  const style = ctx.host.registry.get(DESKTOP, 'WallpaperStyle');
  assertEqual(style.Kind, 'String', 'WallpaperStyle is still a String');
  assertEqual(style.Value, '10', 'value preserved as a string');
});

check('only HKCU is written to', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['core', 'taskbar'], SkipRestorePoint: true, SkipExplorerRestart: true });
  const hives = new Set(ctx.host.registry.writes.map((w) => String(w.path).toUpperCase()));
  for (const key of hives) {
    assert(key.startsWith('HKCU:'), `wrote to ${key}`);
  }
});

// ---------------------------------------------------------------------------
console.log('\nState handling');
// ---------------------------------------------------------------------------

check('a corrupt state file is ignored instead of crashing restore', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write('C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json', '{not json');
  const result = run(ctx, 'Invoke-Restore');
  assertEqual(result.get('RestoredValues'), 0, 'nothing restored');
});

check('the state path falls back when LOCALAPPDATA is empty', () => {
  const ctx = boot({ env: { LOCALAPPDATA: '', APPDATA: 'D:\\Roaming', TEMP: 'D:\\Temp' } });
  const dir = run(ctx, 'Get-StateDir');
  assert(toStr(dir).toLowerCase().startsWith('d:\\roaming'), `unexpected state dir: ${dir}`);
});

check('Format-Bytes renders KB and MB sensibly', () => {
  const ctx = boot();
  assertEqual(run(ctx, 'Format-Bytes', { Bytes: 900 }), '900 B', 'bytes');
  assertEqual(run(ctx, 'Format-Bytes', { Bytes: 2048 }), '2.0 KB', 'kb');
  assertEqual(run(ctx, 'Format-Bytes', { Bytes: 5 * 1024 * 1024 }), '5.0 MB', 'mb');
});

// ---------------------------------------------------------------------------
console.log('\nUpdate check');
// ---------------------------------------------------------------------------

check('a newer release is reported as an update', () => {
  // one minor version above whatever this build says, so the check cannot age out
  const current = SOURCE.match(/\$script:AppVersion\s*=\s*'([^']+)'/)[1];
  const [major, minor] = current.split('.').map(Number);
  const newer = `v${major}.${minor + 1}.0`;
  const ctx = boot({ release: { status: 'ok', tag: newer } });
  const r = run(ctx, 'Get-UpdateStatus', { TimeoutSeconds: 1 });
  assertEqual(r.get('Status'), 'update', 'status');
  assertEqual(r.get('Latest'), newer, 'latest');
});

check('the current version is reported as current', () => {
  const current = SOURCE.match(/\$script:AppVersion\s*=\s*'([^']+)'/)[1];
  const ctx = boot({ release: { status: 'ok', tag: `v${current}` } });
  assertEqual(run(ctx, 'Get-UpdateStatus', { TimeoutSeconds: 1 }).get('Status'), 'current', 'status');
});

check('no published release is a normal state, not an error', () => {
  const ctx = boot({ release: { status: 'none' } });
  const r = run(ctx, 'Get-UpdateStatus', { TimeoutSeconds: 1 });
  assertEqual(r.get('Status'), 'none', 'status');
  assert(/no published release/i.test(r.get('Message')) || r.get('Message') === 'Update.None', 'message');
});

check('being offline is reported without throwing', () => {
  const ctx = boot({ release: { status: 'error' } });
  const r = run(ctx, 'Get-UpdateStatus', { TimeoutSeconds: 1 });
  assertEqual(r.get('Status'), 'error', 'status');
});

// ---------------------------------------------------------------------------
console.log('\nEntry point behaviour');
// ---------------------------------------------------------------------------

check('-Version never asks for elevation', () => {
  const versionBranch = SOURCE.indexOf('if ($Version) {');
  const elevationBranch = SOURCE.indexOf('if (-not (Test-Admin)');
  assert(versionBranch > 0 && elevationBranch > 0, 'branches not found');
  assert(versionBranch < elevationBranch, '-Version must be checked before the admin check');
});

check('WinForms is loaded inside Show-Gui, not at file scope', () => {
  const guiStart = SOURCE.indexOf('function Show-Gui');
  const guiEnd = SOURCE.indexOf('function Show-Version');
  const addType = SOURCE.indexOf("Add-Type -AssemblyName System.Windows.Forms");
  assert(addType > guiStart && addType < guiEnd, 'WinForms must be loaded by Show-Gui');
});

check('the macOS-style window fits seven rows, the log and the buttons', () => {
  // The window is a sidebar plus a content pane now, so the check follows the
  // layout: every control must land inside the client area, and the two big
  // ones must not overlap.
  const size = SOURCE.match(/ClientSize = New-Object System\.Drawing\.Size\(\$W, (\$H)\)/);
  assert(size, 'ClientSize not found');
  const H = Number((SOURCE.match(/\$H = (\d+)/) || [])[1] || 0);
  assert(H > 0, 'the window height is not a constant any more');
  const W = Number((SOURCE.match(/\$W = (\d+)/) || [])[1] || 0);
  assert(W >= 900 && H >= 600, `window ${W}x${H} is too small for a sidebar and a content pane`);

  const height = (name) => {
    const m = SOURCE.match(new RegExp(name.replace(/\$/g, '\\$') + '\\s*=\\s*New-Object System\\.Drawing\\.Size\\(([^)]*)\\)'));
    return m ? m[1] : null;
  };
  const point = (name) => {
    // The argument is itself parenthesised, so a greedy run to the last ')' on
    // the line is what is needed here, not a run to the first one.
    const m = SOURCE.match(new RegExp(name.replace(/\$/g, '\\$') + '\\s*=\\s*New-Object System\\.Drawing\\.Point\\((.+)\\)\\s*$', 'm'));
    return m ? m[1] : null;
  };

  // The log: 212px tall, starting at y=294.
  assert(/294/.test(SOURCE) && /212/.test(SOURCE), 'the log box moved; update this check with it');
  assert(294 + 212 < H - 60, 'the log pushes into the button row');

  // The two buttons sit on one line at the bottom and must not overlap.
  const applyX = point('$btnApply.Location');
  const restoreX = point('$btnRestore.Location');
  assert(applyX && restoreX, 'the footer buttons are not positioned');
  // Evaluate the expressions instead of matching numbers in them: both buttons
  // are laid out from the same right edge, so their offsets look alike.
  const at = (expr) => {
    // Point(x, y): keep the x part only
    const code = expr.replace(/,\s*\d+\s*$/, '').replace(/\$W/g, String(W)).replace(/\$H/g, String(H));
    if (!/^[\d\s+\-/.()]+$/.test(code)) { return null; }
    return Function('return (' + code + ')')();
  };
  const applyLeft = at(applyX);
  const restoreLeft = at(restoreX);
  assert(applyLeft !== null && restoreLeft !== null, 'the footer buttons are no longer plain arithmetic');
  assert(restoreLeft + 168 <= applyLeft, 'the Restore button overlaps the Apply button');
  assert(applyLeft + 164 <= W - 24, 'the Apply button runs off the window');

  // Seven rows of 48px from y=158 have to stay above the language link.
  const sideLink = point('$linkLang.Location');
  assert(/\$H - \d+/.test(sideLink), 'the language link should be pinned to the bottom of the sidebar');
  assert(158 + 7 * 48 < H - 40, 'seven module rows do not fit above the language link');
});

check('the window is a real macOS window (frameless, rounded, draggable)', () => {
  assert(SOURCE.includes("$form.FormBorderStyle = 'None'"), 'the frame must be ours, not the OS one');
  assert(SOURCE.includes('$form.Region = New-RoundedRegion'), 'the window corners must be rounded');
  assert(SOURCE.includes('$form.MaximizeBox = $false'), 'maximise box');
  // dragging: the sidebar and the heading both release the mouse capture
  const drags = (SOURCE.match(/\[macOSify\.Win\]::SendMessage/g) || []).length;
  assert(drags >= 2, 'the window must be draggable from the sidebar and from the heading');
  // the traffic lights exist and do something
  assert(SOURCE.includes("$trafficTips = @('Close', 'Minimize', 'Zoom')"), 'traffic lights');
  assert(SOURCE.includes("if ($s.Tag -eq 'Close') { $s.FindForm().Close() }"), 'the red dot must close');
});

check('the icon ships with the app and is wired into the window', () => {
  const ico = path.join(ROOT, 'assets', 'macosify.ico');
  assert(fs.existsSync(ico), 'assets/macosify.ico is missing');
  const raw = fs.readFileSync(ico);
  assertEqual([raw[0], raw[1], raw[2], raw[3]], [0, 0, 1, 0], 'not an .ico file');
  const count = raw.readUInt16LE(4);
  assert(count >= 5, `the icon has only ${count} sizes; Windows picks from 16 to 256`);
  const sizes = [];
  for (let i = 0; i < count; i += 1) {
    // ICONDIR is 6 bytes, then 16 bytes per entry.
    const w = raw[6 + i * 16];
    sizes.push(w === 0 ? 256 : w);
  }
  for (const want of [16, 32, 48, 128, 256]) {
    assert(sizes.includes(want), `the icon has no ${want}px image`);
  }
  assert(SOURCE.includes("Join-Path $script:ScriptRoot 'assets\\macosify.ico'"), 'the window must load the icon from assets');
});

check('the update check runs on a timer, not on the startup path', () => {
  assert(SOURCE.includes('$form.Add_Shown({ $timer.Start() })'), 'timer start');
  const headerEnd = SOURCE.indexOf('# ---- module list');
  // only the call site matters: the definition may sit anywhere in the file
  const callSite = SOURCE.lastIndexOf('Get-UpdateStatus');
  assert(callSite > headerEnd, 'update check must not run while building the form');
  const between = SOURCE.slice(headerEnd, callSite);
  assert(!/\$u\s*=\s*Get-UpdateStatus/.test(between), 'the form builder must not call the update check');
});

// ---------------------------------------------------------------------------
console.log('\nLocalisation');
// ---------------------------------------------------------------------------

const LANGS = ['en', 'ru', 'de', 'zh', 'ja', 'ko'];

check('all six language files exist and are plain UTF-8 key=value tables', () => {
  for (const code of LANGS) {
    const file = path.join(ROOT, 'lang', `${code}.txt`);
    assert(fs.existsSync(file), `lang/${code}.txt is missing`);
    const text = fs.readFileSync(file, 'utf8');
    assert(!text.startsWith('\ufeff'), 'no BOM (PowerShell would keep it in the first key)');
    const keys = text.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#'));
    assert(keys.length > 80, `lang/${code}.txt has only ${keys.length} strings`);
    for (const line of keys) {
      assert(/^[A-Za-z][\w.]*=(.+)$/.test(line.trim()), `bad line in ${code}.txt: ${line}`);
    }
  }
});

check('every language table defines exactly the keys en.txt has', () => {
  const read = (code) => new Set(fs.readFileSync(path.join(ROOT, 'lang', `${code}.txt`), 'utf8')
    .split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#'))
    .map((l) => l.slice(0, l.indexOf('=')).trim()));
  const en = read('en');
  for (const code of LANGS.filter((c) => c !== 'en')) {
    const other = read(code);
    assertEqual([...en].filter((k) => !other.has(k)), [], `keys missing from ${code}.txt`);
    assertEqual([...other].filter((k) => !en.has(k)), [], `keys in ${code}.txt that en.txt does not have`);
  }
});

check('placeholders survive translation (no {0} lost or duplicated)', () => {
  const read = (code) => {
    const table = {};
    for (const line of fs.readFileSync(path.join(ROOT, 'lang', `${code}.txt`), 'utf8').split(/\r?\n/)) {
      const s = line.trim();
      if (!s || s.startsWith('#')) continue;
      const at = s.indexOf('=');
      table[s.slice(0, at).trim()] = s.slice(at + 1);
    }
    return table;
  };
  const holes = (text) => (text.match(/\{\d+\}/g) || []).sort().join(',');
  const en = read('en');
  for (const code of LANGS.filter((c) => c !== 'en')) {
    const other = read(code);
    for (const key of Object.keys(en)) {
      assertEqual(holes(other[key]), holes(en[key]), `${code}.txt ${key}`);
    }
  }
});

check('the language switch cycles through all six codes', () => {
  const ctx = boot();
  const seen = [];
  let code = 'en';
  for (let i = 0; i < 6; i++) { seen.push(code); code = run(ctx, 'Get-NextLangCode', { Code: code }); }
  assertEqual(seen, ['en', 'ru', 'de', 'zh', 'ja', 'ko'], 'cycle order');
  assertEqual(code, 'en', 'wraps around');
});

check('English is the default and T fills placeholders', () => {
  const ctx = boot();
  assertEqual(run(ctx, 'T', { Key: 'Ui.Apply' }), 'Apply theme', 'english');
  assertEqual(run(ctx, 'T', { Key: 'Ui.NeedAttention', Value: 3 }),
    '3 item(s) need attention - see the log.', 'placeholder');
  assertEqual(run(ctx, 'T', { Key: 'Log.ValueRestoreFailed', Value: ['HKCU:\\X', 'Y', 'boom'] }),
    'Could not restore HKCU:\\X\\Y: boom', 'three placeholders');
});

check('an unknown key prints the key instead of throwing', () => {
  const ctx = boot();
  assertEqual(run(ctx, 'T', { Key: 'No.Such.Key' }), 'No.Such.Key', 'fallback');
});

check('-Language ru switches the interface to Russian', () => {
  const ctx = boot();
  assertEqual(run(ctx, 'Test-LangCode', { Code: 'ru' }), true, 'ru is shipped');
  assertEqual(run(ctx, 'Import-Language', { Code: 'ru' }), 'ru', 'active code');
  assertEqual(run(ctx, 'T', { Key: 'Ui.Apply' }), 'Применить тему', 'button');
  assertEqual(run(ctx, 'T', { Key: 'Ui.Restore' }), 'Вернуть Windows', 'restore button');
  assertEqual(run(ctx, 'T', { Key: 'Module.core.Title' }), 'Вид macOS Sonoma', 'module title');
});

check('German, Chinese, Japanese and Korean all translate the buttons', () => {
  const expected = {
    de: ['Design anwenden', 'Windows zurücksetzen'],
    zh: ['应用主题', '还原 Windows'],
    ja: ['テーマを適用', 'Windows を元に戻す'],
    ko: ['테마 적용', 'Windows 되돌리기'],
  };
  for (const [code, [apply, restore]] of Object.entries(expected)) {
    const ctx = boot();
    assertEqual(run(ctx, 'Test-LangCode', { Code: code }), true, `${code} is shipped`);
    assertEqual(run(ctx, 'Import-Language', { Code: code }), code, `${code} active`);
    assertEqual(run(ctx, 'T', { Key: 'Ui.Apply' }), apply, `${code} apply button`);
    assertEqual(run(ctx, 'T', { Key: 'Ui.Restore' }), restore, `${code} restore button`);
  }
});

check('Windows cultures map onto the shipped translations', () => {
  const ctx = boot();
  const map = {
    'de-DE': 'de', 'de-AT': 'de',
    'ru-RU': 'ru',
    'zh-CN': 'zh', 'zh-Hans-CN': 'zh', 'zh-TW': 'zh', 'zh-Hant': 'zh',
    'ja-JP': 'ja', 'ko-KR': 'ko',
    'en-US': 'en', 'en-GB': 'en',
    'fr-FR': '', 'pt-BR': '',
  };
  for (const [name, code] of Object.entries(map)) {
    assertEqual(run(ctx, 'ConvertTo-LangCode', { Name: name }), code, name);
  }
});

check('the two letter badge for each code is what the window shows', () => {
  const ctx = boot();
  assertEqual(LANGS.map((c) => run(ctx, 'Get-LangLabel', { Code: c })), ['EN', 'RU', 'DE', 'ZH', 'JA', 'KO'], 'badges');
});

check('a language code with no file falls back to English, not to blank labels', () => {
  const ctx = boot();
  assertEqual(run(ctx, 'Test-LangCode', { Code: 'fr' }), false, 'fr is no longer shipped');
  assertEqual(run(ctx, 'Import-Language', { Code: 'fr' }), 'en', 'falls back');
  assertEqual(run(ctx, 'T', { Key: 'Ui.Apply' }), 'Apply theme', 'still English');
});

check('a partial translation keeps English for the keys it drops', () => {
  const ctx = boot();
  ctx.host.fs.write(path.join(ROOT, 'lang', 'xx.txt'), 'Ui.Apply=Applique\n');
  assertEqual(run(ctx, 'Import-Language', { Code: 'xx' }), 'xx', 'xx is used');
  assertEqual(run(ctx, 'T', { Key: 'Ui.Apply' }), 'Applique', 'translated');
  assertEqual(run(ctx, 'T', { Key: 'Ui.Restore' }), 'Restore Windows', 'english fallback');
});

check('the Russian module list is what the window shows after switching', () => {
  const ctx = boot();
  run(ctx, 'Import-Language', { Code: 'ru' });
  const titles = run(ctx, 'Get-Modules').map((m) => m.get('Title'));
  assertEqual(titles.length, 7, 'seven rows');
  assert(titles.every((t) => /[А-Яа-яЁё]/.test(t)), 'every module title is Russian');
});

check('the log and the module catalogue both go through the translation table', () => {
  const { ctx } = applyDefaults();
  const log = ctx.host.fs.read('C:\\Users\\tester\\AppData\\Local\\macOSify\\activity.log') || '';
  assert(log.includes('Dark mode and transparency on.'), 'English log line');
  assert(log.includes('Done. Welcome to macOS.'), 'closing line');
  // and the same run is fully translated when Russian is selected
  const ru = boot();
  run(ru, 'Import-Language', { Code: 'ru' });
  seedDefaultMachine(ru.host);
  ru.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ru, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true });
  const ruLog = ru.host.fs.read('C:\\Users\\tester\\AppData\\Local\\macOSify\\activity.log') || '';
  assert(ruLog.includes('Тёмная тема и прозрачность включены.'), 'Russian log line');
  assert(ruLog.includes('Готово. Добро пожаловать в macOS.'), 'Russian closing line');
});

check('the error for an unknown module is localised too', () => {
  const ctx = boot();
  let message = null;
  try { run(ctx, 'Resolve-ModuleIds', { List: 'core,nope' }); } catch (e) { message = e.message; }
  assert(message && message.includes('nope'), 'names the bad id');
  run(ctx, 'Import-Language', { Code: 'ru' });
  try { message = null; run(ctx, 'Resolve-ModuleIds', { List: 'core,nope' }); } catch (e) { message = e.message; }
  assert(message && message.includes('Неизвестный модуль'), 'Russian error');
});

// ---------------------------------------------------------------------------
console.log('\nDocs and packaging');
// ---------------------------------------------------------------------------

const required = [
  'MacOSify.ps1', 'Launch.cmd', 'Uninstall.cmd', 'README.md', 'LICENSE',
  'CHANGELOG.md', 'PUSH.md', '.gitignore',
  'assets/wallpaper-sonoma.jpg',
  'lang/en.txt', 'lang/ru.txt', 'lang/de.txt', 'lang/zh.txt', 'lang/ja.txt', 'lang/ko.txt',
];
for (const rel of required) {
  check(`repository contains ${rel}`, () => {
    assert(fs.existsSync(path.join(ROOT, rel)), `${rel} is missing`);
  });
}

check('the LICENSE is the project GPL-3.0 and is untouched', () => {
  const license = fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8');
  assert(license.includes('GNU GENERAL PUBLIC LICENSE'), 'not the GPL');
  assert(license.includes('Version 3, 29 June 2007'), 'not GPL-3');
  assert(license.split('\n').length > 600, 'LICENSE looks truncated');
});

check('README documents installation, the options and the restore path', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  for (const needle of ['Launch.cmd', 'Restore Windows', 'winget', 'Requir']) {
    assert(readme.toLowerCase().includes(needle.toLowerCase()), `README does not mention ${needle}`);
  }
});

check('no documentation command hardcodes a stale version', () => {
  // The PUSH.md examples lagged behind twice (v1.3.1 and v1.3.3 in a v1.3.4
  // tree), so the rule is now mechanical: inside a shell code block a version
  // literal must be the current one - or, better, there must not be one.
  const version = (SOURCE.match(/\$script:AppVersion\s*=\s*'([^']+)'/) || [])[1];
  assert(version, 'AppVersion is not a literal any more - update this check');
  for (const name of ['PUSH.md', 'README.md']) {
    const text = fs.readFileSync(path.join(ROOT, name), 'utf8');
    const blocks = text.match(/```[a-z]*\n[\s\S]*?```/g) || [];
    for (const block of blocks) {
      for (const literal of (block.match(/\b\d+\.\d+\.\d+\b/g) || [])) {
        assertEqual(literal, version, `${name} runs a command for version ${literal}`);
      }
    }
    assert(!/VER=\d/.test(text), `${name} still hardcodes VER= instead of reading it`);
  }
  const changelog = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
  const newest = (changelog.match(/^## \[(\d+\.\d+\.\d+)\]/m) || [])[1];
  assertEqual(newest, version, 'the newest CHANGELOG entry is the shipped version');
});

check('every bash block in PUSH.md runs on its own and sets what it uses', () => {
  // The v1.3.3 review found VER used without being set; 1.3.5 fixed that by eye,
  // which is how the same thing comes back. So the blocks are executed here,
  // against stub git/gh/zip/sha256sum/node/gpg, under `set -eu -o pipefail`: a
  // variable read before it is assigned, or a line the shell cannot parse, fails
  // the suite instead of a reader's terminal.
  //
  // Windows runners have no bash. There the same blocks are checked statically
  // instead, and the difference is printed rather than hidden.
  const docs = fs.readFileSync(path.join(ROOT, 'PUSH.md'), 'utf8');
  const blocks = (docs.match(/```bash\n([\s\S]*?)```/g) || [])
    .map((b) => b.replace(/^```bash\n/, '').replace(/```$/, ''));
  assert(blocks.length >= 6, `expected the publishing blocks, found ${blocks.length}`);

  // Windows is excluded even though Git for Windows puts a bash in PATH: the
  // stub directory is prepended with a ':' separator, which Windows does not
  // use, so the stubs would be ignored and the blocks would run the real git
  // and gh against the checkout. Never again.
  const haveBash = process.platform !== 'win32'
    && spawnSync('bash', ['--version'], { encoding: 'utf8' }).status === 0;
  if (!haveBash) {
    note('no bash on this machine - checking the blocks statically instead');
    for (const body of blocks) {
      const firstLine = body.trim().split('\n')[0];
      for (const name of ['git', 'gh', 'zip', 'sha256sum', 'node', 'gpg', 'sed', 'cat']) {
        assert(!new RegExp(`\\b${name} =\\b`).test(body), `space before = sets no variable (${firstLine})`);
      }
      // Walk the block in order. Collecting every assignment first would pass a
      // variable that is only set *after* the line that reads it - the exact
      // shape of the §7 bug, just moved two lines down.
      const assigned = new Set();
      for (const line of body.split('\n')) {
        if (/^\s*#/.test(line)) { continue; }   // comments read nothing
        for (const used of [...line.matchAll(/\$\{?([A-Z][A-Z0-9_]*)\}?/g)].map((m) => m[1])) {
          // $GITHUB_ENV and friends come from the runner, not from the block
          if (/^GITHUB_|^HOME$|^PATH$|^TMPDIR$/.test(used)) { continue; }
          assert(assigned.has(used), `$${used} is read on line ${JSON.stringify(line.trim())} but set only later, or never (${firstLine})`);
        }
        for (const m of line.matchAll(/\b([A-Z][A-Z0-9_]*)=/g)) { assigned.add(m[1]); }
      }
    }
    return;
  }

  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macosify-bash-'));
  // node is stubbed too: one block says "run the suite", and letting it really
  // run it would make this check recurse into itself. gpg is stubbed because a
  // machine that publishes releases may well have no GnuPG on it at all.
  // cat is stubbed as well: a documentation block that writes a file must not
  // write it into the machine running the suite. See the TMPDIR assertion below.
  const stubs = ['git', 'gh', 'zip', 'sha256sum', 'node', 'gpg', 'cat'];
  // A block must stand alone: nothing may rely on an earlier block having run.
  // The second run happens in a bare directory that holds only the script.
  const alone = fs.mkdtempSync(path.join(os.tmpdir(), 'macosify-alone-'));
  fs.copyFileSync(path.join(ROOT, 'MacOSify.ps1'), path.join(alone, 'MacOSify.ps1'));
  // TMPDIR points into the throwaway directory, so a block that writes a file
  // has to write it there. Found in review: `${TMPDIR:-/tmp}` did not exist yet,
  // and the suite really created /tmp/ruleset.json on the machine running it.
  const env = { PATH: stubDir + ':' + process.env.PATH, HOME: stubDir, TMPDIR: stubDir };
  try {
    for (const name of stubs) {
      const stub = path.join(stubDir, name);
      // print every argument so a failure shows what would have run
      const script = '#!/bin/sh\nprintf "%s" "' + name + '"; for a in "$@"; do printf " [%s]" "$a"; done; printf "\\n"\n';
      fs.writeFileSync(stub, script, { mode: 0o755 });
    }

    for (const body of blocks) {
      const firstLine = body.trim().split('\n')[0];
      const run1 = spawnSync('bash', ['--noprofile', '--norc', '-e', '-u', '-o', 'pipefail', '-c', body], {
        cwd: ROOT, env, encoding: 'utf8',
      });
      assertEqual(run1.status, 0, `a block fails as written (${firstLine}): ${run1.stderr.trim()}`);

      const run2 = spawnSync('bash', ['--noprofile', '--norc', '-e', '-u', '-o', 'pipefail', '-c', body], {
        cwd: alone, env, encoding: 'utf8',
      });
      assertEqual(run2.status, 0, `a block needs an earlier block (${firstLine}): ${run2.stderr.trim()}`);
      assertEqual(run2.stdout, run1.stdout, `a block behaves differently outside the repo root (${firstLine})`);
    }

    // Nothing may be written outside TMPDIR: a suite that litters the machine
    // running it is a small version of the problem this project is about.
    for (const line of docs.match(/\$\{TMPDIR:-[^}]*}|[^\s"']*\/tmp\/[^\s"']*/g) || []) {
      assert(!/^['"]?\/tmp\//.test(line), `PUSH.md writes to ${line} instead of ${'${TMPDIR:-/tmp}'}`);
    }
  } finally {
    fs.rmSync(stubDir, { recursive: true, force: true });
    fs.rmSync(alone, { recursive: true, force: true });
  }
});

check('the ruleset heredoc in PUSH.md is not indented', () => {
  // Found while writing the check above: inside a bullet list the block was
  // indented, the closing JSON never matched, and `gh api` was swallowed into
  // the JSON file - a block that looks right, does nothing, and says nothing.
  const docs = fs.readFileSync(path.join(ROOT, 'PUSH.md'), 'utf8');
  const heredoc = (docs.match(/```bash\n(cat > \S+ <<'(\w+)'\n[\s\S]*?\n\2\n)/) || []);
  assert(heredoc.length === 3, 'the ruleset heredoc disappeared from PUSH.md');
  const [, body, delimiter] = heredoc;
  const lines = body.trimEnd().split('\n');
  // Only the terminator has to start at column 1 - the JSON inside it is of
  // course indented. `<<'JSON'` stops matching the moment the closing word is
  // pushed right by a list indent, and bash then reads the rest of the block as
  // the file's contents.
  assertEqual(lines[lines.length - 1], delimiter, `the heredoc is not closed by a bare ${delimiter}`);
  const json = JSON.parse(lines.slice(1, -1).join('\n'));
  const checks = json.rules.find((r) => r.type === 'required_status_checks');
  assert(checks, 'the ruleset requires no status checks');
  assertEqual(checks.parameters.required_status_checks[0].context, 'ci-required',
    'the required check must be the aggregating job, not a matrix cell');
});

check('the version in PUSH.md comes from the script, not from the author', () => {
  // §5's first line must work with no other block run before it, in a tree
  // whose AppVersion has just been bumped - which is exactly when it broke.
  const docs = fs.readFileSync(path.join(ROOT, 'PUSH.md'), 'utf8');
  const line = (docs.match(/^VER=.*$/m) || [])[0];
  assert(line, 'the extraction line disappeared from PUSH.md');
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'macosify-ver-'));
  try {
    // a copy of the real script and a bump nobody would remember to mirror
    const fake = fs.readFileSync(path.join(ROOT, 'MacOSify.ps1'), 'utf8')
      .replace(/\$script:AppVersion(\s*)=(\s*)'[^']+'/, "$script:AppVersion$1=$2'9.9.9'");
    fs.writeFileSync(path.join(probe, 'MacOSify.ps1'), fake);
    const run1 = spawnSync('bash', ['--noprofile', '--norc', '-c', line + '\nprintf "%s" "$VER"'], { cwd: probe, encoding: 'utf8' });
    assertEqual(run1.status, 0, `the extraction line fails: ${run1.stderr.trim()}`);
    assertEqual(run1.stdout, '9.9.9', 'the extraction line does not read AppVersion');
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
  }
});

check('README says plainly that no real Windows VM has run the restore', () => {
  // The release notes say it; the file people actually read first must too.
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const ru = readme.slice(0, readme.indexOf('macOSify gives Windows'));
  const en = readme.slice(readme.indexOf('macOSify gives Windows'));
  assert(/не проверено|не проходил/i.test(ru), 'the Russian half has no such warning');
  assert(/not been tested yet|has not been tested/i.test(en), 'the English half has no such warning');
  for (const half of [ru, en]) {
    assert(/Windows (10|11)/i.test(half), 'the warning must name the Windows versions');
    assert(/virtual machine|виртуальн/i.test(half), 'the warning must say what was not run');
  }
});

check('.gitignore keeps backups, logs and shortcuts out of git', () => {
  const ignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  for (const needle of ['state.json', 'activity.log', '*.lnk']) {
    assert(ignore.includes(needle), `.gitignore does not cover ${needle}`);
  }
});

check('the .cmd launchers switch the console to UTF-8 for CJK output', () => {
  for (const name of ['Launch.cmd', 'Uninstall.cmd']) {
    const text = fs.readFileSync(path.join(ROOT, name), 'utf8');
    assert(text.includes('chcp 65001'), `${name} must run chcp 65001`);
  }
});

check('the bundled wallpaper is a real JPEG of a sensible size', () => {
  const buffer = fs.readFileSync(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'));
  assert(buffer[0] === 0xFF && buffer[1] === 0xD8, 'not a JPEG (no SOI marker)');
  assert(buffer.length > 50000, `wallpaper is only ${buffer.length} bytes`);
});

check('the script only uses PowerShell 5.1 compatible syntax', () => {
  // Patterns that would fail on the built-in Windows PowerShell.
  const forbidden = [
    [/\?\?/, 'null-coalescing operator (PS7)'],
    [/\?\.\s*\[/, 'null-conditional indexer (PS7)'],
    [/-Parallel\b/, '-Parallel (PS7)'],
    [/\bForEach-Object\s+-Parallel\b/, '-Parallel (PS7)'],
    [/\$PSStyle\b/, '$PSStyle (PS7)'],
    [/\bclass\s+\w+\s*\{/, 'class definitions (PS5+ only via dot-sourcing, avoid)'],
  ];
  for (const [rx, label] of forbidden) {
    assert(!rx.test(SOURCE), `uses ${label}`);
  }
  assert(SOURCE.startsWith('#Requires -Version 5.1'), 'missing #Requires -Version 5.1');
});

check('a full apply, re-apply guard and restore run headless in every shipped language', () => {
  const localized = {
    en: { apply: 'Done. Welcome to macOS.', restore: 'Restore complete.' },
    ru: { apply: 'Готово. Добро пожаловать в macOS.', restore: 'Восстановление завершено.' },
    de: { apply: 'Fertig. Willkommen bei macOS.', restore: 'Wiederherstellung abgeschlossen.' },
    zh: { apply: '完成。欢迎使用 macOS 风格。', restore: '还原完成。' },
    ja: { apply: '完了しました。macOS へようこそ。', restore: '復元が完了しました。' },
    ko: { apply: '완료했습니다. macOS에 오신 것을 환영합니다.', restore: '복원이 끝났습니다.' },
  };
  assertEqual(Object.keys(localized), LANGS, 'every shipped language is covered');

  for (const code of LANGS) {
    const ctx = boot();
    run(ctx, 'Import-Language', { Code: code });
    seedDefaultMachine(ctx.host);
    ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
    // every module, not just core and taskbar: this is the full lifecycle
    const everyModule = run(ctx, 'Get-ValidModuleIds');
    assertEqual(everyModule.length, 7, `${code}: all seven modules are exercised`);
    const applied = run(ctx, 'Invoke-Apply', { ModuleIds: everyModule, SkipRestorePoint: true, SkipExplorerRestart: true });
    assertEqual(applied.get('Failed'), 0, `${code}: apply succeeds`);
    const journal = JSON.parse(ctx.host.fs.read('C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json'));
    assertEqual(journal.Modules.length, 7, `${code}: all seven modules are journaled`);
    assertEqual(journal.Packages.length, 5, `${code}: all five packages are journaled`);
    const logPath = 'C:\\Users\\tester\\AppData\\Local\\macOSify\\activity.log';
    const log = ctx.host.fs.read(logPath) || '';
    assert(log.includes(localized[code].apply), `${code}: the log speaks ${code}`);

    // re-applying is refused in the same language, and says so
    const again = run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true });
    assertEqual(again.get('Blocked'), true, `${code}: re-apply is refused`);
    const guardLog = ctx.host.fs.read(logPath) || '';
    assert(guardLog.split('\n').length > log.split('\n').length, `${code}: the refusal is logged`);

    // and the restore finishes, in the same language
    const restored = run(ctx, 'Invoke-Restore');
    assertEqual(restored.get('Complete'), true, `${code}: restore completes`);
    const restoreLog = ctx.host.fs.read(logPath) || '';
    assert(restoreLog.includes(localized[code].restore), `${code}: the restore log speaks ${code}`);
  }
});

// ---------------------------------------------------------------------------
console.log('\nAudit fixes 1.3.4: a locked .old must not cost the main journal');

check('a locked state.json.old stops Clear-State before state.json is touched', () => {
  const ctx = boot();
  const dir = 'C:\\Users\\tester\\AppData\\Local\\macOSify\\';
  const statePath = dir + 'state.json';
  const oldPath = dir + 'state.json.old';
  ctx.host.fs.write(statePath, '{"App":"macOSify","Kind":"main"}');
  ctx.host.fs.write(oldPath, '{"App":"macOSify","Kind":"old"}');
  ctx.host.config.fileDeleteFails = [oldPath];

  let threw = false;
  try {
    run(ctx, 'Clear-State');
  } catch {
    threw = true;
  }
  assert(threw, 'the failure surfaces');
  assert(ctx.host.fs.exists(oldPath), '.old is still there');
  // the whole point: the complete journal was NOT deleted
  assertEqual(ctx.host.fs.read(statePath), '{"App":"macOSify","Kind":"main"}', 'the main journal is untouched');
});

check('a restore with a locked .old keeps a complete journal and never shrinks it', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true });
  const dir = 'C:\\Users\\tester\\AppData\\Local\\macOSify\\';
  const statePath = dir + 'state.json';
  const oldPath = dir + 'state.json.old';
  ctx.host.fs.write(oldPath, ctx.host.fs.read(statePath));
  const before = ctx.host.fs.read(statePath);

  ctx.host.config.fileDeleteFails = [oldPath];
  const result = run(ctx, 'Invoke-Restore');
  assertEqual(result.get('Complete'), false, 'not a finished restore');
  assertEqual(ctx.host.fs.read(statePath), before, 'the main journal is byte-for-byte what it was');
  assert(ctx.host.fs.exists(oldPath), '.old is still there');

  // and if the partial-journal write were to fail too, nothing is lost either:
  // the same file is still the complete record
  ctx.host.config.moveFailsTo = [dir + 'state.json.old'];
  const second = run(ctx, 'Invoke-Restore');
  assertEqual(second.get('Complete'), false, 'still incomplete');
  assertEqual(ctx.host.fs.read(statePath), before, 'the complete journal survived a failed write as well');
});

check('after the locked .old is released, the retry finishes and clears both files', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  const pristine = ctx.host.registry.snapshot();
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true });
  const dir = 'C:\\Users\\tester\\AppData\\Local\\macOSify\\';
  ctx.host.fs.write(dir + 'state.json.old', ctx.host.fs.read(dir + 'state.json'));
  ctx.host.config.fileDeleteFails = [dir + 'state.json.old'];

  const first = run(ctx, 'Invoke-Restore');
  assertEqual(first.get('Complete'), false, 'first attempt reports the cleanup problem');

  ctx.host.config.fileDeleteFails = [];
  const second = run(ctx, 'Invoke-Restore');
  assertEqual(second.get('Complete'), true, 'the retry completes');
  assert(!ctx.host.fs.exists(dir + 'state.json'), 'the main journal is gone');
  assert(!ctx.host.fs.exists(dir + 'state.json.old'), 'the .old copy is gone');
  assertEqual(ctx.host.registry.snapshot(), pristine, 'the machine is back to its original state');
});

check('replaying a journal whose work is already done changes nothing and still finishes', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['core', 'seelen'], SkipRestorePoint: true, SkipExplorerRestart: true });
  const dir = 'C:\\Users\\tester\\AppData\\Local\\macOSify\\';
  const journal = ctx.host.fs.read(dir + 'state.json');

  // first restore undoes everything but "fails" only at the very end
  ctx.host.config.fileDeleteFails = [dir + 'state.json'];
  const first = run(ctx, 'Invoke-Restore');
  assertEqual(first.get('Complete'), false, 'cleanup failed');
  const afterFirst = ctx.host.registry.snapshot();

  // the journal is replayed from scratch: every step must be a no-op
  ctx.host.config.fileDeleteFails = [];
  const second = run(ctx, 'Invoke-Restore');
  assertEqual(second.get('Complete'), true, 'the replay completes');
  assertEqual(ctx.host.registry.snapshot(), afterFirst, 'the registry did not change');
  assertEqual(second.get('Errors').length, 0, 'and nothing was reported as broken');
  assertEqual(ctx.host.config.installedPackages.length, 0, 'the package is still gone');
  assert(!ctx.host.fs.exists(dir + 'state.json'), 'journal cleared');
  assert(journal.length > 0, 'sanity: the journal was not empty');
});

console.log('\nAudit fixes 1.3.3: the journal must actually disappear');

check('a state.json that cannot be deleted is never reported as a finished restore', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true });
  const dir = 'C:\\Users\\tester\\AppData\\Local\\macOSify\\';
  const statePath = dir + 'state.json';

  // the main journal is locked: the restore undid everything but cannot clear
  ctx.host.config.fileDeleteFails = [statePath];
  const result = run(ctx, 'Invoke-Restore');
  assertEqual(result.get('Complete'), false, 'the restore is not complete');
  assert(result.get('Errors').length > 0, 'the failure is reported');
  assert(ctx.host.fs.exists(statePath), 'the journal is still there');
  // the registry was restored anyway - only the file cleanup failed
  assertEqual(ctx.host.registry.get(ADVANCED, 'TaskbarAl').Value, 0, 'the values were restored');

  // unlock it; the second run finishes and clears the journal
  ctx.host.config.fileDeleteFails = [];
  const second = run(ctx, 'Invoke-Restore');
  assertEqual(second.get('Complete'), true, 'the retry completes');
  assert(!ctx.host.fs.exists(statePath), 'the journal is gone');
});

check('a state.json.old that cannot be deleted keeps the restore incomplete', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true });
  const dir = 'C:\\Users\\tester\\AppData\\Local\\macOSify\\';
  const oldPath = dir + 'state.json.old';
  // a leftover copy from an interrupted save that refuses to go away
  ctx.host.fs.write(oldPath, ctx.host.fs.read(dir + 'state.json'));
  ctx.host.config.fileDeleteFails = [oldPath];

  const result = run(ctx, 'Invoke-Restore');
  assertEqual(result.get('Complete'), false, 'a surviving .old makes the restore incomplete');
  assert(ctx.host.fs.exists(oldPath), '.old is still there');
  // the danger the audit described: the next run finds and replays it
  const replay = run(ctx, 'Invoke-Restore');
  assertEqual(replay.get('Complete'), false, 'the phantom journal keeps coming back');
});

check('Clear-State deletes .old before the main journal and verifies both', () => {
  const ctx = boot();
  const dir = 'C:\\Users\\tester\\AppData\\Local\\macOSify\\';
  ctx.host.fs.write(dir + 'state.json', '{"App":"macOSify"}');
  ctx.host.fs.write(dir + 'state.json.old', '{"App":"macOSify","Old":true}');

  run(ctx, 'Clear-State');
  assertEqual(ctx.host.fs.exists(dir + 'state.json'), false, 'the main journal is gone');
  assertEqual(ctx.host.fs.exists(dir + 'state.json.old'), false, 'the .old copy is gone');
});

check('Clear-State throws when a file survives', () => {
  const ctx = boot();
  const dir = 'C:\\Users\\tester\\AppData\\Local\\macOSify\\';
  ctx.host.fs.write(dir + 'state.json', '{"App":"macOSify"}');
  ctx.host.config.fileDeleteFails = [dir + 'state.json'];
  let threw = false;
  try {
    run(ctx, 'Clear-State');
  } catch {
    threw = true;
  }
  assert(threw, 'a surviving journal is an error, not a silent no-op');
  assert(ctx.host.fs.exists(dir + 'state.json'), 'the file is still there');
});

console.log('\nAudit fixes 1.3.2: crash recovery and idempotent uninstall');

check('a crash between "old journal moved aside" and "new one in place" still restores', () => {
  const ctx = boot({ config: { noAtomicReplace: true } });
  seedDefaultMachine(ctx.host);
  const pristine = ctx.host.registry.snapshot();
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true });

  const dir = 'C:\\Users\\tester\\AppData\\Local\\macOSify\\';
  const statePath = dir + 'state.json';
  const journal = ctx.host.fs.read(statePath);

  // Exactly what a power loss leaves behind: the old journal is in .old, the
  // new one is only in .tmp, and state.json is gone.
  ctx.host.fs.write(dir + 'state.json.old', journal);
  ctx.host.fs.write(dir + 'state.json.tmp', '{"half":');
  ctx.host.fs.delete(statePath);
  assert(!ctx.host.fs.exists(statePath), 'the main file is missing');

  const result = run(ctx, 'Invoke-Restore');
  assertEqual(result.get('Complete'), true, 'the restore found the .old journal and completed');
  assertEqual(ctx.host.registry.snapshot(), pristine, 'the registry is back to its original state');
  assert(!ctx.host.fs.exists(statePath), 'the journal is cleared afterwards');
  assert(!ctx.host.fs.exists(dir + 'state.json.old'), 'the .old copy goes with it');
});

check('a damaged state.json falls back to the .old copy instead of losing the backup', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  const pristine = ctx.host.registry.snapshot();
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true });

  const dir = 'C:\\Users\\tester\\AppData\\Local\\macOSify\\';
  const statePath = dir + 'state.json';
  ctx.host.fs.write(dir + 'state.json.old', ctx.host.fs.read(statePath));
  ctx.host.fs.write(statePath, '{ this is not json');   // a truncated write

  const result = run(ctx, 'Invoke-Restore');
  assertEqual(result.get('Complete'), true, 'the .old journal was replayed');
  assertEqual(ctx.host.registry.snapshot(), pristine, 'registry restored');
});

check('a half-finished restore does not try to uninstall an already removed package', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['seelen', 'mica'], SkipRestorePoint: true, SkipExplorerRestart: true });

  // Seelen goes, Mica refuses; then the partial journal cannot be written.
  ctx.host.config.packageUninstallFails['MicaForEveryone.MicaForEveryone'] = 1;
  const dir = 'C:\\Users\\tester\\AppData\\Local\\macOSify\\';
  ctx.host.config.moveFailsTo = [dir + 'state.json'];
  const first = run(ctx, 'Invoke-Restore');
  ctx.host.config.moveFailsTo = [];
  assertEqual(first.get('Complete'), false, 'the first attempt is incomplete');
  // the save failed, so the whole original journal is still on disk
  const stillThere = JSON.parse(ctx.host.fs.read(dir + 'state.json'));
  assertEqual(stillThere.Packages.length, 2, 'both packages are still journaled');

  // Second run: Seelen is gone already and must count as done, not as a failure.
  ctx.host.config.packageUninstallFails['MicaForEveryone.MicaForEveryone'] = 0;
  const second = run(ctx, 'Invoke-Restore');
  assertEqual(second.get('Complete'), true, 'the second attempt completes');
  assertEqual(second.get('RemovedPackages'), 2, 'both steps are counted as done');
  assertEqual(ctx.host.config.installedPackages.length, 0, 'nothing is left installed');
});

check('an already absent package is a finished step, not an error', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  // a journal that lists a package the user has already removed by hand
  const dir = 'C:\\Users\\tester\\AppData\\Local\\macOSify\\';
  ctx.host.fs.write(dir + 'state.json', JSON.stringify({
    App: 'macOSify', Version: '1.3.2', StateVer: 2, AppliedAt: '2026-12-09T00:00:00Z',
    Modules: [], Packages: ['RamenSoftware.Windhawk'], Values: [], Keys: [], Files: [],
    Wallpaper: { OriginalPath: null, BackupPath: null }, Shortcut: null,
  }));
  const result = run(ctx, 'Invoke-Restore');
  assertEqual(result.get('Complete'), true, 'nothing to do is a complete restore');
  assertEqual(result.get('Errors').length, 0, 'no error is invented');
  assert(!ctx.host.fs.exists(dir + 'state.json'), 'journal cleared');
});

check('a package winget claims to remove but does not is reported', () => {
  const ctx = boot({ config: { uninstallLies: true } });
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['mica'], SkipRestorePoint: true, SkipExplorerRestart: true });
  // winget exits 0 but the package stays listed: the restore must not believe it
  const result = run(ctx, 'Invoke-Restore');
  assertEqual(result.get('Complete'), false, 'the lie is caught');
  assertEqual(result.get('Errors'), ['MicaForEveryone.MicaForEveryone'], 'the package is reported');
});

// ---------------------------------------------------------------------------
console.log("\nAudit fixes 1.3.1: the restore's own failures, one check each");

check('a package-only apply is protected too (no registry values involved)', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  // Seelen installs a package and writes no registry value at all.
  run(ctx, 'Invoke-Apply', { ModuleIds: ['seelen'], SkipRestorePoint: true, SkipExplorerRestart: true });
  const journal = JSON.parse(ctx.host.fs.read('C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json'));
  assertEqual(journal.Values.length, 0, 'no registry values journaled');
  assertEqual(journal.Packages, ['Seelen.SeelenUI'], 'the package is journaled');

  const writesBefore = ctx.host.registry.writes.length;
  const second = run(ctx, 'Invoke-Apply', { ModuleIds: ['seelen'], SkipRestorePoint: true, SkipExplorerRestart: true });
  assertEqual(second.get('Blocked'), true, 'the second apply is refused');
  assertEqual(ctx.host.registry.writes.length, writesBefore, 'nothing was written');
  const kept = JSON.parse(ctx.host.fs.read('C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json'));
  assertEqual(kept.Packages, ['Seelen.SeelenUI'], 'the package record survived');
  // and the eventual restore still removes the package
  const restored = run(ctx, 'Invoke-Restore');
  assertEqual(restored.get('Complete'), true, 'restore completes');
  assertEqual(ctx.host.calls.uninstalled, ['Seelen.SeelenUI'], 'the package is uninstalled');
});

check('-Merge works for a package-only journal as well', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['seelen'], SkipRestorePoint: true, SkipExplorerRestart: true });
  const merged = run(ctx, 'Invoke-Apply', { ModuleIds: ['seelen', 'mica'], SkipRestorePoint: true, SkipExplorerRestart: true, Merge: true });
  assertEqual(merged.get('Blocked'), false, 'merge is allowed');
  const journal = JSON.parse(ctx.host.fs.read('C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json'));
  assertEqual(journal.Packages, ['Seelen.SeelenUI', 'MicaForEveryone.MicaForEveryone'], 'both packages are journaled');
  run(ctx, 'Invoke-Restore');
  assertEqual(ctx.host.calls.uninstalled, ['Seelen.SeelenUI', 'MicaForEveryone.MicaForEveryone'], 'both are uninstalled');
});

check('a wallpaper is enough to count as an active journal', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  // a module set that only backs up the wallpaper
  run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true });
  const journal = JSON.parse(ctx.host.fs.read('C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json'));
  assert(journal.Wallpaper && journal.Wallpaper.OriginalPath, 'the wallpaper is journaled');
  // forge a journal that has only a wallpaper, nothing else
  const onlyWallpaper = {
    App: 'macOSify', Version: '1.3.1', StateVer: 2, AppliedAt: journal.AppliedAt,
    Modules: [], Packages: [], Values: [], Keys: [], Files: [],
    Wallpaper: journal.Wallpaper, Shortcut: null,
  };
  ctx.host.fs.write('C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json', JSON.stringify(onlyWallpaper));
  const second = run(ctx, 'Invoke-Apply', { ModuleIds: ['taskbar'], SkipRestorePoint: true, SkipExplorerRestart: true });
  assertEqual(second.get('Blocked'), true, 'a wallpaper-only journal blocks re-apply');
});

check('a file the theme created that cannot be deleted keeps the journal', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  const cfg = 'C:\\Users\\tester\\AppData\\Local\\TranslucentTB\\settings.json';
  run(ctx, 'Invoke-Apply', { ModuleIds: ['translucenttb'], SkipRestorePoint: true, SkipExplorerRestart: true });
  assert(ctx.host.fs.exists(cfg), 'preset created');
  // the file is locked: Remove-Item does nothing and reports no error
  ctx.host.config.fileDeleteFails = [cfg];
  const result = run(ctx, 'Invoke-Restore');
  assertEqual(result.get('Complete'), false, 'the restore is not complete');
  assert(result.get('Errors').length > 0, 'the failure is reported');
  assert(ctx.host.fs.exists(cfg), 'the file is still there');
  const kept = JSON.parse(ctx.host.fs.read('C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json'));
  assertEqual(kept.Files.length, 1, 'the file stays in the journal');
  // unlock it and finish the job
  ctx.host.config.fileDeleteFails = [];
  const second = run(ctx, 'Invoke-Restore');
  assertEqual(second.get('Complete'), true, 'the second attempt completes');
  assert(!ctx.host.fs.exists(cfg), 'the file is gone now');
});

check('a registry key that refuses to be deleted keeps the journal', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['taskbar'], SkipRestorePoint: true, SkipExplorerRestart: true });
  const journal = JSON.parse(ctx.host.fs.read('C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json'));
  assert(journal.Keys.some((k) => String(k.Key).toUpperCase().includes('\\SEARCH')), 'the created key is journaled');

  ctx.host.config.keyRemoveFails = ['HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Search'];
  const result = run(ctx, 'Invoke-Restore');
  assertEqual(result.get('Complete'), false, 'not complete');
  assert(ctx.host.registry.keyExists(SEARCH), 'the key is still there');
  const kept = JSON.parse(ctx.host.fs.read('C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json'));
  assertEqual(kept.Keys.length, 1, 'the key stayed in the journal');
  assertEqual(kept.Partial, true, 'marked partial');
});

check('a key that gained somebody else\'s data is never deleted', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['taskbar'], SkipRestorePoint: true, SkipExplorerRestart: true });
  // another program adds its own value into the key the theme created
  ctx.host.registry.set(SEARCH, 'ForeignValue', 'String', 'not ours');
  const result = run(ctx, 'Invoke-Restore');
  assertEqual(result.get('Complete'), true, 'the restore still completes');
  assert(ctx.host.registry.keyExists(SEARCH), 'the key is left in place');
  assertEqual(ctx.host.registry.get(SEARCH, 'ForeignValue').Value, 'not ours', 'the foreign value survived');
  assertEqual(result.get('RemovedKeys'), 0, 'nothing was reported as removed');
});

check('a wallpaper that cannot be put back makes the restore incomplete', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true });
  // the wallpaper call fails; the user did have their own wallpaper
  ctx.host.statics['win32.wallpaper'].SystemParametersInfo = () => { throw new PSThrow('The desktop is locked.'); };
  const result = run(ctx, 'Invoke-Restore');
  assertEqual(result.get('Complete'), false, 'the failure blocks a complete restore');
  assert(result.get('Errors').length > 0, 'reported as an error, not a message');
  assert(ctx.host.fs.exists('C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json'), 'the journal is kept');
});

check('no original wallpaper at all is not an error', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  ctx.host.registry.remove(DESKTOP, 'WallPaper');
  ctx.host.fs.delete('C:\\Users\\tester\\Pictures\\my-wallpaper.jpg');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true });
  const result = run(ctx, 'Invoke-Restore');
  assertEqual(result.get('Complete'), true, 'a machine without a wallpaper restores cleanly');
  assert(!ctx.host.fs.exists('C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json'), 'journal cleared');
});

check('the journal swap also survives a file system without atomic replace', () => {
  const ctx = boot({ config: { noAtomicReplace: true } });
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  // first save: no previous journal, plain write
  run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true });
  const statePath = 'C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json';
  const first = ctx.host.fs.read(statePath);
  assert(first && first.includes('"App"'), 'the first journal is there');

  // second save over it: the fallback path (copy aside, swap, verify)
  run(ctx, 'Invoke-Apply', { ModuleIds: ['core', 'taskbar'], SkipRestorePoint: true, SkipExplorerRestart: true, Merge: true });
  const second = ctx.host.fs.read(statePath);
  assert(second !== first, 'the journal was rewritten');
  assert(second.includes('TaskbarAl'), 'the merged content is in it');
  const parsed = JSON.parse(second);
  assertEqual(parsed.Values.filter((v) => v.Name === 'AppsUseLightTheme')[0].Value, 1, 'originals are still originals');
});

check('a journal swap that fails half way restores the previous file', () => {
  const ctx = boot({ config: { noAtomicReplace: true } });
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true });
  const statePath = 'C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json';
  const before = ctx.host.fs.read(statePath);

  // the fallback removes the old file, then the move fails: the copy aside
  // must be put back, so the user is never left without a journal
  ctx.host.config.moveFailsTo = [statePath];
  let threw = false;
  try {
    run(ctx, 'Save-State', { State: { App: 'macOSify', Version: '1.3.1', Values: [{ Id: 'x' }] } });
  } catch {
    threw = true;
  }
  ctx.host.config.moveFailsTo = [];
  assert(threw, 'the failure is reported');
  assertEqual(ctx.host.fs.read(statePath), before, 'the previous journal was put back');
});

check('a failed state.json write leaves the previous journal in place', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true });
  const statePath = 'C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json';
  const before = ctx.host.fs.read(statePath);

  // Move-Item to the final name now fails: the old journal must come back.
  ctx.host.config.moveFailsTo = [statePath];
  let threw = false;
  try {
    run(ctx, 'Save-State', { State: { App: 'macOSify', Version: '1.3.1', Values: [{ Id: 'x' }] } });
  } catch {
    threw = true;
  }
  ctx.host.config.moveFailsTo = [];
  assert(threw, 'the failure surfaces instead of being swallowed');
  assertEqual(ctx.host.fs.read(statePath), before, 'the previous journal is intact');
});

// ---------------------------------------------------------------------------
console.log('\nAudit fixes: the v1.2.0 findings, one check each');

check('re-applying over an active backup is refused and changes nothing', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true });
  const journal = ctx.host.fs.read('C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json');
  const before = ctx.host.registry.snapshot();
  const writesBefore = ctx.host.registry.writes.length;

  const second = run(ctx, 'Invoke-Apply', { ModuleIds: ['core', 'taskbar'], SkipRestorePoint: true, SkipExplorerRestart: true });
  assertEqual(second.get('Blocked'), true, 'second apply is blocked');
  assertEqual(ctx.host.registry.writes.length, writesBefore, 'no registry writes happened');
  assertEqual(ctx.host.registry.snapshot(), before, 'registry unchanged');
  assertEqual(ctx.host.fs.read('C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json'), journal, 'journal untouched');
  // ... and the originals are still the originals, not the theme values
  const state = JSON.parse(journal);
  const light = state.Values.find((v) => v.Name === 'AppsUseLightTheme');
  assertEqual(light.Value, 1, 'the journal still holds the light-theme original');
});

check('-Merge extends the journal instead of overwriting it', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true });
  const first = JSON.parse(ctx.host.fs.read('C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json'));
  const second = run(ctx, 'Invoke-Apply', { ModuleIds: ['core', 'taskbar'], SkipRestorePoint: true, SkipExplorerRestart: true, Merge: true });
  assertEqual(second.get('Blocked'), false, 'merge is allowed');
  const journal = JSON.parse(ctx.host.fs.read('C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json'));
  const light = journal.Values.find((v) => v.Name === 'AppsUseLightTheme');
  assertEqual(light.Value, 1, 'the original is still the original after -Merge');
  assertEqual(first.Values.filter((v) => v.Name === 'AppsUseLightTheme')[0].Value, light.Value, 'merged journal keeps the first record');
  assert(journal.Values.some((v) => v.Name === 'TaskbarAl'), 'new values are added by the merge');
  // and the restore still lands on the pre-theme state
  const restored = run(ctx, 'Invoke-Restore');
  assertEqual(restored.get('Complete'), true, 'restore completes');
});

check('a failed restore keeps state.json and reports itself as incomplete', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['seelen', 'mica'], SkipRestorePoint: true, SkipExplorerRestart: true });
  const statePath = 'C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json';
  // winget refuses to remove one of the two packages
  ctx.host.config.packageUninstallFails['Seelen.SeelenUI'] = 1;

  const result = run(ctx, 'Invoke-Restore');
  assertEqual(result.get('Complete'), false, 'not complete');
  assert(result.get('Errors').length > 0, 'the problem is reported');
  assert(ctx.host.fs.exists(statePath), 'state.json kept for another attempt');
  const kept = JSON.parse(ctx.host.fs.read(statePath));
  assertEqual(kept.Packages, ['Seelen.SeelenUI'], 'only the leftover package is journaled');
  assertEqual(kept.Partial, true, 'marked as a partial journal');
});

check('the restore verifies its own registry writes and keeps the journal on mismatch', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true });
  // A registry that silently drops the write back to the original state.
  const realSet = ctx.host.registry.set.bind(ctx.host.registry);
  ctx.host.registry.set = (key, name, kind, value) => {
    if (String(name).toLowerCase() === 'appsuselighttheme') return;
    realSet(key, name, kind, value);
  };
  const result = run(ctx, 'Invoke-Restore');
  assertEqual(result.get('Complete'), false, 'a silent no-op is caught');
  assert(ctx.host.fs.exists('C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json'), 'journal kept');
});

check('run the restore a second time and the leftover is finished', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['seelen'], SkipRestorePoint: true, SkipExplorerRestart: true });
  const statePath = 'C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json';
  ctx.host.config.packageUninstallFails['Seelen.SeelenUI'] = 1;
  const first = run(ctx, 'Invoke-Restore');
  assertEqual(first.get('Complete'), false, 'first attempt is partial');
  ctx.host.config.packageUninstallFails['Seelen.SeelenUI'] = 0;
  const second = run(ctx, 'Invoke-Restore');
  assertEqual(second.get('Complete'), true, 'the second attempt finishes the job');
  // the fake records the call even when it "fails", so only count the success
  assertEqual(ctx.host.config.installedPackages.length, 0, 'the leftover package is gone');
  assert(!ctx.host.fs.exists(statePath), 'journal cleared after success');
});

check('a package the user already had is neither reinstalled nor uninstalled', () => {
  const ctx = boot({ config: { installedPackages: ['Seelen.SeelenUI'] } });
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['seelen', 'mica'], SkipRestorePoint: true, SkipExplorerRestart: true });
  assertEqual(ctx.host.calls.packages, ['MicaForEveryone.MicaForEveryone'], 'only the missing package is installed');
  const state = JSON.parse(ctx.host.fs.read('C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json'));
  assertEqual(state.Packages, ['MicaForEveryone.MicaForEveryone'], 'only our own install is journaled');
  run(ctx, 'Invoke-Restore');
  assertEqual(ctx.host.calls.uninstalled, ['MicaForEveryone.MicaForEveryone'], 'the pre-existing package survives the restore');
});

check('IsPackageInstalled is actually consulted before installing', () => {
  const ctx = boot({ config: { installedPackages: ['TranslucentTB.TranslucentTB'] } });
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['translucenttb'], SkipRestorePoint: true, SkipExplorerRestart: true });
  assert(ctx.host.calls.packageQueries.includes('TranslucentTB.TranslucentTB'), 'winget list was asked');
  assertEqual(ctx.host.calls.packages, [], 'nothing was installed again');
  const state = JSON.parse(ctx.host.fs.read('C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json'));
  assertEqual(state.Packages, [], 'nothing to uninstall later');
});

check('the user\'s own TranslucentTB settings.json survives a restore', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  const cfg = 'C:\\Users\\tester\\AppData\\Local\\TranslucentTB\\settings.json';
  ctx.host.fs.write(cfg, '{"mine":true}');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['translucenttb'], SkipRestorePoint: true, SkipExplorerRestart: true });
  const result = run(ctx, 'Invoke-Restore');
  assertEqual(result.get('Complete'), true, 'restore completes');
  assertEqual(ctx.host.fs.read(cfg), '{"mine":true}', 'the user file is still there, byte for byte');
});

check('a settings.json the theme created is deleted again by the revert', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  const cfg = 'C:\\Users\\tester\\AppData\\Local\\TranslucentTB\\settings.json';
  run(ctx, 'Invoke-Apply', { ModuleIds: ['translucenttb'], SkipRestorePoint: true, SkipExplorerRestart: true });
  assert(ctx.host.fs.exists(cfg), 'preset created');
  run(ctx, 'Invoke-Restore');
  assert(!ctx.host.fs.exists(cfg), 'our own file is removed');
});

check('a pre-existing desktop shortcut is never overwritten or deleted', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  ctx.host.fs.write(path.join(ROOT, 'Launch.cmd'), '@echo off');
  const lnk = 'C:\\Users\\tester\\Desktop\\macOSify.lnk';
  ctx.host.fs.write(lnk, 'USER SHORTCUT');
  const result = run(ctx, 'Invoke-Apply', { ModuleIds: ['core'], SkipRestorePoint: true, SkipExplorerRestart: true, CreateDesktopShortcut: true });
  assert(JSON.stringify(result.get('State').Shortcut || '').indexOf('lnk') === -1 || result.get('State').Shortcut === null, 'not recorded as ours');
  run(ctx, 'Invoke-Restore');
  assertEqual(ctx.host.fs.read(lnk), 'USER SHORTCUT', 'the user shortcut survived');
});

check('the journal records a key the theme had to create, and restore drops it', () => {
  const ctx = boot();
  // a machine without the Search key at all
  seedDefaultMachine(ctx.host);
  ctx.host.fs.write(path.join(ROOT, 'assets', 'wallpaper-sonoma.jpg'), 'SONOMA');
  run(ctx, 'Invoke-Apply', { ModuleIds: ['taskbar'], SkipRestorePoint: true, SkipExplorerRestart: true });
  const state = JSON.parse(ctx.host.fs.read('C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json'));
  assert(state.Keys.some((k) => String(k.Key).toUpperCase().includes('MICROSOFT\\WINDOWS\\CURRENTVERSION\\SEARCH')), 'created key journaled');
  run(ctx, 'Invoke-Restore');
  assert(!ctx.host.registry.keyExists(SEARCH), 'the created key is gone again');
});

check('a state file from an older version is reported, not silently trusted', () => {
  const ctx = boot();
  seedDefaultMachine(ctx.host);
  const statePath = 'C:\\Users\\tester\\AppData\\Local\\macOSify\\state.json';
  ctx.host.fs.write(statePath, JSON.stringify({ App: 'macOSify', Version: '1.0.0', Modules: [], Packages: [], Values: [], Keys: [] }));
  const result = run(ctx, 'Invoke-Restore');
  assertEqual(result.get('Complete'), true, 'nothing to do is complete, not an error');
  const log = ctx.host.fs.read('C:\\Users\\tester\\AppData\\Local\\macOSify\\activity.log') || '';
  assert(/older version/i.test(log), 'the legacy journal is called out in the log');
});

// ---------------------------------------------------------------------------
// The printed number is the number of checks actually executed. Some blocks run
// once per shipped language, so it is higher than the number of check() calls
// in this file - both are printed so a reader can verify either one.
const blocks = (fs.readFileSync(__filename, 'utf8').match(/^check\(/gm) || []).length;
console.log(`\n${passed} checks passed, ${failures.length} failed`);
console.log(`(${blocks} check() blocks in this file; the per-language ones run six times)\n`);

if (failures.length) {
  for (const f of failures) {
    console.error(`FAILED: ${f.name}\n${f.err.stack}\n`);
  }
  process.exit(1);
}
