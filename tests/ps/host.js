// Host environment for the MacOSify.ps1 test harness: in-memory registry and
// file system, plus cmdlet stubs. Nothing here talks to the real machine.

'use strict';
const path = require('path');
const { Scope, PSObject, PSArray, makePSArray, PSThrow, toStr, toNum, truthy, toIterable } = require('./interp');

// ---------------------------------------------------------------------------
// In-memory Windows registry
// ---------------------------------------------------------------------------

class Registry {
  constructor() {
    this.keys = new Map(); // full path (lowercased) -> { name(lower) -> {name, kind, value} }
    this.writes = [];      // audit trail of every Set/Remove
  }

  norm(p) {
    // HKCU:\Software\X -> hkcu:\software\x (one backslash after the hive)
    return String(p)
      .replace(/^([A-Za-z]+):\\*/, (m, hive) => hive.toUpperCase() + ':\\')
      .replace(/\\+$/, '')
      .toLowerCase();
  }

  ensure(p) {
    const key = this.norm(p);
    if (!this.keys.has(key)) this.keys.set(key, new Map());
    return this.keys.get(key);
  }

  keyExists(p) {
    const key = this.norm(p);
    if (this.keys.has(key)) return true;
    // a key exists implicitly if any value lives below it
    for (const existing of this.keys.keys()) {
      if (existing.startsWith(key + '\\')) return true;
    }
    return false;
  }

  // Value names and direct subkey names of one key, as the native adapter's
  // GetValueNames / GetSubKeyNames would return them.
  valueNames(p) {
    const key = this.norm(p);
    if (!this.keys.has(key)) return [];
    return Array.from(this.keys.get(key).values()).map((v) => v.name);
  }

  subKeyNames(p) {
    const key = this.norm(p);
    const names = new Set();
    for (const existing of this.keys.keys()) {
      if (existing.startsWith(key + '\\')) {
        const rest = existing.slice(key.length + 1);
        names.add(rest.split('\\')[0]);
      }
    }
    return Array.from(names);
  }

  get(p, name) {
    const key = this.norm(p);
    if (!this.keys.has(key)) return null;
    const entry = this.keys.get(key).get(String(name).toLowerCase());
    if (!entry) return null;
    return { Kind: entry.kind, Value: entry.value };
  }

  set(p, name, kind, value) {
    this.ensure(p).set(String(name).toLowerCase(), { name, kind, value });
    this.writes.push({ op: 'set', path: p, name, kind, value });
  }

  remove(p, name) {
    const key = this.norm(p);
    if (this.keys.has(key)) this.keys.get(key).delete(String(name).toLowerCase());
    this.writes.push({ op: 'remove', path: p, name });
  }

  removeKey(p) {
    const key = this.norm(p);
    const removed = [];
    for (const existing of Array.from(this.keys.keys())) {
      if (existing === key || existing.startsWith(key + '\\')) {
        removed.push(existing);
        this.keys.delete(existing);
      }
    }
    this.writes.push({ op: 'removeKey', path: p, removed });
    return removed;
  }

  snapshot() {
    const out = {};
    for (const [key, values] of this.keys) {
      const vals = {};
      for (const [name, entry] of values) vals[name] = { kind: entry.kind, value: entry.value };
      out[key] = vals;
    }
    return out;
  }

  // set a starting state for a test without recording a write
  seed(p, name, kind, value) {
    this.ensure(p).set(String(name).toLowerCase(), { name, kind, value });
  }
}

// ---------------------------------------------------------------------------
// In-memory file system (only regular files; directories are implied)
// ---------------------------------------------------------------------------

class MemoryFs {
  constructor() {
    this.files = new Map();
  }

  norm(p) {
    return path.posix.normalize(String(p).replace(/\\/g, '/')).toLowerCase();
  }

  write(p, content) { this.files.set(this.norm(p), content); }
  read(p) { return this.files.has(this.norm(p)) ? this.files.get(this.norm(p)) : null; }
  exists(p) { return this.files.has(this.norm(p)); }
  delete(p) { return this.files.delete(this.norm(p)); }
  list() { return Array.from(this.files.keys()); }
}

// ---------------------------------------------------------------------------
// Host: cmdlets + statics, backed by the fakes above
// ---------------------------------------------------------------------------

function buildHost(options = {}) {
  const env = Object.assign({
    LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
    APPDATA: 'C:\\Users\\tester\\AppData\\Roaming',
    TEMP: 'C:\\Users\\tester\\AppData\\Local\\Temp',
    TMP: 'C:\\Users\\tester\\AppData\\Local\\Temp',
    SystemDrive: 'C:',
    USERPROFILE: 'C:\\Users\\tester',
  }, options.env || {});

  const reg = options.registry || new Registry();
  const fsys = options.fs || new MemoryFs();
  const log = [];
  const calls = {
    packages: [],
    uninstalled: [],
    restorePoints: 0,
    explorerRestarts: 0,
    shortcuts: [],
    wallpapers: [],
    urls: [],
    filesCopied: [],
  };
  const config = Object.assign({
    wingetAvailable: true,
    packageInstallFails: {},
    packageUninstallFails: {},
    // winget exits 0 but the package does not actually go away.
    uninstallLies: false,
    // A package shows up as already installed (in `winget list`) or gets
    // installed by us. Mutable: installing adds to it, uninstalling removes.
    installedPackages: [],
    webView2: true,
    restorePointFails: false,
    desktopPath: 'C:\\Users\\tester\\Desktop',
    launchCmdExists: true,
    elevationRefused: false,
    elevationExitCode: 0,
  }, options.config || {});
  const release = options.release || { status: 'none' };
  const now = options.now || (() => new Date('2026-12-08T12:00:00Z'));

  // output goes back into the pipeline
  let outputSink = [];

  const commands = {
    'write-host': { run: (b) => { log.push({ level: 'host', text: b.positional.map(toStr).join(' ') }); return null; } },
    'write-log': null, // provided by the script itself
    'out-null': { run: () => null },
    'set-strictmode': { run: () => null },
    'add-type': { run: () => null },
    'enable-computerrestore': { run: () => null },

    'writealltext': { run: () => null },

    'join-path': {
      positional: ['Path', 'ChildPath'],
      run: (b) => {
        const base = toStr(b.named.path ?? '');
        const child = b.named.childpath !== undefined ? toStr(b.named.childpath) : '';
        if (!child) return base;
        return base.replace(/\\+$/, '') + '\\' + child.replace(/^\\+/, '');
      }
    },

    'test-path': {
      positional: ['Path'],
      params: { LiteralPath: 'string', Path: 'string' },
      run: (b) => {
        const target = toStr(b.named.literalpath !== undefined ? b.named.literalpath : b.named.path);
        // directories count as present when any file lives below them
        if (fsys.exists(target)) return true;
        const prefix = fsys.norm(target).replace(/\/+$/, '') + '/';
        return fsys.list().some((f) => f.startsWith(prefix));
      }
    },

    'get-content': {
      params: { LiteralPath: 'string', Path: 'string', Raw: 'switch', Encoding: 'string' },
      run: (b) => {
        const p = b.named.literalpath !== undefined ? b.named.literalpath : b.named.path;
        const text = fsys.read(p);
        if (text === null) throw new PSThrow(`Cannot find path '${p}' because it does not exist.`);
        if (b.named.raw) return text;
        return makePSArray(String(text).split(/\r?\n/));
      }
    },

    'add-content': {
      params: { LiteralPath: 'string', Path: 'string', Value: 'object', Encoding: 'string' },
      run: (b) => {
        const p = b.named.literalpath !== undefined ? b.named.literalpath : b.named.path;
        const prev = fsys.read(p) || '';
        fsys.write(p, prev + toStr(b.named.value) + '\n');
        return null;
      }
    },

    'remove-item': {
      params: { LiteralPath: 'string', Path: 'string', Force: 'switch', ErrorAction: 'string' },
      run: (b) => {
        const p = b.named.literalpath !== undefined ? b.named.literalpath : b.named.path;
        // A locked file: nothing happens, and only -ErrorAction Stop reports it.
        const locked = (config.fileDeleteFails || [])
          .some((blocked) => fsys.norm(blocked) === fsys.norm(toStr(p)));
        if (locked) {
          if (b.named.erroraction === 'Stop') throw new PSThrow(`Cannot remove item ${toStr(p)}: access is denied.`);
          return null;
        }
        fsys.delete(p);
        return null;
      }
    },

    'copy-item': {
      positional: ['LiteralPath', 'Destination'],
      params: { LiteralPath: 'string', Path: 'string', Destination: 'string', Force: 'switch' },
      run: (b) => {
        const from = b.named.literalpath !== undefined ? b.named.literalpath : b.named.path;
        const to = b.named.destination;
        const content = fsys.read(from);
        if (content === null) throw new PSThrow(`Cannot find path '${from}'.`);
        fsys.write(to, content);
        return null;
      }
    },

    'move-item': {
      positional: ['LiteralPath', 'Destination'],
      run: (b) => {
        const from = b.named.literalpath !== undefined ? b.named.literalpath : b.named.path;
        const to = b.named.destination;
        // A destination that cannot be replaced (ACLs, a locked file...).
        if ((config.moveFailsTo || []).some((blocked) => fsys.norm(blocked) === fsys.norm(toStr(to)))) {
          throw new PSThrow(`Cannot move to '${toStr(to)}': access is denied.`);
        }
        const content = fsys.read(from);
        if (content === null) throw new PSThrow(`Cannot find path '${from}'.`);
        fsys.write(to, content);
        fsys.delete(from);
        return null;
      }
    },

    'get-item': {
      params: { LiteralPath: 'string', Path: 'string' },
      run: (b) => {
        const p = b.named.literalpath !== undefined ? b.named.literalpath : b.named.path;
        if (!fsys.exists(p)) return null;
        const content = fsys.read(p);
        return new PSObject([['Length', Buffer.byteLength(content || '')]]);
      }
    },

    'new-object': {
      positional: ['TypeName'],
      params: { TypeName: 'string', ArgumentList: 'object', ComObject: 'string' },
      run: (b, interp) => {
        // New-Object -ComObject ProgId is the same thing as New-Object -TypeName
        const typeName = toStr(
          b.named.comobject !== undefined ? b.named.comobject
            : b.named.typename !== undefined ? b.named.typename
              : b.positional[0]);
        const argNodes = b.named.argumentlist;
        const args = argNodes === undefined ? [] : toIterable(argNodes);
        return host.newObject(interp, typeName, args);
      }
    },

    'get-date': { run: (b) => (b.named.date ? new Date(toStr(b.named.date)) : now()) },
    'start-sleep': { run: () => null },
    'start-process': {
      params: { FilePath: 'string', ArgumentList: 'object', Verb: 'string', Wait: 'switch', PassThru: 'switch', NoNewWindow: 'switch' },
      run: (b) => {
        const file = toStr(b.named.filepath || b.positional[0] || '');
        const args = b.named.argumentlist === undefined ? [] : (Array.isArray(b.named.argumentlist) ? b.named.argumentlist : [b.named.argumentlist]);
        if (b.named.verb === 'RunAs' || b.named.verb === 'runas') {
          calls.elevated = { file, args: args.map(toStr) };
          calls.elevatedWaited = b.named.wait === true;
          if (config.elevationRefused) throw new PSThrow('The operation was canceled by the user.');
          // A real elevated child runs to completion; -PassThru hands back the object.
          return b.named.passthru ? { ExitCode: config.elevationExitCode, HasExited: true } : null;
        }
        if (file.toLowerCase().endsWith('winget.exe')) {
          const argv = args.map(toStr);
          if (argv[0] === 'install') {
            const pkgId = argv[argv.indexOf('--id') + 1];
            calls.packages.push(pkgId);
            if (config.packageInstallFails[pkgId]) return { ExitCode: config.packageInstallFails[pkgId] };
            if (!config.installedPackages.includes(pkgId)) config.installedPackages.push(pkgId);
            return { ExitCode: 0 };
          }
          if (argv[0] === 'uninstall') {
            const pkgId = argv[argv.indexOf('--id') + 1];
            calls.uninstalled.push(pkgId);
            if (config.packageUninstallFails[pkgId]) return { ExitCode: config.packageUninstallFails[pkgId] };
            if (!config.uninstallLies) config.installedPackages = config.installedPackages.filter((p) => p !== pkgId);
            return { ExitCode: 0 };
          }
          if (argv[0] === 'list') {
            // Real `winget list` prints a table; one line per installed id.
            if (!config.installedPackages.includes(argv[argv.indexOf('--id') + 1])) {
              return { ExitCode: 1, Output: 'No installed package found matching input criteria.' };
            }
            return { ExitCode: 0, Output: `Name  Id  Version\nApp  ${argv[argv.indexOf('--id') + 1]}  1.0` };
          }
        }
        if (file.toLowerCase().endsWith('explorer.exe')) {
          calls.explorerRestarts++;
          return { ExitCode: 0 };
        }
        if (/^https?:/i.test(file)) {
          calls.urls.push(file);
          return null;
        }
        calls.processes = calls.processes || [];
        calls.processes.push({ file, args: args.map(toStr) });
        return { ExitCode: 0 };
      }
    },

    'get-command': {
      positional: ['Name'],
      params: { Name: 'string', ErrorAction: 'string' },
      run: (b) => {
        const name = toStr(b.named.name !== undefined ? b.named.name : b.positional[0]);
        if (name.toLowerCase() === 'winget.exe') {
          return config.wingetAvailable ? { Source: 'C:\\Program Files\\App Installer\\winget.exe' } : null;
        }
        return null;
      }
    },

    'get-process': {
      params: { Name: 'string', ErrorAction: 'string', Id: 'object' },
      run: (b) => {
        if (b.named.id !== undefined) return { Path: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' };
        if (toStr(b.named.name).toLowerCase() === 'explorer') {
          return config.explorerRunning === false ? makePSArray([]) : makePSArray([{ Id: 4242, Path: 'C:\\Windows\\explorer.exe' }]);
        }
        return makePSArray([]);
      }
    },

    'stop-process': { run: (b) => { log.push({ level: 'stop-process', text: toStr(b.named.id) }); return null; } },
    'enable-computer-restore': { run: () => null },
    'enable-computerrestore': { run: () => null },

    'checkpoint-computer': {
      params: { Description: 'string', RestorePointType: 'string' },
      run: () => {
        if (config.restorePointFails) throw new PSThrow('System Restore is disabled on this drive.');
        calls.restorePoints++;
        return null;
      }
    },

    'read-host': { run: () => '' },

    'invoke-restmethod': {
      params: { Uri: 'string', Headers: 'object', TimeoutSec: 'int', UseBasicParsing: 'switch' },
      run: () => {
        if (release.status === 'none') throw new PSThrow('Response status code does not indicate success: 404 (Not Found).');
        if (release.status === 'error') throw new PSThrow('No such host is known.');
        return new PSObject([
          ['tag_name', release.tag],
          ['html_url', release.url || 'https://github.com/JohnBirlich/MacOS_Theme/releases'],
        ]);
      }
    },

    'convertto-json': {
      params: { Depth: 'int', InputObject: 'object', Compress: 'switch' },
      run: (b, interp) => {
        let value = b.named.inputobject;
        if (value === undefined && b.__pipelineInput !== undefined) value = b.__pipelineInput;
        return JSON.stringify(toPlain(value), null, 2);
      }
    },

    'convertfrom-json': {
      params: { InputObject: 'object' },
      run: (b) => {
        let text = b.named.inputobject;
        if (text === undefined && b.__pipelineInput !== undefined) text = b.__pipelineInput;
        return fromPlain(JSON.parse(toStr(text)));
      }
    },

    'where-object': {
      params: { FilterScript: 'object' },
      run: (b, interp) => {
        const block = b.named.filterscript;
        const items = toIterable(b.__pipelineInput);
        const kept = [];
        for (const item of items) {
          const scope = new Scope(block.closure, 'function');
          scope.setLocal('_', item);
          const r = interp.execBlock(block.node.body.body, scope);
          if (truthy(r)) kept.push(item);
        }
        return makePSArray(kept);
      }
    },

    'foreach-object': {
      params: { Process: 'object', MemberName: 'string' },
      run: (b, interp) => {
        const block = b.named.process;
        const items = toIterable(b.__pipelineInput);
        const out = [];
        for (const item of items) {
          const scope = new Scope(block.closure, 'function');
          scope.setLocal('_', item);
          const r = interp.execBlock(block.node.body.body, scope);
          if (r !== null && r !== undefined) out.push(r);
        }
        return makePSArray(out);
      }
    },
  };

  // Switch parameters are objects, not cmdlets: keep a name list so the binder
  // treats them as functions. (Handled by the interpreter for script functions.)

  const statics = {
    'convert': {
      ToInt32: (args) => {
        const [value, base] = args;
        if (typeof value === 'number') return value | 0;
        const text = toStr(value);
        if (base !== undefined) return parseInt(text, toNum(base)) | 0;
        return parseInt(text, 10) | 0;
      },
      ToBase64String: (args) => Buffer.from(toIterable(args[0]).map(n => Number(n))).toString('base64'),
      FromBase64String: (args) => makePSArray(Array.from(Buffer.from(toStr(args[0]), 'base64'))),
    },
    'win32.wallpaper': {
      // SPI_SETDESKWALLPAPER; the fit style comes from the registry, as on
      // Windows, so record it alongside the new wallpaper path.
      SystemParametersInfo: (args) => {
        const style = reg.get('HKCU:\\Control Panel\\Desktop', 'WallpaperStyle');
        calls.wallpapers.push({
          path: toStr(args[2]),
          style: style ? toStr(style.Value) : null,
        });
        return 1;
      },
    },
    'macosify.dpi': {
      SetProcessDPIAware: () => true,
    },
    'array': {
      Reverse: (args) => { args[0].reverse(); return null; },
      IndexOf: (args) => {
        const [items, value] = args;
        const list = toIterable(items);
        for (let i = 0; i < list.length; i++) if (list[i] === value) return i;
        return -1;
      },
      Sort: (args) => { args[0].sort(); return null; },
      Clear: () => null,
    },
    'string': {
      IsNullOrWhiteSpace: (args) => args[0] === null || args[0] === undefined || toStr(args[0]).trim() === '',
      IsNullOrEmpty: (args) => args[0] === null || args[0] === undefined || toStr(args[0]) === '',
      Format: (args) => {
        const fmt = toStr(args[0]);
        const rest = args.slice(1);
        let i = 0;
        return fmt.replace(/\{(\d+)\}/g, (m, n) => toStr(rest[Number(n)]));
      },
      Join: (args) => toIterable(args[1]).map(toStr).join(toStr(args[0])),
    },
    'math': {
      Max: (args) => Math.max(toNum(args[0]), toNum(args[1])),
      Min: (args) => Math.min(toNum(args[0]), toNum(args[1])),
      Round: (args) => Math.round(toNum(args[0])),
      Abs: (args) => Math.abs(toNum(args[0])),
    },
    'io.file': {
      Exists: (args) => fsys.exists(toStr(args[0])),
      Copy: (args) => {
        const [from, to, overwrite] = args;
        const content = fsys.read(toStr(from));
        if (content === null) throw new PSThrow(`Could not find file '${toStr(from)}'.`);
        fsys.write(toStr(to), content);
        calls.filesCopied.push({ from: toStr(from), to: toStr(to) });
        return null;
      },
      Delete: (args) => { fsys.delete(toStr(args[0])); return null; },
      // File.Replace(source, destination, backup): the atomic swap Save-State
      // uses on NTFS. config.noAtomicReplace models a non-NTFS volume.
      Replace: (args) => {
        const [source, destination, backup] = args.map(toStr);
        if (config.noAtomicReplace) throw new PSThrow('Atomic replace is not supported on this volume.');
        const content = fsys.read(source);
        if (content === null) throw new PSThrow(`Cannot find file '${source}'.`);
        const previous = fsys.read(destination);
        if (previous === null) throw new PSThrow(`Cannot find file '${destination}'.`);
        if ((config.moveFailsTo || []).some((b) => fsys.norm(b) === fsys.norm(destination))) {
          throw new PSThrow(`Cannot replace '${destination}': access is denied.`);
        }
        if (backup) fsys.write(backup, previous);
        fsys.write(destination, content);
        fsys.delete(source);
        return null;
      },
      WriteAllText: (args) => { fsys.write(toStr(args[0]), toStr(args[1])); return null; },
      ReadAllText: (args) => fsys.read(toStr(args[0])),
      GetDirectoryName: (args) => {
        const p = toStr(args[0]).replace(/[\\/]/g, '\\');
        const i = p.lastIndexOf('\\');
        return i <= 0 ? '' : p.slice(0, i);
      },
      GetExtension: (args) => {
        const p = toStr(args[0]);
        const i = p.lastIndexOf('.');
        return i < 0 ? '' : p.slice(i);
      },
      GetTempPath: () => 'C:\\Users\\tester\\AppData\\Local\\Temp\\',
    },
    'io.directory': {
      Exists: (args) => true,
      CreateDirectory: (args) => { calls.createdDirs = calls.createdDirs || []; calls.createdDirs.push(toStr(args[0])); return { FullName: toStr(args[0]) }; },
    },
    'io.path': {
      GetTempPath: () => 'C:\\Users\\tester\\AppData\\Local\\Temp\\',
      Combine: (args) => args.map(toStr).join('\\'),
      GetExtension: (args) => {
        const p = toStr(args[0]);
        const i = p.lastIndexOf('.');
        return i < 0 ? '' : p.slice(i);
      },
      GetDirectoryName: (args) => {
        const p = toStr(args[0]).replace(/[\\/]/g, '\\');
        const i = p.lastIndexOf('\\');
        return i <= 0 ? '' : p.slice(0, i);
      },
    },
    'environment': {
      GetFolderPath: (args) => {
        const folder = toStr(args[0]);
        return folder.toLowerCase() === 'desktop' ? config.desktopPath : 'C:\\Users\\tester';
      },
      GetEnvironmentVariable: (args) => env[toStr(args[0])] || '',
    },
    'convert': {
      ToInt32: (args) => {
        const [value, base] = args;
        if (base !== undefined) return parseInt(toStr(value), toNum(base)) | 0;
        if (typeof value === 'number') return value | 0;
        return parseInt(toStr(value), 10) | 0;
      },
      ToBase64String: (args) => Buffer.from(toIterable(args[0]).map(n => Number(n))).toString('base64'),
      FromBase64String: (args) => makePSArray(Array.from(Buffer.from(toStr(args[0]), 'base64'))),
    },
    'runtime.interopservices': {},
    'microsoft.win32.registryhive': {
      CurrentUser: () => 'HKEY_CURRENT_USER',
      LocalMachine: () => 'HKEY_LOCAL_MACHINE',
      ClassesRoot: () => 'HKEY_CLASSES_ROOT',
      Users: () => 'HKEY_USERS',
      CurrentConfig: () => 'HKEY_CURRENT_CONFIG',
    },
    'microsoft.win32.registry': {
      CurrentUser: () => 'HKEY_CURRENT_USER',
      LocalMachine: () => 'HKEY_LOCAL_MACHINE',
      ClassesRoot: () => 'HKEY_CLASSES_ROOT',
      Users: () => 'HKEY_USERS',
      CurrentConfig: () => 'HKEY_CURRENT_CONFIG',
    },
  };
  statics.convert = statics['convert'];

  const host = {
    registry: reg,
    fs: fsys,
    env,
    log,
    calls,
    config,
    cmdlets: commands,
    statics,

    // `& $winget.Source 'list' ...` - a real external process. Only the one
    // executable the app drives (winget) needs modelling; anything else is a
    // mistake the tests should see.
    runExternal(file, args) {
      const name = String(file || '').toLowerCase();
      const argv = Array.from(args || []).map(toStr);
      if (!name.endsWith('winget.exe')) {
        throw new PSThrow(`External process ${file} is not implemented by the test host`);
      }
      const idAt = argv.indexOf('--id');
      const pkgId = idAt >= 0 ? argv[idAt + 1] : '';
      if (argv[0] === 'list') {
        calls.packageQueries = calls.packageQueries || [];
        calls.packageQueries.push(pkgId);
        if (!config.wingetAvailable) return [];
        if (!config.installedPackages.includes(pkgId)) return [];
        return [
          'Name                         Id                       Version',
          '-------------------------------------------------------------',
          `Some App                     ${pkgId}    1.0.0`,
        ];
      }
      if (argv[0] === 'install') {
        calls.packages.push(pkgId);
        if (config.packageInstallFails[pkgId]) {
          throw new PSThrow(`winget failed for ${pkgId} (exit code ${config.packageInstallFails[pkgId]}).`);
        }
        if (!config.installedPackages.includes(pkgId)) config.installedPackages.push(pkgId);
        return [];
      }
      if (argv[0] === 'uninstall') {
        calls.uninstalled.push(pkgId);
        if (!config.uninstallLies) config.installedPackages = config.installedPackages.filter((p) => p !== pkgId);
        return [];
      }
      return [];
    },

    staticCall(interp, typeName, name, args) {
      const key = normalizeTypeName(typeName);
      const table = statics[key];
      if (!table || typeof table[name] !== 'function') {
        throw new PSThrow(`Static method ${typeName}::${name} is not implemented by the test host`);
      }
      return table[name](args, interp);
    },

    staticMember(typeName, name) {
      const key = typeName.toLowerCase();
      if (key === 'microsoft.win32.registryvaluekind') {
        const kinds = ['String', 'ExpandString', 'Binary', 'DWord', 'MultiString', 'QWord', 'Unknown', 'None'];
        if (!kinds.includes(name)) throw new PSThrow(`Unknown RegistryValueKind.${name}`);
        return name;
      }
      throw new PSThrow(`Static member ${typeName}::${name} is not implemented by the test host`);
    },

    newObject(interp, typeName, args) {
      const t = typeName.toLowerCase();
      if (t === 'system.text.utf8encoding') return { encoding: 'utf8' };
      if (t === 'system.collections.arraylist') return makePSArray([]);
      if (t === 'security.principal.windowsidentity') {
        return { __typeObj: 'WindowsIdentity', isAdmin: config.isAdmin === true };
      }
      if (t === 'security.principal.windowsprincipal') {
        return { __typeObj: 'WindowsPrincipal', isAdmin: config.isAdmin === true };
      }
      if (t === 'system.diagnostics.stopwatch') return { Elapsed: 0 };
      if (t === 'system.comobject' || t === 'comobject' || t === 'wscript.shell') {
        // WScript.Shell stand-in: CreateShortcut returns a writable record
        return {
          CreateShortcut: (path) => {
            const sc = {
              path: toStr(path), TargetPath: '', Arguments: '', IconLocation: '',
              Description: '', WorkingDirectory: '', Save: () => { calls.shortcuts.push(sc); },
            };
            return sc;
          },
        };
      }
      throw new PSThrow(`New-Object ${typeName} is not implemented by the test host`);
    }
  };

  return host;
}

function normalizeTypeName(typeName) {
  return typeName
    .toLowerCase()
    .replace(/^system\./, '')
    .replace(/^io\./, 'io.')
    .replace(/^io\./, 'io.');
}

function toPlain(value) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map(toPlain);
  if (value instanceof PSObject) {
    const obj = {};
    for (const [k, v] of value.entries) obj[k] = toPlain(v);
    return obj;
  }
  if (value instanceof Date) return value.toISOString();
  return value;
}

function fromPlain(value) {
  if (Array.isArray(value)) return makePSArray(value.map(fromPlain));
  if (value && typeof value === 'object') {
    return new PSObject(Object.entries(value).map(([k, v]) => [k, fromPlain(v)]));
  }
  return value;
}

module.exports = { Registry, MemoryFs, buildHost };
