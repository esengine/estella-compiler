// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/** Objects no one else holds kept as their fields, and ones read without a count: each answers as TypeScript does. */

interface Vec { x: number; y: number }
interface Body { pos: Vec; vel: Vec; name: string; live: boolean; mate: Body | null }
interface Link { v: number; next: Link | null }
const bodies: Body[] = [];

function add(a: Vec, b: Vec): Vec { return { x: a.x + b.x, y: a.y + b.y }; }
function scale(a: Vec, k: number): Vec { return { x: a.x * k, y: a.y * k }; }
function swapped(a: Vec): Vec { return { x: a.y, y: a.x }; }
function dot(a: Vec, b: Vec): number { return a.x * b.x + a.y * b.y; }
function clampLen(a: Vec, most: number): Vec { const d = dot(a, a); if (d <= most) return a; if (d > 1e6) return { x: most, y: -most }; const k = most / d; return scale(a, k); }
function farther(a: Vec, b: Vec): Vec { return dot(a, a) >= dot(b, b) ? a : b; }
function lengthOr(a: Vec | null, none: number): number { return a === null ? none : a.x + a.y; }
function made(name: string, x: number): Body { return { pos: { x, y: 1 }, vel: { x: 0, y: 0 }, name, live: true, mate: null }; }
function nudge(b: Body, by: Vec): void { b.pos = add(b.pos, by); b.vel.x += by.y; }
function sum(l: Link | null): number { let t = 0; for (let p = l; p; p = p.next) t = t * 3 + p.v; return t; }

export function moves(x: number, y: number, n: number): string { let p: Vec = { x, y }, v: Vec = { x: 1, y: -2 }, t = 0; for (let i = 0; i < Math.min(n, 9); i++) { p = add(p, scale(v, 0.5)); v = swapped(v); if (dot(p, v) > 3) v = scale(v, -1); p = { x: p.y, y: p.x }; t += p.x; } return `${p.x},${p.y},${v.x},${t}`; }
export function branches(x: number, y: number, m: number): string { const a: Vec = { x, y }; const b = clampLen(a, m), c = clampLen(scale(a, 2), m); return `${b === a}${b.x}${c.x}${c.y}${lengthOr(x > 1 ? c : null, 7)}${lengthOr(null, m)}`; }
export function sharedName(x: number, y: number): string { const a: Vec = { x, y }, b = a; b.x += 1; const c = farther(a, { x: y, y: x }); c.y = 9; const d = { x: 1, y: 2 }; d.x = d.y + d.x; d.y = d.x; return `${a.x},${a.y},${b === a},${c === a},${d.x}${d.y}`; }
export function kept(x: number, y: number): number { const out: Vec[] = []; let p: Vec = { x, y }; for (let i = 0; i < 5; i++) { p = add(p, { x: i, y: 1 }); if (i % 2 === 0) out.push(p); p = scale(p, 2); } p.x = 100; let t = 0; for (const q of out) t += q.x * 3 + q.y; return t + p.x; }
export function nested(x: number, name: string): string { const b = made(name, x), c = made('c', 2); nudge(b, { x: 1, y: 2 }); nudge(c, b.pos); const at = b.pos; nudge(b, at); b.mate = c; c.live = b.pos === at; return `${b.name}${b.pos.x}${b.vel.x}${at.x}${c.pos.x}${b.mate.live}${b.mate.mate === null}`; }
export function chain(x: number, n: number): number { let head: Link | null = null; for (let i = 0; i < Math.min(n, 12); i++) head = { v: i + x, next: head }; const second = head ? head.next : null; let t = sum(head); if (head && second) { head.next = second.next; t += sum(head) - sum(second); } head = null; return t + sum(second) + sum(head); }
export function cut(x: number, n: number): string { let p: Link | null = { v: x, next: { v: 2, next: { v: 3, next: null } } }; let s = ''; while (p) { const q: Link | null = p.next; p.next = null; s += p.v; if (n > 2 && q) q.v += p.v; p = q; } return s; }
export function closest(x: number, n: number): string { const us: Body[] = []; for (let i = 0; i < Math.min(Math.abs(n | 0), 7); i++) us.push(made(`u${i}`, (i * 7 + (x | 0)) % 5)); let s = ''; for (const u of us) { let best: Body | null = null, d = Infinity; for (const v of us) { if (v === u) continue; const q = Math.abs(v.pos.x - u.pos.x); if (q < d) { d = q; best = v; } } u.mate = best; s += best ? best.name : '-'; } for (const u of us) u.mate = null; return s; }
export function removed(x: number, n: number): string { const us = [made('a', x), made('b', 2), made('c', 3)]; const last = us[us.length - 1]!; us[0] = last; const gone = us.pop()!; const first = us[0]!; us.length = 0; us.push(made('d', n)); return `${last.name}${gone === last}${first.name}${us[0]!.name}${last.pos.x}`; }
export function held(name: string, x: number): string { const b = made(name, x); bodies.push(b); if (bodies.length > 6) bodies.shift(); const f = bodies[0]!; const was = f.name; if (x > 2) bodies[0] = made('new', 1); f.name += '!'; let t = 0; for (const c of bodies) t += c.name.length; return `${was}${f.name}${t}`; }
export function tried(x: number, n: number): string { let p: Vec = { x, y: 1 }; const pick = (k: number): Vec => { if (k > 2) throw new Error('far'); return { x: k, y: k }; }; try { for (let i = 0; i < 5; i++) p = { x: p.y + 1, y: pick(i + (n > 0 ? 1 : 0)).x }; } catch (e) { return `${p.x},${p.y},${(e as Error).message}`; } return `${p.x}`; }
export function missing(us: Vec[], i: number): string { try { const p = add(us[i]!, { x: 1, y: 1 }); return `${p.x}${dot(p, us[0]!)}`; } catch (e) { return e instanceof TypeError ? 'type' : 'other'; } }
export function inOut(us: Vec[], k: number): number { let t = 0; for (let i = 0; i < us.length; i++) for (let j = 0; j < us.length; j++) { const a = us[i], b = us[j]; if (a && b && a !== b && a.x > b.x) { t++; a.x -= k; } } return t; }
