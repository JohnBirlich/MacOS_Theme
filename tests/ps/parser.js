// Parser + evaluator for the PowerShell subset used by MacOSify.ps1.
// See lexer.js for why this exists.

'use strict';
const fs = require('fs');
const vm = require('vm');
const { tokenize, PSThrow } = require('./lexer');

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

class Parser {
  constructor(tokens) {
    // Whitespace tokens are kept (they carry the "was preceded by a space"
    // flag) but never handed to the grammar.
    this.t = tokens.filter((tok) => tok.type !== 'ws');
    this.i = 0;
  }

  peek(offset = 0) {
    return this.t[this.i + offset];
  }
  next() {
    while (this.t[this.i] && this.t[this.i].type === 'ws') this.i++;
    return this.t[this.i++];
  }
  at(type, value) {
    const tok = this.peek();
    return tok.type === type && (value === undefined || tok.value === value);
  }
  eat(type, value) {
    if (this.at(type, value)) return this.next();
    return null;
  }
  expect(type, value) {
    const tok = this.peek();
    if (tok.type === type && (value === undefined || tok.value === value)) return this.next();
    throw new Error(`Expected ${value || type} but found '${tok.value}' (line ${tok.line})`);
  }

  skipNewlines() { while (this.at('nl')) this.next(); }
  skipSeparators() { while (this.at('nl') || this.at('punct', ';')) this.next(); }
  skipWsAndNewlines() { while (this.at('nl')) this.next(); }

  parseProgram() {
    const body = [];
    this.skipSeparators();
    while (!this.at('eof')) {
      body.push(this.parseStatement());
      this.skipSeparators();
    }
    return { type: 'block', body };
  }

  parseBlock() {
    this.expect('punct', '{');
    const body = [];
    this.skipSeparators();
    while (!this.at('punct', '}')) {
      if (this.at('eof')) throw new Error('Unterminated block');
      body.push(this.parseStatement());
      this.skipSeparators();
    }
    this.expect('punct', '}');
    return { type: 'block', body };
  }

  parseStatement() {
    // A switch statement may appear anywhere an expression can, including as
    // the value of an assignment ($x = switch (…) { … }).
    if (this.at('word', 'switch') && this.peek(1) && this.peek(1).type === 'punct' && this.peek(1).value === '(') {
      return this.parseSwitch();
    }
    // A leading attribute such as [CmdletBinding()] may decorate a param block.
    if (this.at('punct', '[')) {
      const save = this.i;
      while (this.at('punct', '[')) {
        let depth = 0;
        do {
          const t = this.next();
          if (t.type === 'punct' && t.value === '[') depth++;
          if (t.type === 'punct' && t.value === ']') depth--;
        } while (depth > 0);
        this.skipNewlines();
      }
      if (this.at('word', 'param')) {
        this.next();
        return { type: 'param', items: this.parseParamBlockTail() };
      }
      this.i = save;
    }
    const tok = this.peek();

    if (tok.type === 'word') {
      const w = tok.value.toLowerCase();
      if (w === 'function') return this.parseFunction();
      if (w === 'param') { return { type: 'param', items: this.parseParamBlock() }; }
      if (w === 'return') {
        this.next();
        if (this.at('nl') || this.at('punct', ';') || this.at('punct', '}') || this.at('eof')) {
          return { type: 'return', expr: null };
        }
        return { type: 'return', expr: this.parsePipeline() };
      }
      if (w === 'if') return this.parseIf();
      if (w === 'foreach') return this.parseForeach();
      if (w === 'for') return this.parseFor();
      if (w === 'switch') return this.parseSwitch();
      if (w === 'break') { this.next(); return { type: 'break' }; }
      if (w === 'continue') { this.next(); return { type: 'continue' }; }
      if (w === 'throw') {
        this.next();
        return { type: 'throw', expr: this.parsePipeline() };
      }
      if (w === 'try') return this.parseTry();
      if (w === 'while') {
        this.next();
        const cond = this.parseParenExpression();
        this.skipNewlines();
        const body = this.parseBlock();
        return { type: 'while', cond, body };
      }
    }

    // assignment:  $x = ...   /  $x += ...
    if (tok.type === 'var') {
      const save = this.i;
      const savePos = this.t[this.i];
      let target;
      try {
        target = this.parsePostfix();
      } catch (e) {
        this.i = save;
        throw e;
      }
      if (this.at('punct', '=') || this.at('punct', '+=') || this.at('punct', '-=')) {
        const op = this.next().value;
        const value = this.parseValueExpression();
        return { type: 'assign', target, op, value };
      }
      this.i = save;
    }

    return { type: 'expr', expr: this.parsePipeline() };
  }

  parseParamBlock() {
    this.expect('word', 'param');
    return this.parseParamBlockTail();
  }

  parseParamBlockTail() {
    this.expect('punct', '(');
    const params = [];
    this.skipSeparatorsIfAny();
    while (!this.at('punct', ')')) {
      let type = null;
      // leading [attribute] / [type] groups
      while (this.at('punct', '[')) {
        let depth = 0;
        let text = '';
        do {
          const t = this.next();
          if (t.type === 'punct' && t.value === '[') depth++;
          if (t.type === 'punct' && t.value === ']') depth--;
          text += t.value;
        } while (depth > 0);
        if (type === null && !/^\[parameter/i.test(text)) type = text;
      }
      const nameTok = this.expect('var');
      let defaultValue = undefined;
      if (this.at('punct', '=')) {
        this.next();
        defaultValue = this.parsePrimaryExpr();
      }
      params.push({ name: nameTok.value, type: type || '', defaultValue });
      this.skipSeparatorsIfAny();
      if (this.at('punct', ',')) { this.next(); this.skipSeparatorsIfAny(); }
    }
    this.expect('punct', ')');
    return params;
  }

  skipSeparatorsIfAny() {
    while (this.at('nl') || this.at('punct', ';')) this.next();
  }

  parseFunction() {
    this.expect('word', 'function');
    const nameTok = this.next();
    const name = nameTok.value;
    let body;
    // may be:  function Name { }  or  function Name($a) { }
    if (this.at('punct', '(')) {
      // skip parameter list
      let depth = 0;
      do {
        const tok = this.next();
        if (tok.type === 'punct' && tok.value === '(') depth++;
        if (tok.type === 'punct' && tok.value === ')') depth--;
      } while (depth > 0);
    }
    this.skipNewlines();
    body = this.parseBlock();
    const params = [];
    for (const stmt of body.body) {
      if (stmt.type === 'param') params.push(...stmt.items);
    }
    body.body = body.body.filter(st => st.type !== 'param');
    return { type: 'function', name, body, params };
  }

  parseIf() {
    this.expect('word', 'if');
    const cond = this.parseParenExpression();
    const then = this.parseBlock();
    let otherwise = null;
    // allow newlines between } and elseif/else
    const save = this.i;
    this.skipNewlines();
    if (this.at('word', 'elseif')) {
      otherwise = { type: 'block', body: [this.parseIfFromElse()] };
    } else if (this.at('word', 'else')) {
      this.next();
      this.skipNewlines();
      otherwise = this.parseBlock();
    } else {
      this.i = save;
    }
    return { type: 'if', cond, then, otherwise };
  }

  parseIfFromElse() {
    // 'elseif (cond) { }' -> if node without the leading 'if'
    this.expect('word', 'elseif');
    const cond = this.parseParenExpression();
    const then = this.parseBlock();
    let otherwise = null;
    const save = this.i;
    this.skipNewlines();
    if (this.at('word', 'elseif')) otherwise = { type: 'block', body: [this.parseIfFromElse()] };
    else if (this.at('word', 'else')) { this.next(); this.skipNewlines(); otherwise = this.parseBlock(); }
    else this.i = save;
    return { type: 'if', cond, then, otherwise };
  }

  parseForeach() {
    this.expect('word', 'foreach');
    const save = this.i;
    // "foreach ($x in $y)"  or  the statement keyword
    if (this.at('punct', '(')) {
      this.next();
      const varTok = this.expect('var');
      this.expect('word', 'in');
      const iterable = this.parsePipeline();
      this.expect('punct', ')');
      this.skipNewlines();
      const body = this.parseBlock();
      return { type: 'foreach', variable: varTok.value, iterable, body };
    }
    this.i = save;
    return this.parsePipeline();
  }

  parseFor() {
    this.expect('word', 'for');
    this.expect('punct', '(');
    const init = this.parseStatement();
    this.expect('punct', ';');
    const cond = this.parsePipeline();
    this.expect('punct', ';');
    const step = this.parseStatement();
    this.expect('punct', ')');
    this.skipNewlines();
    const body = this.parseBlock();
    return { type: 'for', init, cond, step, body };
  }

  parseSwitch() {
    this.expect('word', 'switch');
    let subject;
    if (this.at('punct', '(')) subject = this.parseParenExpression();
    else subject = this.parsePrimaryExpr();
    this.skipNewlines();
    this.expect('punct', '{');
    const clauses = [];
    this.skipSeparators();
    while (!this.at('punct', '}')) {
      let cond;
      if (this.at('word', 'default')) {
        this.next();
        cond = { type: 'literal', value: true, isDefault: true };
      } else {
        cond = this.parsePrimaryExpr();
      }
      this.skipNewlines();
      const body = this.parseBlock();
      clauses.push({ cond, body });
      this.skipSeparators();
    }
    this.expect('punct', '}');
    return { type: 'switch', subject, clauses };
  }

  parseTry() {
    this.expect('word', 'try');
    this.skipNewlines();
    const body = this.parseBlock();
    this.skipNewlines();
    let handler = null;
    let finalBlock = null;
    if (this.at('word', 'catch')) {
      this.next();
      // optional [Type]
      if (this.at('punct', '[')) {
        let depth = 0;
        do { const t = this.next(); if (t.value === '[') depth++; if (t.value === ']') depth--; } while (depth > 0);
      }
      this.skipNewlines();
      handler = this.parseBlock();
      this.skipNewlines();
    }
    if (this.at('word', 'finally')) {
      this.next();
      this.skipNewlines();
      finalBlock = this.parseBlock();
    }
    return { type: 'try', body, handler, finalBlock };
  }

  // The value side of an assignment: any statement form, including if/switch.
  parseValueExpression() {
    const tok = this.peek();
    if (tok.type === 'word') {
      const w = tok.value.toLowerCase();
      if (w === 'switch' && this.peek(1) && this.peek(1).value === '(') return this.parseSwitch();
      if (w === 'if' && this.peek(1) && this.peek(1).value === '(') {
        const node = this.parseIf();
        return { type: 'ifvalue', node };
      }
      if (w === 'try') {
        const node = this.parseTry();
        return { type: 'ifvalue', node };
      }
    }
    return this.parsePipeline();
  }

  parseParenExpression() {
    this.expect('punct', '(');
    // conditions may be a whole pipeline: (Test-RegKey -Key $Key)
    const expr = this.parsePipeline();
    this.expect('punct', ')');
    return expr;
  }

  // Not used: comma handling happens in parsePostfix/parsePrimary.
  parsePipeline() {
    const first = this.parseExpression(0);
    if (this.at('punct', '|')) {
      return this.parseCommandWithFirstStage(first);
    }
    return first;
  }

  parsePipelineOld() {
    // `Word = value` (three spaces between the two are allowed in PowerShell)
    const tok = this.peek();
    const next = this.peek(1);
    if (tok.type === 'word' && next && next.type === 'punct' && next.value === '=') {
      this.next();
      this.expect('punct', '=');
      const value = this.parsePipeline();
      return { type: 'assign', target: { type: 'literal', value: tok.value }, op: '=', value };
    }
    return this.parseExpression(0);
  }

  // Binary operator precedence (higher binds tighter).
  static OPS = {
    '-or': 1, '-and': 2,
    '-eq': 4, '-ne': 4, '-ieq': 4, '-ine': 4, '-ceq': 4,
    '-lt': 4, '-le': 4, '-gt': 4, '-ge': 4,
    '-like': 4, '-notlike': 4, '-match': 4, '-notmatch': 4,
    '-contains': 4, '-notcontains': 4, '-in': 4, '-notin': 4,
    '-is': 4, '-as': 4,
    '+': 5, '-': 5, '*': 6, '/': 6, '%': 6,
    '-shl': 6, '-shr': 6, '-bor': 6, '-band': 6, '-bxor': 6,
    // '-f', '-replace', '-join' and '-split' take comma-separated arguments, so
    // PowerShell binds them LOOSER than the comma operator.
    '-f': 0, '-replace': 0, '-join': 0, '-split': 0
  };

  parseExpression(minPrec) {
    let left = this.parseUnary();
    while (true) {
      const tok = this.peek();
      let op = null;
      if (tok.type === 'punct' || tok.type === 'word') op = tok.value;
      if (!op || Parser.OPS[op] === undefined) break;
      // A '-' that was written with a leading space belongs to a parameter or a
      // command name (Set-StrictMode, Get-Item -Path), not to a subtraction.
      if ((tok.value === '-' || tok.value === '+')) {
        // ' - 1' is a parameter or a command continuation; ' - 1' with the space
        // only before the sign is still subtraction in PowerShell, so the
        // deciding factor is what follows: an expression can follow a binary
        // operator, a word cannot.
        const next = this.peek(1);
        const rightIsWord = next && (next.type === 'word' || (next.type === 'punct' && next.value === '-'));
        if (rightIsWord) break;
      }
      if (tok.type === 'word' && !tok.leadSpace) break;
      const rawPrec = Parser.OPS[op];
      // Precedence 0: binds looser than the comma operator, so its right side
      // is parsed at the comma level (-f a, b).
      const prec = rawPrec === 0 ? 1 : rawPrec;
      if (prec < minPrec) break;
      this.next();
      const rhs = this.parseExpression(rawPrec === 0 ? 1 : prec + 1);
      left = { type: 'binary', op, left, right: rhs };
    }
    if (minPrec <= 1) {
      // PowerShell's comma operator builds arrays and binds loosest of all.
      const items = [left];
      while (this.at('punct', ',')) {
        this.next();
        this.skipNewlines();
        items.push(this.parseExpression(2));
      }
      if (items.length > 1) left = { type: 'comma', items };
    }
    return left;
  }

  parseUnary() {
    const tok = this.peek();
    if (tok.type === 'punct' && tok.value === '-not') {
      this.next();
      return { type: 'not', expr: this.parseUnary() };
    }
    if (tok.type === 'punct' && tok.value === ',') {
      // unary comma: wrap a single value in an array
      this.next();
      return { type: 'arraywrap', expr: this.parseUnary() };
    }

    if (tok.type === 'punct' && tok.value === '-') {
      this.next();
      return { type: 'negate', expr: this.parseUnary() };
    }
    if (tok.type === 'punct' && tok.value === '!') {
      this.next();
      return { type: 'not', expr: this.parseUnary() };
    }
    return this.parsePostfix();
  }

  parsePostfix() {
    return this.parsePostfixWith(this.parsePrimary.bind(this));
  }

  parsePostfixWith(primaryFn) {
    let node = primaryFn();
    while (true) {
      if (this.at('punct', '.')) {
        this.next();
        const member = this.next();
        if (member.type !== 'word' && member.type !== 'var') {
          throw new Error(`Expected a member name after '.' (line ${member.line})`);
        }
        node = { type: 'member', base: node, name: member.value };
      } else if (this.at('punct', '::')) {
        this.next();
        const member = this.next();
        if (this.at('punct', '(')) {
          const args = this.parseArgumentList();
          node = { type: 'staticcall', base: node, name: member.value, args };
        } else {
          node = { type: 'staticmember', base: node, name: member.value };
        }
      } else if (this.at('punct', '(') && node.type === 'member') {
        const args = this.parseArgumentList();
        node = { type: 'call', base: node.base, name: node.name, args };
      } else if (this.at('punct', '++') || this.at('punct', '--')) {
        const op = this.next().value;
        node = { type: 'incdec', target: node, op };
      } else if (this.at('punct', '[')) {
        this.next();
        const idx = this.parseExpression(0);
        this.expect('punct', ']');
        node = { type: 'index', base: node, index: idx };
      } else {
        break;
      }
    }
    return node;
  }

  startsCommand() {
    // Only unambiguous command starts; anything else is an expression.
    const tok = this.peek();
    if (!tok) return false;
    if (tok.type === 'str' && tok.quoted === 'bare') return true;
    if (tok.type === 'word' && !Parser.OPS[tok.value.toLowerCase()]) return true;
    if (tok.type === 'punct' && tok.value === '&') return true;
    return false;
  }

  looksLikeExpressionType() {
    // [Type]::Member, [Type]$var, [Type]('x') -> expression;  [Type]$x = 1 -> command
    let i = this.i + 1;
    let depth = 1;
    while (i < this.t.length && depth > 0) {
      const tok = this.t[i];
      if (tok.type === 'punct' && tok.value === '[') depth++;
      if (tok.type === 'punct' && tok.value === ']') depth--;
      i++;
    }
    const after = this.t[i];
    if (!after) return false;
    if (after.type === 'punct' && (after.value === '::' || after.value === '.')) return true;
    if (after.type === 'var') {
      const next = this.t[i + 1];
      return !(next && next.type === 'punct' && next.value === '=');
    }
    if (after.type === 'punct' && (after.value === '(' || after.value === '@(' || after.value === '@{')) return true;
    if (after.type === 'str' || after.type === 'num') return true;
    return false;
  }

  skipWsTokens() {
    while (this.t[this.i] && this.t[this.i].type === 'ws') this.i++;
  }

  parseArgumentList() {
    this.skipWsTokens();
    this.expect('punct', '(');
    const args = [];
    // newlines are legal inside parentheses
    while (true) {
      this.skipWsTokens();
      this.skipNewlines();
      if (this.at('punct', ')')) break;
      args.push(this.parseExpression(0));
      this.skipWsTokens();
      this.skipNewlines();
      if (this.at('punct', ',')) { this.next(); continue; }
      break;
    }
    this.skipWsTokens();
    this.skipNewlines();
    this.expect('punct', ')');
    return args;
  }

  parsePrimaryInner() {
    const tok = this.peek();

    if (tok.type === 'punct' && tok.value === '(') {
      this.next();
      // A parenthesised group holds any expression, including a pipeline. The
      // comma operator is disabled here: PowerShell binds
      // ('a' -replace 'b', 'c') as ("a" -replace "b"), "c".
      const items = [];
      items.push(this.parseExpression(0));
      while (this.at('punct', ',')) {
        this.next();
        this.skipNewlines();
        items.push(this.parseExpression(0));
      }
      let expr = items[0];
      if (items.length > 1) {
        // the first element must be the full binary expression, not a fragment
        expr = { type: 'comma', items };
      }
      if (this.at('punct', '|')) expr = this.parseCommandWithFirstStage(expr);
      this.expect('punct', ')');
      return { type: 'paren', expr };
    }

    if (this.startsCommand()) {
      return this.parseCommand();
    }

    if (tok.type === 'punct' && tok.value === '$( ') { /* unreachable */ }
    if (tok.type === 'punct' && tok.value === '$(') {
      this.next();
      const body = [];
      while (true) {
        this.skipSeparators();
        if (this.at('punct', ')')) break;
        body.push(this.parseStatement());
      }
      this.expect('punct', ')');
      return { type: 'subexpr', body };
    }

    if (tok.type === 'punct' && tok.value === '@(') {
      this.next();
      const body = [];
      this.skipNewlines();
      while (true) {
        this.skipSeparators();
        if (this.at('punct', ')')) break;
        body.push(this.parseStatement());
      }

      this.expect('punct', ')');
      return { type: 'arrayexpr', body };
    }

    if (tok.type === 'punct' && tok.value === '@{') {
      this.next();
      const pairs = [];
      this.skipSeparators();
      while (!this.at('punct', '}')) {
        let key = null;
        if (this.at('word')) { key = { type: 'literal', value: this.next().value }; }
        else if (this.at('str')) { key = { type: 'literal', value: this.next().value }; }
        else if (this.at('num')) { key = { type: 'literal', value: Number(this.next().value) }; }
        else if (this.at('var')) { key = { type: 'varref', name: this.next().value }; }
        else throw new Error(`Unexpected token in hashtable: ${this.peek().value} (line ${this.peek().line})`);
        this.expect('punct', '=');
        const value = this.parseExpression(0);
        pairs.push({ key, value });
        this.skipNewlines();
        if (this.at('punct', ';')) { this.next(); this.skipSeparators(); }
      }
      this.expect('punct', '}');
      return { type: 'hashtable', pairs };
    }

        if (tok.type === 'punct' && tok.value === '@' && this.peek(1) && this.peek(1).type === 'punct' && this.peek(1).value === '{') {
      this.next(); this.next();
      const pairs = [];
      this.skipSeparators();
      while (!this.at('punct', '}')) {
        const keyTok = this.next();
        this.expect('punct', '=');
        pairs.push({ key: { type: 'literal', value: keyTok.value }, value: this.parseExpression(0) });
        this.skipSeparators();
      }
      this.expect('punct', '}');
      return { type: 'hashtable', pairs };
    }

    if (tok.type === 'punct' && tok.value === '{') {
      return this.parseScriptBlock();
    }

    if (tok.type === 'punct' && tok.value === '[') {
      // type cast [Type]$expr  or type literal [Type]
      this.next();
      let typeName = '';
      let depth = 1;
      while (depth > 0) {
        const t = this.next();
        if (t.type === 'eof') throw new Error('Unterminated type name');
        if (t.type === 'punct' && t.value === '[') depth++;
        if (t.type === 'punct' && t.value === ']') { depth--; if (depth === 0) break; }
        typeName += t.value === '[' ? '[' : t.value;
        if (t.type === 'punct' && t.value === '[') typeName += '';
      }
      if (this.at('punct', '::')) {
        this.next();
        const member = this.next();
        const args = this.at('punct', '(') ? this.parseArgumentList() : [];
        return { type: 'staticcall', base: { type: 'type', name: typeName }, name: member.value, args };
      }
      if (this.at('punct', '(')) {
        // [Type](expr) is a cast of a parenthesised value, not a constructor
        const args = this.parseArgumentList();
        const inner = args.length === 1 ? args[0] : { type: 'comma', items: args };
        return { type: 'cast', typeName, expr: inner };
      }
      if (this.at('punct', '.')) {
        // [type]::X handled above; otherwise a cast of a member access
        const expr = this.parsePostfix();
        return { type: 'cast', typeName, expr };
      }
      // [Type] applied to the next expression, or a bare type name used as value
      const nextTok = this.peek();
      if (nextTok.type === 'str' || nextTok.type === 'var' || nextTok.type === 'num' ||
          (nextTok.type === 'punct' && (nextTok.value === '(' || nextTok.value === '$(' || nextTok.value === '@{' || nextTok.value === '@('))) {
        const expr = this.parseUnary();
        return { type: 'cast', typeName, expr };
      }
      return { type: 'type', name: typeName };
    }

    if (tok.type === 'var') {
      this.next();
      return { type: 'varref', name: tok.value };
    }

    if (tok.type === 'num') {
      this.next();
      let v;
      if (/^0x/i.test(tok.value)) v = parseInt(tok.value, 16);
      else if (/^0b/i.test(tok.value)) v = parseInt(tok.value.slice(2), 2);
      else v = Number(tok.value);
      return { type: 'literal', value: v };
    }

    if (tok.type === 'str') {
      this.next();
      if (tok.quoted === 'single' || tok.hereString && tok.quoted === 'single') {
        return { type: 'literal', value: tok.value };
      }
      if (tok.quoted === 'double') {
        return { type: 'interp', text: tok.value };
      }
      // bareword
      return { type: 'literal', value: tok.value };
    }

    throw new Error(`Unexpected token '${tok.value}' in expression (line ${tok.line})`);
  }

  parseScriptBlock() {
    const body = this.parseBlock();
    // A leading param(...) applies to the scriptblock; keep it with the block
    // so invokeScriptBlock can bind arguments to it.
    const params = [];
    for (const stmt of body.body) {
      if (stmt.type === 'param') params.push(...stmt.items);
    }
    body.body = body.body.filter((st) => st.type !== 'param');
    return { type: 'scriptblock', body, params };
  }

  // Used inside commands/arguments: never re-enters command parsing.
  parsePrimaryExpr() {
    // Values only: never re-enters command parsing. A bare word here is a
    // string argument (Get-Item System.Collections.ArrayList).
    // Parenthesised / @( ) / @{ } groups are handled by the general parser.
    const tok = this.peek();
    if (tok.type === 'punct' && (tok.value === '(' || tok.value === '@(' || tok.value === '@{' || tok.value === '$(')) {
      return originalParsePrimary.call(this);
    }
    if (tok.type === 'word') {
      this.next();
      return { type: 'literal', value: tok.value };
    }
    return originalParsePrimary.call(this);
  }

  parseCommand(firstExpr = null) {
    const stages = [];
    const parseStage = (expr) => {
      if (expr) return { name: expr, args: [], preParsed: true };
      let nameNode = null;

      // Command name: bareword / variable / module-qualified word, possibly [Type]::Method
      const tok = this.peek();
      if (tok.type === 'punct' && tok.value === '[') {
        nameNode = this.parsePrimaryInner();
      } else if (tok.type === 'punct' && tok.value === '$(') {
        nameNode = this.parsePrimaryInner();
      } else if (tok.type === 'punct' && tok.value === '(') {
        nameNode = this.parsePrimaryInner();
      } else if (tok.type === 'punct' && tok.value === '&') {
        this.next();
        nameNode = this.parsePrimaryInner();
      } else if (tok.type === 'var') {
        nameNode = this.parsePrimaryInner();
      } else {
        const t = this.next();
        if (t.type === 'word') nameNode = { type: 'cmdword', value: t.value };
        else if (t.type === 'str') nameNode = { type: 'literal', value: t.value };
        else throw new Error(`Unexpected token in command: ${t.value} (line ${t.line})`);
      }

      // optional member / static call on the name (e.g. [Enum]::X(...))
      while (this.at('punct', '::') || this.at('punct', '.')) {
        const sep = this.next().value;
        const member = this.next();
        if (sep === '::') {
          const args = this.at('punct', '(') ? this.parseArgumentList() : [];
          nameNode = { type: 'staticcall', base: nameNode, name: member.value, args };
        } else if (this.at('punct', '(')) {
          const args = this.parseArgumentList();
          nameNode = { type: 'call', base: nameNode, name: member.value, args };
        } else {
          nameNode = { type: 'member', base: nameNode, name: member.value };
        }
      }
      // NOTE: Foo($a) is NOT a call in PowerShell - it is a command with one
      // parenthesised argument - so this deliberately falls through to the
      // argument loop below.

      const args = [];
      while (true) {
        const t = this.peek();
        if (t.type === 'eof' || t.type === 'nl' || t.type === 'ws') break;
        if (t.type === 'punct' && ['|', ';', '}', ')', ']', ','].includes(t.value)) break;
        if (t.type === 'punct' && t.value === '>') { break; }
        if (t.type === 'num' && this.peek(1) && this.peek(1).type === 'punct' && this.peek(1).value === '>') {
          // stream redirection such as 2>&1 or 2>$null - accept and keep going
          this.next();
          this.next(); // '>'
          if (this.at('punct', '&')) this.next();
          const target = this.next();
          while (this.at('nl') || this.at('punct', ';')) break;
          continue;
        }
        if (t.type === 'punct' && ['-eq', '-ne', '-lt', '-gt', '-le', '-ge', '-and', '-or', '-not', '-like', '-match', '-f', '-replace', '-join', '-split', '-contains', '-is', '-as', '-in', '-shl', '-shr'].includes(t.value)) break;
        if (t.type === 'word' && ['-eq', '-ne', '-lt', '-gt', '-le', '-ge', '-and', '-or', '-not', '-like', '-match', '-f', '-replace', '-join', '-split', '-contains', '-is', '-as', '-in', '-shl', '-shr'].includes(t.value)) break;
        if (t.type === 'punct' && t.value === '(') {
          // parenthesised expression as argument: consume the '(' here, because
          // parsing a group is what that token means.
          const group = originalParsePrimary.call(this);
          args.push({ type: 'value', expr: group });
          continue;
        }
        if (t.type === 'punct' && t.value === '$(') {
          args.push({ type: 'value', expr: this.parsePrimaryInner() });
          continue;
        }
        if (t.type === 'punct' && t.value === '@{') {
          args.push({ type: 'value', expr: this.parsePrimaryInner() });
          continue;
        }
        if (t.type === 'punct' && t.value === '{') {
          args.push({ type: 'value', expr: this.parseScriptBlock() });
          continue;
        }
        if (t.type === 'punct' && t.value === '[') {
          args.push({ type: 'value', expr: this.parsePrimaryInner() });
          continue;
        }
        if (t.type === 'word' && t.value.startsWith('-') && t.value.length > 1 && t.value.includes(':')) {
          // a switch parameter with a value, e.g. -SkipRestorePoint:$false
          this.next();
          const parts = t.value.split(':');
          const name = parts[0];
          const rest = parts.slice(1).join(':');
          let valueExpr;
          if (rest === '') {
            const vt = this.peek();
            if (vt.type === 'punct' && vt.value === '$(') valueExpr = this.parsePrimaryInner();
            else valueExpr = this.parsePrimaryExpr();
          } else if (rest === '$true') {
            valueExpr = { type: 'literal', value: true };
          } else if (rest === '$false') {
            valueExpr = { type: 'literal', value: false };
          } else {
            valueExpr = { type: 'literal', value: rest };
          }
          args.push({ type: 'param', name, value: { type: 'value', expr: valueExpr } });
          continue;
        }
        if (t.type === 'punct' && t.value === '-') {
          // could be a negative number or a parameter like -Value (lexed as word)
          this.next();
          const after = this.peek();
          if (after.type === 'num') {
            this.next();
            args.push({ type: 'value', expr: { type: 'literal', value: -Number(after.value) } });
            continue;
          }
          if (after.type === 'var') {
            args.push({ type: 'value', expr: { type: 'negate', expr: this.parsePrimaryInner() } });
            continue;
          }
          // not an argument: put the '-' back so the caller sees it
          this.i--;
          break;
        }
        // word that starts with '-' => parameter
        if (t.type === 'word' && t.value.startsWith('-') && t.value.length > 1) {
          this.next();
          let name = t.value;
          let colonArg = null;
          const parts = name.split(':');
          if (parts.length > 1) { name = parts[0]; colonArg = parts.slice(1).join(':'); }
          if (colonArg === '') colonArg = null;

          if (colonArg !== null) {
            // -Name:$value  => value expression
            const vt = this.peek();
            let valueExpr;
            if (vt.type === 'punct' && vt.value === '$(') valueExpr = this.parsePrimaryInner();
            else if (vt.type === 'var') valueExpr = this.parsePrimaryInner();
            else if (vt.type === 'str') valueExpr = this.parsePrimaryInner();
            else valueExpr = { type: 'literal', value: colonArg };
            args.push({ type: 'param', name, value: { type: 'value', expr: valueExpr } });
            continue;
          }

          // switch parameter followed by an expression on the same line?
          const nextTok = this.peek();
          const isBoundary = nextTok.type === 'eof' || nextTok.type === 'nl' ||
            (nextTok.type === 'punct' && ['|', ';', '}', ')', ']', ','].includes(nextTok.value)) ||
            (nextTok.type === 'word' && nextTok.value.startsWith('-') && Parser.OPS[nextTok.value] === undefined && !['-and', '-or'].includes(nextTok.value)) ||
            (nextTok.type === 'punct' && ['-eq', '-ne', '-gt', '-lt', '-ge', '-le', '-and', '-or'].includes(nextTok.value));

          if (isBoundary) {
            args.push({ type: 'param', name, value: null });
            continue;
          }
          // parameter with a value (a bareword value stays a string, but a
          // variable value keeps its member chain: -Parent $X.Y.Z)
          const valueExpr = this.parsePostfixWith(this.parsePrimaryExpr.bind(this));
          args.push({ type: 'param', name, value: { type: 'value', expr: valueExpr } });
          continue;
        }

        if (t.type === 'str' || t.type === 'num' || t.type === 'var' || t.type === 'word') {
          // An argument is a value, not a nested command (Get-Item Foo, not
          // Get-Item (Foo)).
          const expr = this.parsePostfixWith(this.parsePrimaryExpr.bind(this));
          args.push({ type: 'value', expr });
          continue;
        }

        throw new Error(`Unexpected token '${t.value}' in command arguments (line ${t.line})`);
      }
      return { name: nameNode, args };
    };

    stages.push(parseStage(firstExpr));
    while (this.at('punct', '|')) {
      this.next();
      stages.push(parseStage());
    }
    return { type: 'command', stages };
  }
}

const originalParsePrimary = Parser.prototype.parsePrimaryInner;

Parser.prototype.parsePrimary = function () {
  const tok = this.peek();
  // `$name(` at the start of a statement is a command; in an expression it is
  // a call on the value, so only the pipeline-start rule below decides that.
  const isCommand =
    (tok.type === 'word' && !Parser.OPS[tok.value.toLowerCase()]) ||
    (tok.type === 'punct' && tok.value === '-' && this.peek(1) &&
      this.peek(1).type === 'word' && !['not', 'and', 'or'].includes(this.peek(1).value.toLowerCase())) ||
    (tok.type === 'punct' && tok.value === '&') ||
    (tok.type === 'punct' && tok.value === '[' && this.looksLikeCommandType() && !this.looksLikeExpressionType());

  if (isCommand) return this.parseCommand();
  return originalParsePrimary.call(this);
};

Parser.prototype.looksLikeCommandType = function () {
  // [Type]::Member(...)  or  [Type]$x  are expressions; anything else is a command.
  let i = this.i + 1;
  let depth = 1;
  while (i < this.t.length && depth > 0) {
    const tok = this.t[i];
    if (tok.type === 'punct' && tok.value === '[') depth++;
    if (tok.type === 'punct' && tok.value === ']') depth--;
    i++;
  }
  const after = this.t[i];
  if (!after) return false;
  if (after.type === 'punct' && after.value === '::') return false;
  if (after.type === 'var') return false;
  if (after.type === 'punct' && after.value === '.') return false;
  // [Type] on its own is a type literal ([type], [int]), not a command
  if (after.type === 'eof' || after.type === 'nl') return false;
  if (after.type === 'punct' && ['|', ';', ')', ']', ',', '}', '=', '+', '-eq', '-ne'].includes(after.value)) return false;
  return true;
};

Parser.prototype.parseCommandWithFirstStage = function (firstExpr) {
  const stages = [{ name: firstExpr, args: [], preParsed: true }];
  while (this.at('punct', '|')) {
    this.next();
    // remainder handled by parseCommand's stage parser
    const rest = this.parseCommandFromCurrentPosition();
    for (const st of rest.stages) stages.push(st);
  }
  return { type: 'command', stages };
};

Parser.prototype.parseCommandFromCurrentPosition = function () {
  const stages = [];
  const nameTok = this.next();
  if (nameTok.type !== 'word') {
    throw new Error(`Expected a command name after '|' (line ${nameTok.line})`);
  }
  const name = { type: 'cmdword', value: nameTok.value };
  const args = [];
  while (true) {
    const t = this.peek();
    if (!t || t.type === 'eof' || t.type === 'nl' || t.type === 'punct' && ['|', ';', '}', ')', ']', ','].includes(t.value)) break;
    if (t.type === 'word' && t.value.startsWith('-')) {
      const p = this.next();
      const nxt = this.peek();
      let value = null;
      if (nxt && !(nxt.type === 'punct' && ['|', ';', '}', ')', ']', ','].includes(nxt.value)) &&
          !(nxt.type === 'word' && nxt.value.startsWith('-'))) {
        value = { type: 'value', expr: this.parsePrimaryExpr() };
      }
      args.push({ type: 'param', name: p.value, value });
      continue;
    }
    if (t.type === 'punct' && t.value === '{') { args.push({ type: 'value', expr: this.parseScriptBlock() }); continue; }
    if (t.type === 'punct' && t.value === '-') {
      // negative number argument
      this.next();
      const n = this.next();
      args.push({ type: 'value', expr: { type: 'literal', value: -Number(n.value) } });
      continue;
    }
    args.push({ type: 'value', expr: this.parsePrimaryExpr() });
  }
  stages.push({ name, args });
  return { type: 'command', stages };
};

module.exports = { Parser, tokenize, PSThrow };
