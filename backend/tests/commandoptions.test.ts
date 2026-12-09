import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

/**
 * Every option a screen passes to `command()` is one `command()` reads.
 *
 * It takes a plain object and ignores what it does not know, so a misnamed
 * option fails silently: an `onDone` that never runs (a device secret never
 * shown, a screen never refreshed) or a `body` never sent (a consent posted
 * empty). Both happened. The options are read from the function's own
 * signature, so a new one needs no edit here.
 */

const FRONTEND = new URL('../../frontend/', import.meta.url);

function optionsOfCommand(): Set<string> {
  const source = readFileSync(new URL('lib/command.js', FRONTEND), 'utf8');
  const start = source.indexOf('export function command({');
  const end = source.indexOf('}) {', start);
  const signature = source.slice(start, end);
  return new Set([...signature.matchAll(/^ {2}([A-Za-z]+)(?: =|,)/gm)].map((match) => match[1]!));
}

/** The top-level property keys of each object literal passed straight to command(...). */
function keysPassed(source: string): Array<{ key: string; at: number }> {
  const found: Array<{ key: string; at: number }> = [];
  for (const match of source.matchAll(/(?<!function )\bcommand\(\{/g)) {
    let depth = 0;
    let expectKey = false;
    let token = '';
    const stack: string[] = [];
    for (let index = match.index! + 'command('.length; index < source.length; index++) {
      const char = source[index]!;
      const mode = stack.at(-1);
      if (mode === "'" || mode === '"') {
        if (char === '\\') index++;
        else if (char === mode) stack.pop();
        continue;
      }
      if (mode === '`') {
        if (char === '\\') index++;
        else if (char === '`') stack.pop();
        else if (char === '$' && source[index + 1] === '{') { stack.push('${'); index++; depth++; }
        continue;
      }
      if (char === '/' && source[index + 1] === '/') { index = source.indexOf('\n', index); continue; }
      if (char === '/' && source[index + 1] === '*') { index = source.indexOf('*/', index) + 1; continue; }
      if (char === "'" || char === '"' || char === '`') { stack.push(char); expectKey = false; continue; }
      if (char === '{' || char === '[' || char === '(') {
        depth++;
        if (char === '{') stack.push('{');
        if (depth === 1) expectKey = true;
        token = '';
        continue;
      }
      if (char === '}' || char === ']' || char === ')') {
        if (depth === 1 && expectKey && token) found.push({ key: token, at: index });
        depth--;
        if (char === '}') stack.pop();
        if (depth === 0) break;
        token = '';
        continue;
      }
      if (depth !== 1) continue;
      if (char === ',') {
        if (expectKey && token) found.push({ key: token, at: index });
        expectKey = true;
        token = '';
      } else if (expectKey) {
        if (/[A-Za-z0-9_$]/.test(char)) token += char;
        else if (char === ':' && token) { found.push({ key: token, at: index }); expectKey = false; token = ''; }
        else if (char === '.') { expectKey = false; token = ''; }
        else if (!/\s/.test(char)) { expectKey = false; token = ''; }
        else if (token && !/^\s*[:,}]/.test(source.slice(index))) { expectKey = false; token = ''; }
      }
    }
  }
  return found;
}

describe('command() options', () => {
  it('passes nothing command() would silently ignore', () => {
    const known = optionsOfCommand();
    assert.ok(known.has('transform') && known.has('report'), 'the signature is read');
    // The reader itself finds what it is for, past strings, comments, spreads and nested objects.
    const control = "command({ title: `a ${b ? 'c' : 'd'}`, ...rest, /* x: 1 */ fields: [{ name: 'n', onDone: 1 }], method, onDone: () => go(), body: { granted: true } })";
    assert.deepEqual(keysPassed(control).map((entry) => entry.key), ['title', 'fields', 'method', 'onDone', 'body']);
    const files = ['app.js', ...readdirSync(new URL('pages/', FRONTEND)).map((name) => `pages/${name}`), ...readdirSync(new URL('lib/', FRONTEND)).map((name) => `lib/${name}`)].filter((name) => name.endsWith('.js') && name !== 'lib/command.js');
    const unknown: string[] = [];
    for (const file of files) {
      const source = readFileSync(new URL(file, FRONTEND), 'utf8');
      for (const { key, at } of keysPassed(source)) {
        if (!known.has(key)) unknown.push(`${file}:${source.slice(0, at).split('\n').length} ${key}`);
      }
    }
    assert.deepEqual(unknown, []);
  });
});
