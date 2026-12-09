// A small PowerShell-subset interpreter.
//
// Why this exists: the app only ever runs on Windows, but its logic must be
// verified here. Rather than reimplementing the logic in the test (which tests
// nothing), this interprets the real function bodies from MacOSify.ps1 with a
// stubbed environment: an in-memory registry, an in-memory file system and
// stubs for the Windows-only cmdlets.
//
// It is a test tool, not a PowerShell implementation: only the syntax the app
// actually uses is supported. Anything unimplemented throws loudly.

'use strict';
const fs = require('fs');
const path = require('path');

class PSThrow extends Error {
  constructor(message) { super(message); this.ps = true; }
}

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

const OPERATORS = [
  '-and', '-or', '-not', '-eq', '-ne', '-lt', '-le', '-gt', '-ge',
  '-like', '-notlike', '-match', '-notmatch', '-replace', '-split', '-join',
  '-contains', '-notcontains', '-in', '-notin', '-shl', '-shr', '-as', '-is',
  '-bor', '-band', '-bxor', '-ceq', '-ine', '-ieq', '-f'
];

const PUNCT = [
  '|', '&', ';', '(', ')', '{', '}', '[', ']', ',', '.', '=', '+=', '-=', '++', '--',
  '>', '<', '!=', '+', '-', '*', '/', '%', '!', '::', '?', ':'
];

function tokenize(src) {
  const tokens = [];
  let sawSpace = false;
  let i = 0;
  const n = src.length;
  let line = 1;

  const isWordChar = (c) => /[A-Za-z0-9_\-$.:\\\/~]/.test(c);

  while (i < n) {
    const c = src[i];

    if (c === '\n') { tokens.push({ type: 'nl', value: '\n', line }); i++; line++; continue; }
    if (c === '\r') { i++; continue; }

    // whitespace
    if (c === ' ' || c === '\t') {
      let j = i;
      while (j < n && (src[j] === ' ' || src[j] === '\t')) j++;
      if (j < n && src[j] === '#') { i = j; continue; } // comment right after space
      tokens.push({ type: 'ws', value: src.slice(i, j), line });
      i = j;
      continue;
    }

    // comments
    if (c === '#') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (c === '<' && src[i + 1] === '#') {
      const end = src.indexOf('#>', i + 2);
      if (end < 0) throw new Error(`Unterminated block comment at line ${line}`);
      const chunk = src.slice(i, end + 2);
      for (const ch of chunk) if (ch === '\n') line++;
      i = end + 2;
      continue;
    }

    // backtick: line continuation
    if (c === '`') {
      if (src[i + 1] === '\n') { i += 2; line++; tokens.push({ type: 'nl', value: '\n', line }); continue; }
      if (src[i + 1] === '\r' && src[i + 2] === '\n') { i += 3; line++; tokens.push({ type: 'nl', value: '\n', line }); continue; }
      // escaped char inside double quotes is handled there; here treat as literal char
      tokens.push({ type: 'str', value: src[i + 1] || '', line, quoted: 'bare' });
      i += 2;
      continue;
    }

    // single quoted string
    if (c === "'") {
      let j = i + 1;
      let out = '';
      while (j < n) {
        if (src[j] === "'" && src[j + 1] === "'") { out += "'"; j += 2; continue; }
        if (src[j] === "'") break;
        if (src[j] === '\n') line++;
        out += src[j++];
      }
      if (j >= n) throw new Error(`Unterminated single quoted string at line ${line}`);
      tokens.push({ type: 'str', value: out, line, quoted: 'single' });
      i = j + 1;
      continue;
    }

    // double quoted string
    if (c === '"') {
      let j = i + 1;
      let out = '';
      while (j < n) {
        if (src[j] === '`') {
          const nx = src[j + 1];
          if (nx === 'n') { out += '\n'; j += 2; continue; }
          if (nx === 'r') { out += '\r'; j += 2; continue; }
          if (nx === 't') { out += '\t'; j += 2; continue; }
          if (nx === '"') { out += '"'; j += 2; continue; }
          if (nx === '$') { out += '$'; j += 2; continue; }
          if (nx === '`') { out += '`'; j += 2; continue; }
          if (nx === '\n') { j += 2; line++; continue; }
          out += nx; j += 2; continue;
        }
        if (src[j] === '"' && src[j + 1] === '"') { out += '""'; j += 2; continue; }
        if (src[j] === '"') break;
        if (src[j] === '\n') line++;
        out += src[j++];
      }
      if (j >= n) throw new Error(`Unterminated double quoted string at line ${line}`);
      tokens.push({ type: 'str', value: out, line, quoted: 'double' });
      i = j + 1;
      continue;
    }

    // here-string
    if (c === '@' && (src[i + 1] === '{' || src[i + 1] === '(')) {
      tokens.push({ type: 'punct', value: '@' + src[i + 1], line });
      i += 2;
      continue;
    }

    if (c === '@' && (src[i + 1] === '"' || src[i + 1] === "'")) {
      const q = src[i + 1];
      let j = src.indexOf('\n', i);
      if (j < 0) throw new Error('Unterminated here-string');
      const terminator = q + '@';
      let end = j;
      while (true) {
        const next = src.indexOf('\n', end + 1);
        const lineText = src.slice(end + 1, next < 0 ? n : next);
        if (lineText.trim() === terminator) { end = next < 0 ? n : next; break; }
        if (next < 0) throw new Error('Unterminated here-string');
        end = next;
      }
      const body = src.slice(j + 1, src.lastIndexOf('\n', end));
      for (const ch of src.slice(i, end)) if (ch === '\n') line++;
      tokens.push({ type: 'str', value: body, line, quoted: q === '"' ? 'double' : 'single', hereString: true });
      i = end + 1;
      continue;
    }

    // variable
    if (c === '$') {
      if (src[i + 1] === '(') { tokens.push({ type: 'punct', value: '$(' , line }); i += 2; continue; }
      if (src[i + 1] === '{') { tokens.push({ type: 'punct', value: '${', line }); i += 2; continue; }
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_:]/.test(src[j])) j++;
      if (j === i + 1) { tokens.push({ type: 'str', value: '$', line, quoted: 'bare' }); i++; continue; }
      let name = src.slice(i + 1, j);
      // member access chain is handled by parser via '.' tokens
      tokens.push({ type: 'var', value: name, line });
      i = j;
      continue;
    }

    // numbers
    if (/[0-9]/.test(c)) {
      let j = i;
      while (j < n && /[0-9a-fA-FxX.]/.test(src[j])) {
        if (src[j] === '.' && !/[0-9]/.test(src[j + 1] || '')) break;
        j++;
      }
      tokens.push({ type: 'num', value: src.slice(i, j), line });
      i = j;
      continue;
    }

    // word operators (-eq, -shl, -bor, ...) are their own tokens
    const wordOp = OPERATORS.find((op) => src.startsWith(op, i) && !/[A-Za-z0-9_]/.test(src[i + op.length] || ''));
    if (wordOp) {
      tokens.push({ type: 'punct', value: wordOp, line });
      i += wordOp.length;
      continue;
    }

    // punctuation (longest match first). A '-' followed by a letter is a
    // parameter or command name (-Key, Set-StrictMode), not an operator.
    const dashParam = c === '-' && /[A-Za-z_.?]/.test(src[i + 1] || '');
    const punct = dashParam ? null : PUNCT.find((p) => src.startsWith(p, i));
    if (punct) {
      tokens.push({ type: 'punct', value: punct, line });
      i += punct.length;
      continue;
    }

    // bareword (command name, argument, type name)
    let j = i;
    let word = '';
    while (j < n) {
      const ch = src[j];
      if (/[\s]/.test(ch)) break;
      if ('|&;(){}'.includes(ch)) break;
      if (ch === ',') break;
      if (ch === '#' ) break;
      // '-' begins a parameter or an operator: stop
      if (ch === '-' && /[A-Za-z0-9_]/.test(src[j + 1] || '') && word.length > 0) {
        const rest = src.slice(j);
        const isOp = OPERATORS.some(op => rest.startsWith(op) && !/[A-Za-z0-9_]/.test(rest[op.length] || ''));
        if (isOp) break;
        // parameter or dash-word: keep going (e.g. New-Object, -Value)
      }
      // '=' stops (assignment) unless part of a name? treat as punctuation
      if (ch === '=') break;
      // '++' / '--' are postfix operators, not part of a member name
      if (ch === '+' && src[j + 1] === '+') break;
      if (ch === '[' || ch === ']') break;
      word += ch;
      j++;
    }
    if (j === i) { throw new Error(`Unexpected character '${c}' at line ${line}`); }
    tokens.push({ type: 'word', value: word, line });
    i = j;
  }

  tokens.push({ type: 'eof', value: '', line });
  // Tokens are annotated here rather than at push sites so every branch
  // (strings, numbers, punctuation) records leading whitespace consistently.
  let prevSpace = false;
  for (const tok of tokens) {
    if (tok.type === 'ws') { prevSpace = true; continue; }
    tok.leadSpace = prevSpace || tok.type === 'nl';
    prevSpace = false;
  }
  return tokens;
}

module.exports = { tokenize, PSThrow };
