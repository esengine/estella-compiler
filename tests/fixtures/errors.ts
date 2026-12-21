// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/** throw, try, catch, finally, and jumps by name: every exported function compiles, and answers as TypeScript does. */

function half(n: number): number { if (n < 0) throw new RangeError(`negative: ${n | 0}`); if (n > 100) throw 'too big'; if (n === 7) throw 7; return n / 2; }
export function plain(n: number): number { return half(n) + 1; }
export function caught(n: number): string { try { return `ok ${half(n)}`; } catch (e) { if (e instanceof Error) return `${e.name}|${e.message}`; return typeof e === 'string' ? `s:${e}` : `n:${String(e)}`; } }
export function said(n: number): string { try { half(n); return 'none'; } catch (e) { return `${e}`; } }
export function which(n: number): string { try { if (n > 5) throw new TypeError('t'); if (n > 0) throw new Error('e'); half(n); } catch (e) { return `${e instanceof TypeError}${e instanceof RangeError}${e instanceof Error}`; } return 'end'; }
export function again(n: number): number { try { return half(n); } catch (e) { if (e === 7) return -7; throw e; } }
export function fault(xs: { x: number }[], i: number): string { try { return `${xs[i]!.x}`; } catch (e) { return (e as Error).name; } }
export function written(n: number): number { let s = 1; let t = 0; try { s = 2; t = half(n); s = 3; } catch { t = s * 10; } return s * 100 + t; }
export function loops(n: number): string { let out = ''; for (let i = -2; i < 4; i++) { try { if (i === 2) continue; if (i === 3 && n > 0) break; out += half(i * n); } catch (e) { out += e instanceof Error ? 'E' : 'O'; if (n > 50) break; } out += ','; } return out; }
export function last(n: number): string { let log = ''; const run = (): number => { try { log += 'a'; return half(n); } catch { log += 'c'; return -1; } finally { log += 'f'; } }; return `${run()}${log}`; }
export function lastThrows(n: number): string { let log = ''; const run = (): number => { try { return half(n); } finally { log += 'f'; } }; try { return `${run()}${log}`; } catch (e) { return `${log}!${String(e)}`; } }
export function overrides(n: number): number { try { return half(n); } finally { if (n > 100) return -100; } }
export function nestedLast(n: number): string { let log = ''; for (let i = 0; i < 3; i++) { try { try { if (i === n) continue; if (i > n) break; log += i; } finally { log += 'x'; } } finally { log += 'y'; } log += '.'; } return log; }
export function order(n: number): string { const log: string[] = []; const f = (): string => { try { try { log.push('1'); if (n > 0) throw new Error('in'); } finally { log.push('2'); } return 'done'; } catch (e) { log.push('3'); return (e as Error).message; } finally { log.push('4'); } }; return f() + log.join(''); }
export function deep(n: number): string { const go = (k: number): number => { if (k === 0) { if (n > 0) throw new Error('bottom'); return 1; } const held = [k, k]; return go(k - 1) + held.length; }; try { return `${go(5)}`; } catch (e) { return e instanceof Error ? e.message : ''; } }
export function made(n: number): string { const e = new Error('kept'); e.name = 'Custom'; const same = e; if (n > 1) same.message += '!'; return `${e}|${new Error()}|${e instanceof TypeError}`; }
export function custom(n: number): number { const e = new Error(`code ${n | 0}`); e.name = 'Coded'; if (n > 0) throw e; return 1; }
function fail(why: string): never { throw new Error(why); }
export function never(n: number): number { if (n > 0) return n; if (n === 0) fail('zero'); return fail('less'); }
export function outer(n: number): string { let out = ''; outer: for (let i = 0; i < 4; i++) { for (let j = 0; j < 4; j++) { if (j === n) continue outer; if (i * j === 6) break outer; out += i * j; } out += '|'; } return out; }
export function named(n: number): number { let s = 0; find: { if (n > 2) break find; s = 1; for (;;) { s++; if (s > 5) break find; } } return s; }
export function switched(n: number): string { let out = ''; for (let i = 0; i < 5; i++) { switch (i) { case 1: if (n > 0) continue; break; case 3: if (n > 5) break; out += 't'; continue; default: out += i; } out += ';'; } return out; }
export function rethrown(n: number): string { try { try { half(n); return 'no'; } catch (e) { throw new Error(`wrapped ${e instanceof Error ? e.message : String(e)}`); } } catch (e) { return e instanceof Error ? e.message : '?'; } }
let depth = 0;
export function balanced(n: number): number { depth++; try { return half(n) + depth; } finally { depth--; } }
export function strings(s: string): string { let text = s + '?'; try { text += s; if (text.length > 6) throw new Error(text); text = 'short'; } catch (e) { text = `${(e as Error).message}${text.length}`; } finally { text += '.'; } return text; }
export function parsed(xs: number[]): number { let bad = 0, sum = 0; for (const x of xs) { try { sum += half(Math.floor(x)); } catch { bad++; } } return bad * 1000 + (sum === sum ? 1 : 0); }
/** Out of a loop run on whole numbers: by a name, and by a throw to a handler that reads what the loop wrote. */
export function leavesFast(n: number, p: number): number { let v = p; let s = 0; out: for (let i = 0; i < 40; i++) { for (let j = 0; j < 9; j++) { v = v * 2 + j - n; s = s + v; if (v > 5000 || v < -5000) break out; } } return v * 3 + s; }
export function throwsFast(n: number, p: number): number { let v = p; let s = 0; try { for (let i = 0; i < 60; i++) { v = v * 2 + i - n; s = s + v; if (v > 5000 || v < -5000) throw i; } } catch (e) { return v * 3 + s + (e as number); } finally { s = s + 1; } return v + s; }
export function mixedAdd(w: string[], a: Float64Array, i: number): string { return w[2]! + 'x' + a[(i | 0) % 9]; }
