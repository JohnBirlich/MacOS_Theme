// Evaluator for the PowerShell subset used by MacOSify.ps1.
//
// Scope model follows PowerShell closely enough for this app:
//   * assignment creates a variable in the current scope only
//   * reading walks up the scope chain
//   * $script:name always hits the script scope
//   * child scopes (scriptblocks, function bodies) see their parent's variables
//     but cannot clobber them without $script:
//
// That distinction is exactly what makes the "scriptblock captured a function
// local" class of bug visible, so it is modelled rather than papered over.

'use strict';
const { Parser, tokenize, PSThrow } = require('./parser');

class Scope {
  constructor(parent, kind) {
    this.vars = new Map();
    this.parent = parent || null;
    this.kind = kind || 'local';
  }

  scriptScope() {
    let s = this;
    while (s.parent) s = s.parent;
    return s;
  }

  has(name) {
    const { scope, key } = resolveName(this, name);
    return scope.vars.has(key);
  }

  hasRaw(name) {
    const { scope, key } = resolveName(this, name);
    return scope.vars.has(key);
  }

  // PowerShell variable lookup walks outward through the scope chain.
  get(name) {
    if (name === 'null') return null;
    if (name === 'true') return true;
    if (name === 'false') return false;
    const colon = name.indexOf(':');
    if (colon > 0 && ['script', 'global', 'local', 'env'].includes(name.slice(0, colon).toLowerCase())) {
      const prefix = name.slice(0, colon).toLowerCase();
      const key = name.slice(colon + 1).toLowerCase();
      const target = prefix === 'env' ? ENV_SCOPE : (prefix === 'local' ? this : this.scriptScope());
      // environment variables fall back to the process environment
      if (prefix === 'env' && !target.vars.has(key) && typeof process !== 'undefined') {
        const fromProcess = process.env[name.slice(colon + 1)];
        if (fromProcess !== undefined) return fromProcess;
        return undefined;
      }
      if (!target.vars.has(key)) return undefined;
      return target.vars.get(key);
    }
    let scope = this;
    const key = name.toLowerCase();
    while (scope) {
      if (scope.vars.has(key)) return scope.vars.get(key);
      scope = scope.parent;
    }
    return undefined;
  }

  set(name, value) {
    const { scope, key } = resolveName(this, name);
    scope.vars.set(key, value);
  }

  // PowerShell: assignment to a bare name creates it in the CURRENT scope.
  setLocal(name, value) {
    this.vars.set(name.toLowerCase(), value);
  }
}

// The process environment lives in its own scope so $env:NAME never collides
// with script variables that happen to share a name. Declared after Scope and
// before anything reads it.
const ENV_SCOPE = new Scope(null, 'env');

function resolveName(scope, rawName) {
  const lower = rawName.toLowerCase();
  const colon = lower.indexOf(':');
  if (colon > 0) {
    const prefix = lower.slice(0, colon);
    const name = lower.slice(colon + 1);
    if (prefix === 'script') return { scope: scope.scriptScope(), key: name };
    if (prefix === 'global') return { scope: scope.scriptScope(), key: name };
    if (prefix === 'env') return { scope: ENV_SCOPE, key: name.toLowerCase() };
    if (prefix === 'local') return { scope: scope, key: name };
    if (prefix === 'using') return { scope: scope.scriptScope(), key: lower };
    throw new PSThrow(`Unsupported variable scope: $${rawName}`);
  }
  return { scope, key: lower };
}

function truthy(v) {
  if (v === null || v === undefined) return false;
  if (v === false) return false;
  if (v === 0 || v === '') return false;
  if (Array.isArray(v)) return v.length > 0;
  if (v instanceof PSObject) return true;
  return true;
}

function toStr(v) {
  if (v === null || v === undefined) return '';
  if (Array.isArray(v)) return v.map(toStr).join(' ');
  if (v instanceof PSObject) return v.toString();
  if (v instanceof Date) return v.toString();
  if (typeof v === 'boolean') return v ? 'True' : 'False';
  return String(v);
}

function toNum(v) {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  const n = Number(v);
  return Number.isNaN(n) ? 0 : n;
}

class PSObject {
  // Ordered hashtable / [ordered]@{} / PSCustomObject stand-in.
  constructor(entries) {
    this.entries = entries; // array of [key, value]
    // Hashtable keys are also reachable as properties, like PSCustomObject.
    for (const [k] of entries) {
      for (const alias of new Set([k, k.toLowerCase()])) {
        if (alias in this) continue;
        Object.defineProperty(this, alias, {
          get: () => this.get(k),
          set: (v) => {
            const idx = this.entries.findIndex(([ek]) => ek.toLowerCase() === String(k).toLowerCase());
            if (idx >= 0) this.entries[idx][1] = v; else this.entries.push([k, v]);
          },
          enumerable: true,
          configurable: true,
        });
      }
    }
  }
  get(key) {
    const lower = String(key).toLowerCase();
    for (const [k, v] of this.entries) if (k.toLowerCase() === lower) return v;
    return undefined;
  }
  has(key) {
    const lower = String(key).toLowerCase();
    return this.entries.some(([k]) => k.toLowerCase() === lower);
  }
  keys() { return this.entries.map(([k]) => k); }
  get Count() { return this.entries.length; }
  toString() { return '@{' + this.entries.map(([k, v]) => `${k}=${toStr(v)}`).join('; ') + '}'; }
}

class PSArray extends Array {
  toString() { return this.map(toStr).join(' '); }
}

function makePSArray(items) {
  const arr = new PSArray();
  for (const it of items) arr.push(it);
  return arr;
}

const ARRAY_METHODS = ['Add', 'Contains', 'IndexOf', 'Clear', 'ToArray', 'Remove', 'RemoveAt', 'Insert', 'Sort', 'Reverse'];
const OBJECT_METHODS = ['ToString', 'Equals', 'GetType', 'ContainsKey', 'Contains', 'GetValueNames', 'GetValueKind', 'GetValue', 'Dispose'];
const METHOD_BLOCKLIST = ARRAY_METHODS.concat(OBJECT_METHODS, [
  'Count', 'Length', 'Trim', 'TrimStart', 'TrimEnd', 'Split', 'Substring', 'Replace', 'StartsWith', 'EndsWith',
  'IndexOf', 'LastIndexOf', 'ToLower', 'ToUpper', 'ToLowerInvariant', 'ToUpperInvariant', 'PadLeft', 'PadRight',
  'Contains', 'Format', 'Join', 'Copy', 'Delete', 'Exists', 'CreateDirectory', 'GetDirectoryName', 'GetExtension',
  'GetFileName', 'GetTempPath', 'Combine', 'GetFullPath', 'AppendAllText', 'WriteAllText', 'ReadAllText',
  'FromBase64String', 'ToBase64String', 'GetCurrent', 'NewGuid', 'Reverse', 'Sort', 'Add', 'Remove'
]);

class Interpreter {
  constructor(options) {
    this.host = options.host;           // supplies cmdlets + types
    this.out = [];                      // collected pipeline output at top level
    this.globals = new Scope(null, 'script');
    this.callDepth = 0;
    this.maxDepth = 60;
  }

  // ---------------------------------------------------------------- parsing
  parse(source, filename = '<inline>') {
    const tokens = tokenize(source);
    const p = new Parser(tokens);
    const ast = p.parseProgram();
    ast.filename = filename;
    return ast;
  }

  // ------------------------------------------------------------- execution
  runSource(source, filename) {
    const ast = this.parse(source, filename);
    const scope = this.globals;
    return this.execBlock(ast.body, scope);
  }

  execBlock(body, scope) {
    let last = null;
    for (const stmt of body) {
      last = this.execStatement(stmt, scope);
      if (last && last.__control) return last;
    }
    return last;
  }

  execStatement(node, scope) {
    switch (node.type) {
      case 'nop': return null;
      case 'param': return null;
      case 'switch': return this.execSwitch(node, scope);
      case 'ifvalue': return this.execStatement(node.node, scope);
      case 'block': return this.execBlock(node.body, new Scope(scope, 'block'));
      case 'expr': return this.evalNode(node.expr, scope);
      case 'return': return { __control: 'return', value: node.expr ? this.evalNode(node.expr, scope) : null };
      case 'break': return { __control: 'break' };
      case 'continue': return { __control: 'continue' };
      case 'throw': throw new PSThrow(toStr(this.evalNode(node.expr, scope)));
      case 'assign': {
        const value = this.evalNode(node.value, scope);
        if (node.op === '=') this.assign(node.target, value, scope);
        else if (node.op === '+=') {
          const current = this.evalNode(node.target, scope);
          if (Array.isArray(current)) { current.push(value); }
          else this.assign(node.target, toNum(current) + toNum(value), scope);
        } else if (node.op === '-=') {
          const current = this.evalNode(node.target, scope);
          this.assign(node.target, toNum(current) - toNum(value), scope);
        }
        return value;
      }
      case 'if': {
        const cond = this.evalNode(node.cond, scope);
        if (truthy(cond)) return this.execBlock(node.then.body, scope);
        if (node.otherwise) return this.execBlock(node.otherwise.body, scope);
        return null;
      }
      case 'foreach': return this.execForeach(node, scope);
      case 'while': {
        let guard = 0;
        while (truthy(this.evalNode(node.cond, scope))) {
          const r = this.execBlock(node.body.body, scope);
          if (r && r.__control) {
            if (r.__control === 'break') break;
            if (r.__control === 'return') return r;
          }
          if (++guard > 10000) throw new Error('Loop guard tripped');
        }
        return null;
      }
      case 'for': return this.execFor(node, scope);
      case 'switch': return this.execSwitch(node, scope);
      case 'ifvalue': return this.execStatement(node.node, scope);
      case 'function': {
        scope.set(node.name, { __function: true, name: node.name, node });
        return null;
      }
      case 'try': {
        let result = null;
        try {
          result = this.execBlock(node.body.body, scope);
        } catch (err) {
          if (!node.handler) throw err;
          // $_ inside a catch block is the error record
          const errObj = new PSObject([
            ['Exception', new PSObject([['Message', err.message], ['GetType', () => err.message]])],
            ['Message', err.message],
            ['CategoryInfo', new PSObject([['Reason', err.message]])],
          ]);
          scope.set('_', errObj);
          scope.set('consoleerror', err);
          result = this.execBlock(node.handler.body, scope);
        } finally {
          if (node.finalBlock) this.execBlock(node.finalBlock.body, scope);
        }
        return result;
      }
      case 'incdec': {
        const current = toNum(this.evalNode(node.target, scope));
        const next = node.op === '++' ? current + 1 : current - 1;
        this.assign(node.target, next, scope);
        return next;
      }
      case 'command': return this.evalCommand(node, scope);
      default:
        throw new Error(`Unsupported statement type: ${node.type}`);
    }
  }

  execBlockWithError(body, scope, errObj) {
    let last = null;
    for (const stmt of body) {
      last = this.execWithErrorVar(stmt, scope, errObj);
      if (last && last.__control) return last;
    }
    return last;
  }

  execWithErrorVar(stmt, scope, errObj) {
    // make $_ work inside catch blocks
    this.currentError = errObj;
    return this.execStatement(stmt, scope);
  }

  execForeach(node, scope) {
    const items = toIterable(this.evalNode(node.iterable, scope));
    for (const item of items) {
      scope.setLocal(node.variable, item);
      const r = this.execBlock(node.body.body, scope);
      if (r && r.__control) {
        if (r.__control === 'break') break;
        if (r.__control === 'return') return r;
      }
    }
    return null;
  }

  execFor(node, scope) {
    this.execStatement(node.init, scope);
    let guard = 0;
    while (truthy(this.evalNode(node.cond, scope))) {
      const r = this.execBlock(node.body.body, scope);
      if (r && r.__control) {
        if (r.__control === 'break') break;
        if (r.__control === 'return') return r;
      }
      this.execStatement(node.step, scope);
      if (++guard > 10000) throw new Error('Loop guard tripped');
    }
    return null;
  }

  execSwitch(node, scope) {
    const subject = this.evalNode(node.subject, scope);
    for (const clause of node.clauses) {
      // default clause is just the word 'default'
      let matched;
      if (clause.cond.isDefault) {
        matched = true;
      } else {
        const val = this.evalNode(clause.cond, scope);
        matched = this.compare('eq', subject, val);
      }
      if (matched) return this.execBlock(clause.body.body, scope);
    }
    return null;
  }

  assign(target, value, scope) {
    if (target.type === 'varref') {
      const { scope: targetScope, key } = resolveName(scope, target.name);
      // PowerShell: bare assignment is local, scoped assignment hits the scope
      if (target.name.includes(':') || targetScope !== scope) targetScope.vars.set(key, value);
      else scope.setLocal(key, value);
      return;
    }
    if (target.type === 'member') {
      const base = this.evalNode(target.base, scope);
      if (base instanceof PSObject) {
        base.entries = base.entries.filter(([k]) => k.toLowerCase() !== target.name.toLowerCase());
        base.entries.push([target.name, value]);
        return;
      }
      if (base && typeof base === 'object') { base[target.name] = value; return; }
      throw new PSThrow(`Cannot set member ${target.name} on ${typeof base}`);
    }
    if (target.type === 'index') {
      const base = this.evalNode(target.base, scope);
      const idx = this.evalNode(target.index, scope);
      if (base instanceof PSObject) {
        const key = toStr(idx);
        const found = base.entries.find(([k]) => k.toLowerCase() === key.toLowerCase());
        if (found) found[1] = value; else base.entries.push([key, value]);
        return;
      }
      if (base === null || base === undefined) throw new PSThrow('Cannot index null');
      base[typeof idx === 'number' ? idx : toStr(idx)] = value;
      return;
    }
    throw new PSThrow('Unsupported assignment target');
  }

  evalNode(node, scope) {
    switch (node.type) {
      case 'literal': return node.value;
      case 'interp': return this.interpolate(node.text, scope);
      case 'varref': {
        const v = scope.get(node.name);
        if (v === undefined) {
          // A bare word that looks like a command name is handled elsewhere;
          // an unknown variable is an error in this app.
          throw new PSThrow(`Variable $${node.name} is undefined`);
        }
        return v;
      }
      case 'paren': return this.evalNode(node.expr, scope);
      case 'subexpr': {
        const sub = new Scope(scope, 'block');
        return this.execBlock(node.body, sub);
      }
      case 'arrayexpr': {
        const sub = new Scope(scope, 'block');
        const items = [];
        for (const stmt of node.body) {
          const v = this.execStatement(stmt, sub);
          if (Array.isArray(v)) items.push(...v); else if (v !== null && v !== undefined) items.push(v);
        }
        return makePSArray(items);
      }
      case 'hashtable': {
        const entries = [];
        for (const pair of node.pairs) {
          const key = pair.key.type === 'literal' ? String(pair.key.value) : toStr(this.evalNode(pair.key, scope));
          entries.push([key, this.evalNode(pair.value, scope)]);
        }
        return new PSObject(entries);
      }
      case 'scriptblock': return { __scriptblock: true, node, closure: scope };
      case 'type': return { __type: true, name: node.name };
      case 'binary': return this.evalBinary(node, scope);
      case 'comma': {
        const items = [];
        for (const item of node.items) {
          const v = this.evalNode(item, scope);
          if (Array.isArray(v)) items.push(...v); else items.push(v);
        }
        return makePSArray(items);
      }
      case 'arraywrap': {
        const v = this.evalNode(node.expr, scope);
        return makePSArray(Array.isArray(v) ? v : [v]);
      }
      case 'not': return !truthy(this.evalNode(node.expr, scope));
      case 'negate': return -toNum(this.evalNode(node.expr, scope));
      case 'cast': return this.cast(node.typeName, this.evalNode(node.expr, scope));
      case 'new': return this.newObject(node.typeName, node.args, scope);
      case 'member': {
        const base = this.evalNode(node.base, scope);
        return this.getMember(base, node.name);
      }
      case 'staticcall': {
        const base = node.base.type === 'type' ? { __type: true, name: node.base.name } : this.evalNode(node.base, scope);
        // A comma node holds several arguments: flatten only that, never an
        // array value the caller passed on purpose ([Array]::Reverse($list)).
        const args = [];
        for (const a of node.args) {
          if (a && a.type === 'comma') {
            for (const item of a.items) args.push(this.evalNode(item, scope));
          } else {
            args.push(this.evalNode(a, scope));
          }
        }
        return this.staticCall(base, node.name, args, scope);
      }
      case 'staticmember': {
        const base = this.evalNode(node.base, scope);
        return this.staticMember(base, node.name);
      }
      case 'call': {
        const base = this.evalNode(node.base, scope);
        // flatten: PowerShell passes a comma list as separate arguments
        const args = [];
        for (const a of node.args) {
          const v = this.evalNode(a, scope);
          if (Array.isArray(v)) args.push(...v); else args.push(v);
        }
        return this.callMethod(base, node.name, args, scope);
      }
      case 'method': {
        // bare $x.Method without parens: bind as callable reference
        const base = this.evalNode(node.base, scope);
        return this.callMethod(base, node.name, [], scope);
      }
      case 'index': {
        const base = this.evalNode(node.base, scope);
        const idx = this.evalNode(node.index, scope);
        if (base === null || base === undefined) throw new PSThrow('Cannot index null');
        if (typeof idx === 'number') {
          if (idx < 0) return base[base.length + idx];
          return base[idx];
        }
        if (base instanceof PSObject) return base.get(toStr(idx));
        return base[toStr(idx)];
      }
      case 'incdec': {
        const current = toNum(this.evalNode(node.target, scope));
        const next = node.op === '++' ? current + 1 : current - 1;
        this.assign(node.target, next, scope);
        return next;
      }
      case 'if': return this.execStatement(node, scope);
      case 'switch': return this.execSwitch(node, scope);
      case 'ifvalue': return this.execStatement(node.node, scope);
      case 'command': return this.evalCommand(node, scope);
      default:
        throw new Error(`Unsupported expression type: ${node.type}`);
    }
  }

  interpolate(text, scope) {
    let out = '';
    let i = 0;
    while (i < text.length) {
      const c = text[i];
      if (c !== '$') { out += c; i++; continue; }
      if (text[i + 1] === '(') {
        // $( ... ) inside a string: evaluate as a sub-expression
        let depth = 0;
        let j = i + 1;
        for (; j < text.length; j++) {
          if (text[j] === '(') depth++;
          if (text[j] === ')') { depth--; if (depth === 0) break; }
        }
        const inner = text.slice(i + 2, j);
        const ast = this.parse(inner);
        const sub = new Scope(scope, 'block');
        out += toStr(this.execBlock(ast.body, sub));
        i = j + 1;
        continue;
      }
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_:]/.test(text[j])) j++;
      const name = text.slice(i + 1, j);
      if (!name) { out += c; i++; continue; }
      let value;
      try { value = scope.get(name); } catch { value = undefined; }
      if (value === undefined) throw new PSThrow(`Variable $${name} is undefined (in string)`);
      // simple member access right after, e.g. $_.Exception.Message
      let memberText = '';
      while (text[j] === '.' && /[A-Za-z_]/.test(text[j + 1] || '')) {
        let k = j + 1;
        while (k < text.length && /[A-Za-z0-9_]/.test(text[k])) k++;
        const member = text.slice(j + 1, k);
        try { value = this.getMember(value, member); } catch (e) { value = ''; }
        j = k;
      }
      out += toStr(value);
      i = j;
    }
    return out;
  }

  evalBinary(node, scope) {
    const op = node.op;
    if (op === '-and') {
      return truthy(this.evalNode(node.left, scope)) && truthy(this.evalNode(node.right, scope));
    }
    if (op === '-or') {
      return truthy(this.evalNode(node.left, scope)) || truthy(this.evalNode(node.right, scope));
    }
    const l = this.evalNode(node.left, scope);
    const r = this.evalNode(node.right, scope);

    switch (op) {
      case '-eq': case '-ieq': case '-ceq': return this.compare('eq', l, r);
      case '-ne': case '-ine': return !this.compare('eq', l, r);
      case '-lt': return this.compare('lt', l, r);
      case '-le': return this.compare('le', l, r);
      case '-gt': return this.compare('gt', l, r);
      case '-ge': return this.compare('ge', l, r);
      case '-like': return this.like(toStr(l), toStr(r));
      case '-notlike': return !this.like(toStr(l), toStr(r));
      case '-match': return new RegExp(toStr(r), 'i').test(toStr(l));
      case '-notmatch': return !new RegExp(toStr(r), 'i').test(toStr(l));
      case '-contains': return toIterable(l).some(x => this.compare('eq', x, r));
      case '-notcontains': return !toIterable(l).some(x => this.compare('eq', x, r));
      case '-in': return toIterable(r).some(x => this.compare('eq', x, l));
      case '-notin': return !toIterable(r).some(x => this.compare('eq', x, l));
      case '-is': return this.isType(l, r);
      case '-as': return l;
      case '+': return this.add(l, r);
      case '-': return toNum(l) - toNum(r);
      case '*': return toNum(l) * toNum(r);
      case '/': return toNum(l) / toNum(r);
      case '%': return toNum(l) % toNum(r);
      case '-shl': return toNum(l) << toNum(r);
      case '-bor': return toNum(l) | toNum(r);
      case '-band': return toNum(l) & toNum(r);
      case '-bxor': return toNum(l) ^ toNum(r);
      case '-shr': return toNum(l) >> toNum(r);
      case '-f': return this.format(toStr(l), r);
      case '-replace': {
        const parts = Array.isArray(r) ? r : [r];
        const pattern = toStr(parts[0]);
        const replacement = parts.length > 1 ? toStr(parts[1]) : '';
        return toStr(l).replace(new RegExp(pattern, 'gi'), replacement);
      }
      case '-join': return toStr(r).split('').length >= 0 && Array.isArray(r) ? r.map(toStr).join(toStr(l)) : toStr(l);
      case '-split': {
        const parts = Array.isArray(r) ? r : [r];
        return makePSArray(toStr(l).split(new RegExp(toStr(parts[0]))));
      }
      default:
        throw new Error(`Unsupported operator ${op}`);
    }
  }

  format(fmt, arg) {
    const args = Array.isArray(arg) ? arg : [arg];
    let i = 0;
    return fmt.replace(/\{(\d+)(?::([^}]+))?\}/g, (m, num, spec) => {
      const value = args[Number(num)];
      if (value === undefined) return m;
      if (!spec) return toStr(value);
      const n = Number(value);
      if (spec === 'N1') return n.toFixed(1);
      if (spec === 'N0') return n.toFixed(0);
      if (/^D\d+$/.test(spec)) return String(n).padStart(Number(spec.slice(1)), '0');
      return toStr(value);
    });
  }

  like(str, pattern) {
    const rx = '^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$';
    return new RegExp(rx, 'i').test(str);
  }

  compare(kind, l, r) {
    if (kind === 'eq') {
      if (l instanceof PSObject || r instanceof PSObject) return l === r;
      if (Array.isArray(l)) {
        if (Array.isArray(r)) return l.length === r.length && l.every((x, i) => this.compare('eq', x, r[i]));
        return l.some(x => this.compare('eq', x, r));
      }
      if (typeof l === 'number' || typeof r === 'number') {
        if (l === '' || l === null || l === undefined) return false;
        const ln = toNum(l), rn = toNum(r);
        return ln === rn;
      }
      if (typeof l === 'boolean' || typeof r === 'boolean') return truthy(l) === truthy(r);
      return toStr(l).toLowerCase() === toStr(r).toLowerCase();
    }
    const ln = typeof l === 'string' && typeof r === 'string' ? l.toLowerCase() : toNum(l);
    const rn = typeof l === 'string' && typeof r === 'string' ? r.toLowerCase() : toNum(r);
    switch (kind) {
      case 'lt': return ln < rn;
      case 'le': return ln <= rn;
      case 'gt': return ln > rn;
      case 'ge': return ln >= rn;
      default: throw new Error(`Bad comparison ${kind}`);
    }
  }

  add(l, r) {
    if (Array.isArray(l)) {
      const out = makePSArray(l.slice());
      if (Array.isArray(r)) out.push(...r); else out.push(r);
      return out;
    }
    if (typeof l === 'string' || l instanceof PSObject) return toStr(l) + toStr(r);
    if (typeof l === 'number') return l + toNum(r);
    return toStr(l) + toStr(r);
  }

  cast(typeName, value) {
    const t = typeName.toLowerCase().replace(/\s+/g, '');
    if (t === 'int' || t === 'int32' || t === 'system.int32') return toNum(value) | 0;
    if (t === 'long' || t === 'int64') return Math.trunc(toNum(value));
    if (t === 'string' || t === 'system.string') return toStr(value);
    if (t === 'bool' || t === 'boolean') return truthy(value);
    if (t === 'byte[]') return Buffer.from(toStr(value), 'binary');
    if (t === 'array') return makePSArray(Array.isArray(value) ? value : [value]);
    if (t === 'object[]') return makePSArray(Array.isArray(value) ? value : [value]);
    if (t === 'ordered') return value;
    return value;
  }

  isType(value, typeName) {
    const t = toStr(typeName).toLowerCase();
    if (t.includes('administrator')) return false;
    return true;
  }

  getMember(base, name) {
    // $_.Exception.Message is the only nested path the app uses
    if (name.includes('.')) {
      let value = base;
      for (const part of name.split('.')) value = this.getMember(value, part);
      return value;
    }
    if (base === null || base === undefined) throw new PSThrow(`Cannot read member '${name}' of null`);
    if (base instanceof PSObject) {
      if (base.has(name)) return base.get(name);
      if (name === 'Count') return base.Count;
      if (name === 'Keys') return makePSArray(base.keys());
      if (name === 'Values') return makePSArray(base.entries.map(([, v]) => v));
      // With Set-StrictMode -Version 2.0 a missing property of a JSON object
      // reads as $null instead of throwing.
      return null;
    }
    if (Array.isArray(base)) {
      const n = name.toLowerCase();
      if (n === 'count' || n === 'length') return base.length;
      throw new PSThrow(`Member '${name}' not found on array`);
    }
    if (typeof base === 'string') {
      const n = name.toLowerCase();
      if (n === 'length') return base.length;
      throw new PSThrow(`Member '${name}' not found on string`);
    }
    if (typeof base === 'object') {
      // plain host object (Get-Command result, Date-ish records, etc.)
      if (name in base) return base[name];
      const lower = name.toLowerCase();
      const hit = Object.keys(base).find((k) => k.toLowerCase() === lower);
      if (hit !== undefined) return base[hit];
      if (name === 'Length') return base.length;
      if (name === 'Count') return Object.keys(base).length;
    }
    if (base instanceof Date) {
      const n = name.toLowerCase();
      if (n === 'tostring') return base.toString();
      if (n === 'year') return base.getUTCFullYear();
      throw new PSThrow(`Member '${name}' not found on date`);
    }
    throw new PSThrow(`Member '${name}' not found on ${typeof base}`);
  }

  callMethod(base, name, args, scope) {
    if (base instanceof PSObject) {
      if (base.has(name) && typeof base.get(name) === 'function') return base.get(name)(...args);
      const n = name.toLowerCase();
      switch (n) {
        case 'containskey': return base.has(args[0]);
        case 'containsvalue': return base.entries.some(([, v]) => v === args[0]);
        case 'add': base.entries.push([String(args[0]), args[1]]); return null;
        case 'remove': {
          const idx = base.entries.findIndex(([k]) => k.toLowerCase() === String(args[0]).toLowerCase());
          if (idx >= 0) base.entries.splice(idx, 1);
          return null;
        }
        case 'clear': base.entries.length = 0; return null;
        case 'getvaluekind':
        case 'getvaluenames':
        case 'dispose': return null;
        case 'tostring': return base.toString();
        default: throw new PSThrow(`Method '${name}' not found on object`);
      }
    }
    if (typeof base === 'string') {
      const n = name.toLowerCase();
      switch (n) {
        case 'trim': return base.trim();
        case 'tostring': return base;
        case 'tolower': return base.toLowerCase();
        case 'toupper': return base.toUpperCase();
        case 'tolowerinvariant': return base.toLowerCase();
        case 'toupperinvariant': return base.toUpperCase();
        case 'trimstart': return args.length ? stripChars(base, args[0], 'start') : base.replace(/^\s+/, '');
        case 'trimend': return args.length ? stripChars(base, args[0], 'end') : base.replace(/\s+$/, '');
        case 'substring': return args.length > 1 ? base.substr(toNum(args[0]), toNum(args[1])) : base.substr(toNum(args[0]));
        case 'replace': return base.split(toStr(args[0])).join(toStr(args[1]));
        case 'startswith': return base.toLowerCase().startsWith(toStr(args[0]).toLowerCase());
        case 'endswith': return base.toLowerCase().endsWith(toStr(args[0]).toLowerCase());
        case 'indexof': return base.toLowerCase().indexOf(toStr(args[0]).toLowerCase());
        case 'lastindexof': return toStr(args[0]) === '' ? base.length : base.lastIndexOf(toStr(args[0]));
        case 'split': return makePSArray(base.split(toStr(args[0])));
        case 'padleft': return base.padStart(toNum(args[0]), toStr(args[1] || ' '));
        case 'contains': return base.includes(toStr(args[0]));
        case 'equals': return base === toStr(args[0]);
        case 'gettype': return { __type: true, name: 'String' };
        default: throw new PSThrow(`Method '${name}' not supported on strings by the test interpreter`);
      }
    }
    if (Array.isArray(base)) {
      const n = name.toLowerCase();
      switch (n) {
        case 'add': base.push(args[0]); return null;
        case 'contains': return base.some(x => this.compare('eq', x, args[0]));
        case 'indexof': return base.findIndex(x => this.compare('eq', x, args[0]));
        case 'clear': base.length = 0; return null;
        case 'reverse': base.reverse(); return null;
        case 'remove': { const i = base.findIndex(x => this.compare('eq', x, args[0])); if (i >= 0) base.splice(i, 1); return null; }
        case 'removeat': base.splice(toNum(args[0]), 1); return null;
        case 'sort': base.sort(); return null;
        case 'gettype': return { __type: true, name: 'Object[]' };
        default: throw new PSThrow(`Method '${name}' not supported on arrays by the test interpreter`);
      }
    }
    if (base instanceof Date) {
      if (name.toLowerCase() === 'tostring') {
        const fmt = args.length ? toStr(args[0]) : null;
        return fmt ? formatDate(base, fmt) : base.toString();
      }
      if (name.toLowerCase() === 'gettype') return { __type: true, name: 'DateTime' };
      throw new PSThrow(`Method '${name}' not supported on dates`);
    }
    if (base && typeof base === 'object') {
      if (typeof base[name] === 'function') return base[name](...args);
      const lower = name.toLowerCase();
      const key = Object.keys(base).find(k => k.toLowerCase() === lower);
      if (key && typeof base[key] === 'function') return base[key](...args);
      throw new PSThrow(`Method '${name}' not found`);
    }
    throw new PSThrow(`Method '${name}' not supported on ${typeof base}`);
  }

  staticCall(base, name, args, scope) {
    const typeName = base && base.__type ? base.name : toStr(base);
    return this.host.staticCall(this, typeName, name, args, scope);
  }

  staticMember(base, name) {
    const typeName = base && base.__type ? base.name : toStr(base);
    return this.host.staticMember(typeName, name);
  }

  newObject(typeName, argNodes, scope) {
    const args = argNodes.map(a => this.evalNode(a, scope));
    return this.host.newObject(this, typeName, args, scope);
  }

  // -------------------------------------------------------------- commands
  evalCommand(node, scope) {
    let input = null;
    let inputProvided = false;
    for (const stage of node.stages) {
      const result = this.evalStage(stage, scope, input, inputProvided);
      input = result;
      inputProvided = true;
    }
    return input;
  }

  evalStage(stage, scope, pipelineInput, hasInput) {
    // A scriptblock held in a variable is invoked with & in PowerShell, but
    // plain "$fn ..." is also valid; support both shapes.
    if (stage.name && stage.name.type === 'varref' && scope.get(stage.name.name) &&
        typeof scope.get(stage.name.name) === 'object' && scope.get(stage.name.name).__scriptblock) {
      const block = scope.get(stage.name.name);
      const args = this.evalArguments(stage.args, scope);
      return this.invokeScriptBlock(block, Array.from(args), scope);
    }
    if (stage.preParsed) {
      // first stage of a pipeline whose head was written as an expression
      return this.evalNode(stage.name, scope);
    }
    const nameNode = stage.name;
    let name;
    let target = null;

    if (nameNode.type === 'cmdword') {
      name = nameNode.value;
    } else if (nameNode.type === 'literal') {
      name = toStr(nameNode.value);
    } else if (nameNode.type === 'varref') {
      const v = scope.get(nameNode.name);
      if (typeof v === 'string' && this.host.runExternal) {
        const argv = this.evalArguments(stage.args, scope);
        return this.host.runExternal(v, Array.from(argv));
      }
      if (typeof v === 'string') { name = v; }
      else if (v && v.__function) { return this.callFunction(v, stage.args, scope, hasInput ? pipelineInput : null); }
      else throw new PSThrow(`Cannot run $${nameNode.name} as a command`);
    } else if (nameNode.type === 'member' || nameNode.type === 'call' || nameNode.type === 'staticcall' || nameNode.type === 'paren') {
      // e.g. & $script:System.FileExists  -> evaluated at execution time
      const callable = this.evalCallableReference(nameNode, scope);
      const argList = this.evalArguments(stage.args, scope);
      if (typeof callable === 'function') return callable(...Array.from(argList));
      if (callable && callable.__scriptblock) return this.invokeScriptBlock(callable, Array.from(argList), scope);
      // `& $winget.Source 'list' ...`: a path string is an executable.
      if (typeof callable === 'string' && this.host.runExternal) {
        return this.host.runExternal(callable, Array.from(argList));
      }
      throw new PSThrow(`Command target is not callable (${nameNode.type})`);
    } else {
      throw new PSThrow(`Unsupported command form: ${nameNode.type}`);
    }

    // function defined in script?
    const fn = scope.get(name);
    if (fn && fn.__function) {
      return this.callFunction(fn, stage.args, scope, hasInput ? pipelineInput : null);
    }

    // cmdlet?
    const cmdlet = this.host.cmdlets[name.toLowerCase()];
    if (cmdlet) {
      const bound = this.bindArguments(stage.args, cmdlet, scope);
      if (hasInput) bound.__pipelineInput = pipelineInput;
      return cmdlet.run(bound, this, scope);
    }

    // operator-ish word at statement level (unlikely)
    throw new PSThrow(`The term '${name}' is not recognized (not implemented by the test host)`);
  }

  // Invoke a value that PowerShell would call with &: a plain function, a
  // scriptblock held in a hashtable, or a bound method.
  invokeCallable(value, args, scope) {
    if (typeof value === 'function') return value(...Array.from(args));
    if (value && value.__scriptblock) return this.invokeScriptBlock(value, Array.from(args), scope);
    if (value && value.__external) {
      return this.host.runExternal(value.__external, Array.from(args));
    }
    throw new PSThrow('Command target is not callable');
  }

  evalCallableReference(node, scope) {
    // Resolve `$script:System.FileExists` (a { param(...) } block stored in a hashtable)
    let base;
    if (node.type === 'call') {
      // & $obj.Method(args) - the whole thing is the callable reference
      base = this.evalNode(node.base, scope);
      const target = this.getMember(base, node.name);
      const args = node.args.map(a => this.evalNode(a, scope));
      return this.invokeCallable(target, args, scope);
    }
    if (node.type === 'member') {
      base = this.evalNode(node.base, scope);
      return this.getMember(base, node.name);
    }
    if (node.type === 'staticcall') {
      base = node.base.type === 'type' ? { __type: true, name: node.base.name } : this.evalNode(node.base, scope);
      return this.staticCall(base, node.name, node.args.map(a => this.evalNode(a, scope)), scope);
    }
    return this.evalNode(node, scope);
  }

  evalArguments(argNodes, scope) {
    const positional = [];
    const named = {};
    for (const a of argNodes) {
      if (a.type === 'value') positional.push(this.evalNode(a.expr, scope));
      else if (a.type === 'param') named[a.name.toLowerCase()] = a.value ? this.evalNode(a.value.expr, scope) : true;
    }
    const out = positional.slice();
    out.__named = named;
    return out;
  }

  bindArguments(argNodes, cmdlet, scope) {
    // -ForegroundColor Cyan: bareword values that are not strings stay barewords
    const params = cmdlet.params || {};
    const named = {};
    const positional = [];
    for (const a of argNodes) {
      if (a.type === 'param') {
        const key = a.name.replace(/^-/, '').toLowerCase();
        named[key] = a.value ? this.evalNode(a.value.expr, scope) : true;
        // -Switch:$false style already yields a value
      } else if (a.type === 'value') {
        positional.push(this.evalNode(a.expr, scope));
      }
    }
    const bound = { named, positional };
    // positional args bind to the cmdlet's declared parameters in order
    const order = (cmdlet.positional && cmdlet.positional.length)
      ? cmdlet.positional
      : Object.keys(params).filter((p) => !/switch/i.test(String(params[p])));
    let idx = 0;
    for (const p of order) {
      if (idx >= positional.length) break;
      if (bound.named[p.toLowerCase()] !== undefined) continue;
      bound.named[p.toLowerCase()] = positional[idx++];
    }
    if (idx < positional.length) bound.__args = positional.slice(idx);
    if (cmdlet.defaults) {
      for (const [k, v] of Object.entries(cmdlet.defaults)) {
        if (bound.named[k] === undefined) bound.named[k] = v;
      }
    }
    return bound;
  }

  callFunction(fn, argNodes, callerScope, pipelineInput) {
    if (this.callDepth > this.maxDepth) throw new PSThrow('Call depth exceeded (recursion?)');
    const def = fn.node;
    const paramNames = getParamNames(def);
    const bound = {};

    // PowerShell binds positional args to declared params in order.
    let positional = [];
    for (const a of argNodes) {
      if (a.type === 'value') positional.push(this.evalNode(a.expr, callerScope));
      else if (a.type === 'param') {
        const key = a.name.replace(/^-/, '').toLowerCase();
        bound[key] = a.value ? this.evalNode(a.value.expr, callerScope) : true;
      }
    }
    // parameters are referenced case-insensitively, so store them lowercased
    const boundLower = {};
    for (const [k, v] of Object.entries(bound)) boundLower[k.toLowerCase()] = v;
    Object.keys(bound).forEach(k => delete bound[k]);
    Object.assign(bound, boundLower);

    // cmdlet-style: bind single positional arg to first param
    if (positional.length && paramNames.length) {
      let idx = 0;
      for (const p of paramNames) {
        if (bound[p.name.toLowerCase()] !== undefined) continue;
        const isSwitch = /switch/i.test(p.type);
        if (isSwitch) continue;
        if (idx < positional.length) {
          bound[p.name.toLowerCase()] = positional[idx++];
        }
      }
      // leftover positional values are available as $args
      bound.__args = positional.slice(idx);
    }

    const scope = new Scope(callerScope, 'function');
    scope.setLocal('args', makePSArray(bound.__args || []));
    // $PSScriptRoot / $PSCommandPath are visible inside every function
    if (!scope.vars.has('psscriptroot') && callerScope && callerScope.get('PSScriptRoot') !== undefined) {
      scope.vars.set('psscriptroot', callerScope.get('PSScriptRoot'));
    }
    for (const p of paramNames) {
      const key = p.name.toLowerCase();
      let value = bound[key];
      if (value === undefined) value = p.defaultValue;
      // An optional parameter that was not passed is $null in PowerShell, not
      // an undefined variable - otherwise `if ($null -ne $Value)` would throw.
      if (value === undefined && !/switch/i.test(p.type)) value = null;
      if (/switch/i.test(p.type) && value === undefined) value = false;
      if (/\[(int|long)\]/i.test(p.type) && value !== undefined && value !== true) value = toNum(value);
      if (/\[string\]/i.test(p.type) && value !== undefined && value !== true) value = toStr(value);
      if (/\[string\[\]\]/i.test(p.type) && value !== undefined && !Array.isArray(value)) value = [value];
      scope.setLocal(key, value);
    }
    if (pipelineInput !== null && pipelineInput !== undefined && paramNames.length &&
        bound[paramNames[0].name.toLowerCase()] === undefined) {
      scope.setLocal(paramNames[0].name.toLowerCase(), pipelineInput);
    }

    this.callDepth++;
    try {
      const result = this.execBlock(def.body.body, scope);
      if (result && result.__control) {
        if (result.__control === 'return') return result.value;
        return null;
      }
      return result;
    } finally {
      this.callDepth--;
    }
  }

  invokeScriptBlock(block, args, callerScope) {
    const scope = new Scope(block.closure || callerScope, 'function');
    const params = block.node.params || [];
    params.forEach((p, i) => {
      let v = i < args.length ? args[i] : undefined;
      if (v === undefined) v = p.defaultValue;
      scope.setLocal(p.name.toLowerCase(), v);
    });
    this.callDepth++;
    try {
      const result = this.execBlock(block.node.body.body, scope);
      if (result && result.__control && result.__control === 'return') return result.value;
      return result;
    } finally {
      this.callDepth--;
    }
  }
}

function stripChars(s, chars, side) {
  const set = new Set(toStr(chars).split(''));
  if (side === 'start') {
    let i = 0;
    while (i < s.length && set.has(s[i])) i++;
    return s.slice(i);
  }
  let j = s.length;
  while (j > 0 && set.has(s[j - 1])) j--;
  return s.slice(0, j);
}

function formatDate(date, fmt) {
  const pad = (n) => String(n).padStart(2, '0');
  return fmt
    .replace(/yyyy/g, String(date.getFullYear()))
    .replace(/MM/g, pad(date.getMonth() + 1))
    .replace(/dd/g, pad(date.getDate()))
    .replace(/HH/g, pad(date.getHours()))
    .replace(/mm/g, pad(date.getMinutes()))
    .replace(/ss/g, pad(date.getSeconds()))
    .replace(/o/g, date.toISOString());
}

function toIterable(v) {
  if (v === null || v === undefined) return [];
  if (Array.isArray(v)) return v;
  if (v instanceof PSObject) return v.entries.map(([k, val]) => val);
  if (typeof v === 'object' && typeof v[Symbol.iterator] === 'function') return Array.from(v);
  return [v];
}

const PARAM_BLOCK_RE = /function\s+[\w-]+\s*(?:\([^)]*\))?\s*\{/i;

function getParamNames(fnNode) {
  // Walk the block's raw source? The parser dropped param blocks, so recover
  // them from the AST: the first statement of a function block may be a 'nop'
  // produced by parseParamBlock. Instead we re-parse the original text.
  if (fnNode.__params) return fnNode.__params;
  return fnNode.params || [];
}

module.exports = {
  Interpreter, Scope, PSObject, PSArray, makePSArray, PSThrow,
  truthy, toStr, toNum, toIterable
};
