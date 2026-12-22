// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/** Strings added to where they are and parts of strings read where they are: each answers as TypeScript does, whoever else holds them. */

interface Box { s: string; n: number }
interface Reader { src: string; at: number }
class Writer {
    out = '';
    depth = 0;
    put(x: string): this { this.out += x; return this; }
    line(x: string): void { this.out += '  '.repeat(this.depth) + x + '\n'; }
    twice(): void { this.out += this.out; }
    lead(): string { this.out = this.out + '<'; return '>'; }
}
let log = '';
let seen = '';

function grown(n: number, by: string): string { let s = ''; for (let i = 0; i < n % 40; i++) s += by + i; return s; }
function tail(s: string): string { s += '!'; return s + s.length; }
function risky(n: number): string { if (n > 2) throw new Error(`no ${n}`); return `<${n}>`; }
function note(s: string): number { log += s; return log.length; }
function drop(r: Reader): number { r.src = r.src.slice(1) + '#'; return r.src.length; }

export function builds(a: string, n: number): string { return grown(Math.abs(n | 0), a) + '|' + grown(200, 'ab').length; }
export function itself(a: string, n: number): string { let s = a; for (let i = 0; i < 6; i++) { s += s; s += s.slice(1, 3); s = s + '-' + s[0] + s.slice(-2) + n; if (s.length > 400) s = s.slice(5, 90); } return s; }
export function snapshots(a: string): string { const xs: string[] = []; let s = a; for (let i = 0; i < 90; i++) { if (i % 7 === 0) xs.push(s); s += i % 3 === 0 ? a : 'z'; } const old = s; s += 'END'; return xs.join('/') + old + s; }
export function handed(a: string, b: string): string { let s = a + b; const t = tail(s); const u = tail(s); s += t; return s + u + tail(a) + a; }
export function fields(a: string, n: number): string { const o: Box = { s: a, n }; const p = o; const was = o.s; for (let i = 0; i < 70; i++) { o.s += i; p.s += a; } const now = p.s; o.s += '.'; o.s += o.s.slice(0, 3); return was + now + p.s; }
export function writer(a: string, b: string): string { const w = new Writer(); w.put(a).put(b).put(w.out); w.depth = 2; w.line(b); w.twice(); w.out += w.lead() + a; const kept = w.out; w.put(kept.slice(0, 2)); return kept + '~' + w.out; }
export function logged(a: string, n: number): string { const k = note(a) + note(`${n}`); if (log.length > 300) { seen = log; log = ''; } const was = log; log += 'x' + a; seen += was.length; return `${k}${was}${log}${seen.slice(-20)}`; }
export function captured(a: string): string { let out = ''; const emit = (x: string): number => { out += x; return x.length + out.length; }; let t = 0; for (let i = 0; i < 9; i++) t += emit(a) + emit(out.length > 200 ? '' : out); return out + t; }
export function caught(a: string, n: number): string { let s = a; for (let i = 0; i < 5; i++) { try { s += risky(i + (n > 0 ? 1 : 0)) + s.length; } catch (e) { s += e instanceof Error ? e.message : '?'; } } return s; }
export function assigned(a: string, b: string): string { let s = a; s += (s = b) + 'k'; let t = a; t = t + (t.length > 2 ? (t = 'q') : t) + t; return s + t; }
export function nothings(xs: string[], n: number): string { let s = 'a'; for (let i = 0; i < 3; i++) { s += xs[i + n]!; s += xs[i]; } let u: string | undefined; if (n > 0) u = xs[0]; let v = `${u}`; v += u; const o: { t?: string } = {}; if (n > 1) o.t = 'T'; return s + v + (o.t ?? '-') + `${o.t}`; }
export function keyed(a: string): string { const m = new Map<string, number>(); let k = a; for (let i = 0; i < 80; i++) { if (i % 9 === 0) m.set(k, i); k += 'k'; } let s = ''; for (const [x, v] of m) s += `${x.length}:${v},`; return s + (m.get(a) ?? 'none'); }
export function prepended(a: string, n: number): string { let s = a; for (let i = 0; i < 30; i++) s = `${i & n}` + s + '.'; return s; }

export function units(s: string, i: number): string { const c = s[i], d = s.charAt(i), e = s.at(i); return `${c}|${d}|${e}|${c === d}|${c === e}|${c === undefined}|${d === ''}|${c === 'a'}|${(c ?? 'x') < 'b'}`; }
export function count(s: string): string { let t = 0, q = 0, up = 0; for (let i = 0; i < s.length; i++) { const c = s[i]!; if (c === ',') t++; else if (c >= '0' && c <= '9') q += c.charCodeAt(0) - 48; else if (c > 'z' || c < ' ') up++; switch (c) { case 'a': t += 10; break; case 'b': case 'q': t += 100; break; } } return `${t} ${q} ${up}`; }
export function upTo(s: string, stop: string): number { let i = 0, c: string | undefined; while ((c = s[i]) !== undefined && c !== stop) i++; const past = s[i]; return past === undefined ? -i : i; }
export function words(s: string, w: string): string { let out = '', from = 0, same = 0; for (let i = 0; i <= s.length; i++) { if (i === s.length || s[i] === ' ' || s[i] === ',') { const x = s.slice(from, i); if (x === w) same++; if (x.length > 1 && x[0] === x[x.length - 1]) out += x + ';'; if (x.startsWith('a') || x.endsWith('1') || x.includes('$')) out += `<${x}${x.length}${x.indexOf('1')}>`; if (x < w) out += '<'; from = i + 1; } } return out + same; }
export function outlives(s: string, b: string): string { let t = s + 'q'; const c = t[0]!, w = t.slice(0, 4); t += b; const eq = c === t[0]; t = b; const x = c === t[0] || w === t; t = 'zzzzzzzzzz'; return `${eq}${x}${w}${c}${w === s}`; }
export function moved(s: string, n: number): string { const r: Reader = { src: s, at: 0 }; const a = r.src.slice(0, 2), c = r.src[0]; let t = drop(r); const b = r.src.slice(1, 3); if (b === a) t += 100; r.src = 'gone' + n; if (b === 'on' || c === 'g') t += 1000; return `${t}${a === s}`; }
export function parsed(s: string): string { const r: Reader = { src: s, at: 0 }; let sum = 0, bad = ''; const next = (): number => { while (r.at < r.src.length && r.src[r.at] === ' ') r.at++; let v = 0, any = false; for (; r.at < r.src.length; r.at++) { const d = r.src.charCodeAt(r.at) - 48; if (d < 0 || d > 9) break; v = v * 10 + d; any = true; } if (!any) { bad += r.src[r.at] ?? 'end'; r.at++; } return v; }; for (let k = 0; k < 8; k++) sum += next(); return `${sum}${bad}`; }
export function carried(xs: string[]): number { let j = 0, t = 0; for (let k = 0; k < xs.length; k++) { const line = xs[k]!; const at = line.charCodeAt(j); t += at !== at ? 1000 : at; const u = line[j]; t += u === undefined ? 7 : u === 'a' ? 1 : 2; while (j < line.length && line[j] !== 'c') { t += line.charCodeAt(j); j++; } } return t; }
export function thrown(xs: string[], i: number): string { try { return `${xs[i]!.length}${xs[i]![0]!.length}`; } catch (e) { return e instanceof TypeError ? 'type' : 'other'; } }
export function odd(s: string, x: number): string { const a = s.charAt(x), b = s.slice(x), c = s.substring(x, 2), d = s.slice(-x, x + 2); return `${a}${a === ''}${b === s}${b === ''}${c === d}${s.charCodeAt(x)}${s.slice(1).slice(x, 3).charAt(1)}${`${x}`.length}${`${x}` === s}${s.indexOf(`${x}`)}${s.lastIndexOf(s.slice(1, 2))}${s.startsWith(s.slice(0, 2))}${s.endsWith(s.charAt(s.length - 1))}`; }
export function told(x: number, y: number): string { return `${x},${y * 0.1}` + String(x / 3) + (x * 1e21) + `${-y}${1 / x}${x % 1}` + String.fromCharCode(x, y) + String.fromCharCode(0xd800 + (x & 255)) + `${x > y}`; }
export function chosen(s: string, i: number, b: boolean): string { const c = b ? s[i] : s.slice(1); const d = b ? 'lit' : s[i]!; let e = s.slice(0, 1); if (b) e = 'a'; else if (i > 1) e = s.slice(2); return `${c}${c === d}${e === 'a'}${e}${[e, d].length}${[e, d].join('')}`; }
export function deepAdds(a: string, n: number): string { const go = (k: number, s: string): string => (k <= 0 ? s : go(k - 1, s + k) + a.length); return go(Math.min(12, Math.abs(n | 0)), a); }

/** A parameter given another value: the caller's own is still the caller's. */
function shorter(xs: number[]): number { if (xs.length > 1) xs = xs.slice(1); xs.push(4); return xs.length + (xs[0] ?? 0); }
function other(b: Box, s: string): Box { if (b.n > 1) b = { s: s + b.s, n: 0 }; b.n += 1; return b; }
function renamed(names: string[], s: string): string { names = [s, ...names]; s = names[1] ?? s; names.push('z'); return names.join('') + s; }
export function reassigned(a: string, n: number): string { const xs = [n, 2, 3], b: Box = { s: a, n }, names = [a, 'b']; const t = shorter(xs) + shorter(xs); const c = other(b, a), d = other(b, 'k'); return `${t}${xs.length}${c.s}${c.n}${d.s}${b.n}${c === b}${renamed(names, a + '1')}${names.length}${a}`; }
