// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    frontend.ts
 * @brief   TypeScript AST -> EIR-high.
 *
 * @details Uses the real `typescript` program and checker. Re-implementing TS
 *          inference is the one decision that would sink this project.
 *
 *          The SDK entry points are INTRINSICS, not calls: `defineSystem`,
 *          `Query`, `Mut`, `Res`, `defineComponent`. `defineComponent('Mover',
 *          {...})` is runtime reflection, and AOT needs it to be a compile-time
 *          declaration — so both arguments must be literals or the file falls
 *          back to the interpreter.
 *
 *          NOTHING in this file may call `getText()`, `getSourceFile()` or read
 *          `.parent`. Those need the program to have BOUND, which only happens
 *          as a side effect of getTypeChecker(); they have already broken line
 *          numbers, binding resolution, operator text and parameter names here.
 *          Use `.text` on an identifier and `ts.tokenToString(kind)` on a token.
 *
 *          Nothing here throws on code it cannot handle. Anything outside the
 *          subset produces a Diagnostic naming the line and the reason, and its
 *          system is simply not compiled. Falling back rather than failing is
 *          what lets this ship before it is finished.
 */
import { dirname, sep } from 'node:path';
import ts from 'typescript';
import { engine, withAnyEngine } from './engine';
import { moduleStateOf, type ModuleState } from './moduleState';

/**
 * A program's module state, as a name in a system or helper names it: the
 * binding it is declared as, wherever it was imported from. Null for any other
 * name, a local that shadows one included.
 */
export type SharedResolver = (id: ts.Identifier) => SharedBinding | null;

/**
 * A module constant table, as a name names it: `const COLORS = [...]` at the top of a file, every element a literal
 * the compiler folds, and no file writing it or handing it on. Its array literal, which a body makes once per call.
 */
export type TableResolver = (id: ts.Identifier) => { readonly name: string; readonly init: ts.ArrayLiteralExpression } | null;
export interface SharedBinding {
    readonly state: ModuleState;
    /** The name it was DECLARED under, which the field is named for. */
    readonly name: string;
    /** A `const` object, whose number and boolean members are the fields. */
    readonly object: boolean;
}
import { analyzeModule, mistakenPlain, undefinedComparison, undefinedList, undefinedPlus, undefinedText } from './ranges';
import { buildSsa, type SsaFn } from './ssa';
import { hoistViews } from './hoist';
import { libFns } from './lib';
import { listFn, listOfLength, reversedFn, splicedFn, type Called, type ListMethod } from './listFns';
import { pourFn, type Taken, type Walked } from './pourFns';
import { BoundChecker, type Binding } from './bound';
import { Uses } from './uses';
import { crossesToHost, HOST, HOST_ERROR, HOST_SHAPE, hostFn, isHostType, type HostCall } from './host';
import { ERROR_CLASSES, extendsOf, LOADING, memberText, ModuleNames, type Entry, type Load, type ModuleVar, type Tree } from './moduleNames';
import {
    BOOL, ENTITY, F64, HOST_ENC, NUMBERS, STR, STRING, VOID, type ListOp, type StrOp,
    type CompShape, type EirModule, type EirSystem, type EirType,
    EXACT_FNS, JS_MATH, MATH_CONSTS, MATH_FNS,
    type FieldSpec, type LeafEnc, type EirFn, type Expr, type Local, type Place, type QueryArg, type Stmt, type BinOp, type LogicOp,
    type CallArg, type CallSite, CALL_CHANNEL_PREFIX,
    type MathFn, type ArrayElem, typeName, mayHold, heldElem, bodiesOf, ERROR_CLASS, thrownType, KIND, mixKind, mixOf, OPEN, holds, type FamilyMember, slotOf, keptIn, type MixKind, CALL, START, STATE, usesState, ARRAY_CTORS, type FnEnv, type StructDef, isRef, heldBy, sameType, withNil, type Nil,
} from './eir';

/** How a module function's types are read: through the checker, objects included. */
export interface ModuleTypes {
    readonly checker: ts.TypeChecker;
    /** Which of undefined (1) and null (2) a type's values may be. */
    nilOf(t: ts.Type): number;
    /** The structure of a type, the same for any two held alike, or null for one this layer does not hold. */
    keyOf(t: ts.Type): string | null;
    /** The EIR type of a TS type, registering an object shape the first time; null when there is none. */
    of(t: ts.Type): EirType | null;
    readonly structs: ReadonlyMap<string, StructDef>;
    /**
     * Note the shapes `node` keeps in arrays, before anything is lowered: each
     * is an `obj`, held by reference, wherever it appears.
     */
    scan(node: ts.Node): void;
    /** Note that something holds a value of `t` from one call to the next: a shape is then held by reference. */
    hold(t: ts.Type): void;
    /** The type of a function taking `params` and answering `ret`, held as a value. */
    fnType(params: readonly EirType[], ret: EirType): EirType & { k: 'obj' };
    /** An object holding one `t`: a local a function and one inside it both write. */
    cellType(t: EirType): EirType & { k: 'obj' };
    /** A new environment for a function value of type `of` that runs `runs`: fields may be added until it is made. */
    env(of: string, runs: string, direct: boolean): { readonly type: EirType & { k: 'obj' }; readonly id: number; readonly fields: [string, EirType][] };
    /** The shape of the library's Error, and of what is thrown and caught. */
    errorType(): EirType & { k: 'obj' };
    /** The same, or null where nothing yet has asked for one. */
    errorMade(): (EirType & { k: 'obj' }) | null;
    thrown(): EirType;
    /** What `t` is held as, or null where only JS can hold it: what a place asks for, where something is made for it. */
    held(t: ts.Type): EirType | null;
    /** Whether a `t` is an object this layer cannot hold, which JS does (host.ts). */
    inHost(t: ts.Type): boolean;
    /** Which of the types of family `name` an object literal of type `t` makes. */
    memberOf(name: string, t: ts.Type): number;
    /** Whether JS would read a `from` as the `to` a program says it is, though each is held as something else. */
    mayRead(from: EirType, to: EirType): boolean;
    /** What in a type that has no EIR type is not compiled, as a refusal says it: `Hit.owner is a function`. */
    blame(t: ts.Type): string;
}

export interface Diagnostic {
    readonly file: string;
    readonly line: number;
    readonly message: string;
    readonly kind: RefusalKind;
    /**
     * Whether the author PROMISED this would compile. `@compiled` on a system
     * makes its refusal an error: without the marker a system that quietly stops
     * compiling just gets slower, and nothing anywhere goes red.
     */
    readonly severity: 'error' | 'note';
    /** The system this killed, when the failure happened inside one. */
    readonly system?: string;
}

export interface LowerResult {
    readonly module: EirModule;
    readonly diagnostics: readonly Diagnostic[];
    /** Systems seen, whether or not they compiled — the coverage gate's denominator. */
    readonly seen: readonly string[];
    /**
     * The `const` each system is bound to -> its declared name. Registration in
     * main.ts names the BINDING, so this is what lets a caller ask whether a
     * system runs per frame or once at startup.
     */
    readonly systemBindings: ReadonlyMap<string, string>;
    /**
     * Systems the author marked `@compiled`. Compiling these is a PROMISE, and
     * `brokenPromises` is what a build asks whether it was kept.
     */
    readonly required: readonly string[];
    /**
     * Each file's top-level `let`s that compiled code may share, as the resource
     * it reads them through. A build appends accessors for exactly these.
     */
    readonly moduleStates: readonly ModuleState[];
    /**
     * With `collect`: every refusal of every refused system, not just the first.
     * A dropped statement hides what is inside it, so this is still a lower
     * bound on what a system needs — but a far closer one.
     */
    readonly refusals?: readonly Diagnostic[];
}

/**
 * A `@compiled` tag, read straight off the parse tree. `ts.getJSDocTags` walks
 * parent pointers, which this file may not touch (see the header); `node.jsDoc`
 * is what the parser attached and needs nothing bound.
 */
interface WithJsDoc {
    readonly jsDoc?: readonly ts.JSDoc[];
}

function marksCompiled(node: ts.Node): boolean {
    const doc = (node as WithJsDoc).jsDoc;
    if (!doc) return false;
    return doc.some((d) => d.tags?.some((t) => t.tagName.text === 'compiled') ?? false);
}

/**
 * The promises this program did not keep: every marked system that refused, plus
 * any that vanished without a diagnostic. A build fails on this list; an unmarked
 * refusal stays a note, because falling back to the interpreter is a design
 * and not a defect.
 */
export function brokenPromises(result: LowerResult): readonly Diagnostic[] {
    const compiled = new Set(result.module.systems.map((s) => s.name));
    const spoken = new Set<string>();
    const out = result.diagnostics.filter((d) => {
        if (d.severity !== 'error') return false;
        if (d.system) spoken.add(d.system);
        return true;
    });
    for (const name of result.required) {
        if (compiled.has(name) || spoken.has(name)) continue;
        out.push({
            file: '', line: 0, kind: 'pending', severity: 'error', system: name,
            message: `'${name}' is marked @compiled but the compiler never produced it`,
        });
    }
    return out;
}

const BIN_OPS: ReadonlyMap<ts.SyntaxKind, BinOp> = new Map([
    [ts.SyntaxKind.PlusToken, '+'], [ts.SyntaxKind.MinusToken, '-'],
    [ts.SyntaxKind.AsteriskToken, '*'], [ts.SyntaxKind.SlashToken, '/'],
    [ts.SyntaxKind.PercentToken, '%'],
    [ts.SyntaxKind.LessThanToken, '<'], [ts.SyntaxKind.LessThanEqualsToken, '<='],
    [ts.SyntaxKind.GreaterThanToken, '>'], [ts.SyntaxKind.GreaterThanEqualsToken, '>='],
    [ts.SyntaxKind.EqualsEqualsEqualsToken, '=='], [ts.SyntaxKind.ExclamationEqualsEqualsToken, '!='],
    [ts.SyntaxKind.BarToken, '|'], [ts.SyntaxKind.AmpersandToken, '&'], [ts.SyntaxKind.CaretToken, '^'],
    [ts.SyntaxKind.LessThanLessThanToken, '<<'], [ts.SyntaxKind.GreaterThanGreaterThanToken, '>>'],
    [ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken, '>>>'],
] as const);

const COMPOUND: ReadonlyMap<ts.SyntaxKind, BinOp> = new Map([
    [ts.SyntaxKind.PlusEqualsToken, '+'], [ts.SyntaxKind.MinusEqualsToken, '-'],
    [ts.SyntaxKind.AsteriskEqualsToken, '*'], [ts.SyntaxKind.SlashEqualsToken, '/'],
    [ts.SyntaxKind.PercentEqualsToken, '%'],
    [ts.SyntaxKind.BarEqualsToken, '|'], [ts.SyntaxKind.AmpersandEqualsToken, '&'], [ts.SyntaxKind.CaretEqualsToken, '^'],
    [ts.SyntaxKind.LessThanLessThanEqualsToken, '<<'], [ts.SyntaxKind.GreaterThanGreaterThanEqualsToken, '>>'],
    [ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken, '>>>'],
] as const);

const LOGIC_OPS: ReadonlyMap<ts.SyntaxKind, LogicOp> = new Map([
    [ts.SyntaxKind.AmpersandAmpersandToken, '&&'],
    [ts.SyntaxKind.BarBarToken, '||'],
] as const);

/**
 * A token's source text WITHOUT touching the node. `getText()` walks parent
 * pointers, which exist only after the program has bound — the same trap that
 * has now caught line numbers, binding resolution and this.
 */
function tokenText(kind: ts.SyntaxKind): string {
    return ts.tokenToString(kind) ?? ts.SyntaxKind[kind];
}

/**
 * Command records this subset emits, and how many arguments each carries.
 * `spawn` is absent on purpose: it returns a builder that the corpus chains
 * `.insert(Component, {…})` onto, which needs component literals as values.
 */
const COMMAND_RECORDS: Record<string, number | undefined> = { despawn: 1 };

/**
 * A module-level `const` the compiler can read at compile time: a literal, or a
 * record of them. `WORLD_HALF_W` and `FOLLOW.damping` are values, not storage,
 * so a system reading one gets a constant rather than a load.
 */
export type ConstValue = number | boolean | string | { readonly [k: string]: ConstValue };

/** Arithmetic a constant initializer may use: JS's own double operations, so folding them here is exact. */
const CONST_ARITH: ReadonlyMap<ts.SyntaxKind, (a: number, b: number) => number> = new Map([
    [ts.SyntaxKind.PlusToken, (a, b) => a + b],
    [ts.SyntaxKind.MinusToken, (a, b) => a - b],
    [ts.SyntaxKind.AsteriskToken, (a, b) => a * b],
    [ts.SyntaxKind.SlashToken, (a, b) => a / b],
    [ts.SyntaxKind.PercentToken, (a, b) => a % b],
    // The bitwise ones, which JS defines exactly on the int32 or uint32 of each side: `RED | GROUND`.
    [ts.SyntaxKind.BarToken, (a, b) => a | b],
    [ts.SyntaxKind.AmpersandToken, (a, b) => a & b],
    [ts.SyntaxKind.CaretToken, (a, b) => a ^ b],
    [ts.SyntaxKind.LessThanLessThanToken, (a, b) => a << b],
    [ts.SyntaxKind.GreaterThanGreaterThanToken, (a, b) => a >> b],
    [ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken, (a, b) => a >>> b],
]);

/**
 * `const X = 800`, `const F = { damping: 5 }`, `const Y = HALF + 60` -> a value, or null if it is not one.
 * `named` resolves another module constant by name (null when there is none, or it is not a value).
 */
function constValue(node: ts.Expression, named: (name: string) => ConstValue | null = () => null): ConstValue | null {
    const value = (n: ts.Expression): ConstValue | null => constValue(n, named);
    if (ts.isParenthesizedExpression(node)) return value(node.expression);
    if (ts.isNumericLiteral(node)) return Number(node.text);
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
    if (ts.isIdentifier(node)) return named(node.text);
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Math'
        && MATH_CONSTS.includes(node.name.text)) {
        return (Math as unknown as Record<string, number>)[node.name.text]!;
    }
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) {
        const inner = value(node.operand);
        return typeof inner === 'number' ? -inner : null;
    }
    if (ts.isBinaryExpression(node)) {
        const op = CONST_ARITH.get(node.operatorToken.kind);
        const l = op ? value(node.left) : null;
        const r = op ? value(node.right) : null;
        return op && typeof l === 'number' && typeof r === 'number' ? op(l, r) : null;
    }
    if (ts.isObjectLiteralExpression(node)) {
        const out: Record<string, ConstValue> = {};
        for (const prop of node.properties) {
            if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) return null;
            const v = value(prop.initializer);
            if (v === null) return null;
            out[prop.name.text] = v;
        }
        return out;
    }
    return null;
}

/** `number` / `boolean` written as an annotation; nothing else is a subset type. */
function annotatedType(node: ts.TypeNode): EirType | null {
    if (node.kind === ts.SyntaxKind.NumberKeyword) return F64;
    if (node.kind === ts.SyntaxKind.BooleanKeyword) return BOOL;
    // `Float64Array`, and `Float64Array<ArrayBuffer>` as newer lib files spell it.
    if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
        const elem = ARRAY_CTORS[node.typeName.text];
        if (elem) return { k: 'array', elem };
    }
    return null;
}

/** A string or integer literal argument, or null when it is neither. */
function literalKey(node: ts.Expression | undefined): string | number | null {
    if (!node) return null;
    if (ts.isStringLiteral(node)) return node.text;
    if (ts.isNumericLiteral(node)) return Number(node.text);
    return null;
}

/** Whether any place in `tree` is rooted in local `id`. */
const TRUE: Expr = { e: 'const', value: true, type: BOOL };

/** `a + b` of two strings, one already joined to nothing skipped (as String(b): undefined made "undefined"). */
function concat(a: Expr, b: Expr): Expr {
    if (a.e === 'text' && a.value === '') return shown(b);
    if (b.e === 'text' && b.value === '') return shown(a);
    return { e: 'strop', op: 'concat', args: [a, b], type: STRING };
}

/** An object shape or an array of numbers: what a parameter's checker type may lower to beyond the annotations. */
/** JS's `a + b` where a side is a string: joined as concat, but checked by the range analysis (see StrOp 'plus'). */
function plus(a: Expr, b: Expr, types: readonly [EirType, EirType]): Expr {
    const joined = concat(a, b);
    const made = types[0].k !== 'string' ? 0 : types[1].k !== 'string' ? 1 : undefined;
    return joined.e === 'strop' && joined.op === 'concat' ? { ...joined, op: 'plus', ...(made !== undefined ? { made } : {}) } : joined;
}

/** String(e) of a string: itself, but where it may be undefined (an array's element), the string "undefined". */
function shown(e: Expr): Expr {
    return e.e === 'text' || e.e === 'strop' ? e : { e: 'strop', op: 'show', args: [e], type: STRING };
}

function structOrList(t: EirType | null): EirType | null {
    return t && (t.k === 'struct' || isRef(t) || t.k === 'f64' || t.k === 'bool') ? t : null;
}

/**
 * Whether every path through `stmts` ends at a `return`. A loop whose test is
 * `true` and that nothing breaks out of ends only by returning, or never.
 */
function alwaysReturns(stmts: readonly Stmt[]): boolean {
    return stmts.some((st) => st.s === 'return' || st.s === 'throw'
        || (st.s === 'try' && alwaysReturns(st.body) && alwaysReturns(st.handler))
        || (st.s === 'block' && alwaysReturns(st.body) && !leavesBlock(st.body, st.id))
        || (st.s === 'if' && alwaysReturns(st.then) && alwaysReturns(st.otherwise))
        || (st.s === 'while' && st.cond.e === 'const' && st.cond.value === true && !breaks(st.body)));
}

/** Whether anything in `stmts` leaves block `id`. */
function leavesBlock(stmts: readonly Stmt[], id: number): boolean {
    return stmts.some((st) => (st.s === 'leave' && st.block === id) || bodiesOf(st).some((b) => leavesBlock(b, id)));
}

/** Whether a `break` in `stmts` leaves the loop they are the body of. */
function breaks(stmts: readonly Stmt[]): boolean {
    return stmts.some((st) => st.s === 'break' || ((st.s === 'if' || st.s === 'try' || st.s === 'block') && bodiesOf(st).some(breaks)));
}

function mentions(tree: unknown, id: number): boolean {
    if (Array.isArray(tree)) return tree.some((t) => mentions(t, id));
    if (tree === null || typeof tree !== 'object') return false;
    const node = tree as Record<string, unknown>;
    if (node['p'] === 'local' && node['id'] === id) return true;
    return Object.values(node).some((v) => mentions(v, id));
}

/** What a call calls, as dotted names, for a refusal to say; `…` where it is not a name. */
function calleeName(node: ts.Expression): string {
    if (ts.isIdentifier(node)) return node.text;
    if (ts.isPropertyAccessExpression(node)) return `${calleeName(node.expression)}.${node.name.text}`;
    if (ts.isCallExpression(node)) return `${calleeName(node.expression)}(…)`;
    return '…';
}

/** A parameter refused while collecting: a placeholder no use of which lowers. */
const REFUSED_PARAM: EirType = { k: 'channel', name: '%refused', channel: 'commands' };

/**
 * `permanent` = the contract has no place for it, not a
 * todo. `pending` = the contract admits it, nobody lowered it yet. Default is
 * `pending`; every `permanent` below names what is missing.
 */
export type RefusalKind = 'permanent' | 'pending';

/** Thrown internally to abandon one system; never escapes lowerProgram. */
class NotInSubset extends Error {
    constructor(
        readonly node: ts.Node,
        message: string,
        readonly kind: RefusalKind = 'pending',
        /** Only because something refused earlier: not a blocker of its own. */
        readonly consequence = false,
    ) { super(message); }
}

/** What a file imports from the engine's module (`esengine`, `esengine/...`): its local name to the exported one. */
function engineImportsOf(sf: ts.SourceFile): Map<string, string> {
    const out = new Map<string, string>();
    for (const st of sf.statements) {
        if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
        const from = st.moduleSpecifier.text;
        if (from !== 'esengine' && !from.startsWith('esengine/')) continue;
        const named = st.importClause?.namedBindings;
        if (!named || !ts.isNamedImports(named)) continue;
        for (const el of named.elements) if (!el.isTypeOnly) out.set(el.name.text, (el.propertyName ?? el.name).text);
    }
    return out;
}

/** The whole numbers a value is shown to lie in. */
type Span = readonly [number, number];

/** What each integer leaf holds. */
const INT_RANGE: Partial<Record<LeafEnc, Span>> = { u8: [0, 255], u32: [0, 4294967295], i32: [-2147483648, 2147483647] };

function joinSpan(a: Span | null | undefined, b: Span | null | undefined): Span | null | undefined {
    if (a === undefined) return b;
    if (b === undefined) return a;
    if (a === null || b === null) return null;
    return [Math.min(a[0], b[0]), Math.max(a[1], b[1])];
}

/** One refusal, kept by a lowerer that goes on past it (see `LowerOptions.collect`). */
interface Collected {
    readonly node: ts.Node;
    readonly message: string;
    readonly kind: RefusalKind;
}

/** What the functions a module makes as values share: each lowered as a function of the module's own. */
export interface Closures {
    /** A function made while `owner` was lowered. */
    add(f: EirFn, owner: string): void;
    has(name: string): boolean;
    /** The one made under `name`. */
    of(name: string): EirFn;
    /** A name of the module's own, after `said`. */
    name(said: string): string;
    lowerer(precise: boolean, guarded: boolean): SystemLowerer;
    /** The field of the module's that holds a function declared by name as a value: one object, wherever it is named. */
    named(entry: Entry): { readonly name: string; readonly type: EirType } | string;
}

/** What a jump may leave (`exits`). */
type Exit = { readonly label: string | null } & (
    | { readonly kind: 'loop'; readonly at: { readonly out: number; readonly again: number } | null }
    | { readonly kind: 'switch'; readonly leave: number }
    | { readonly kind: 'finally'; readonly result: number; readonly through: (go: () => Stmt[], as: string) => Stmt[] });

/** Before why a use of a generic function has none compiled for it, in place of its name. */
const UNBOUND = '%unbound ';

type FnShape = NonNullable<StructDef['fn']>;
/** An object used as a table, lowered. */
type Table = Expr & { readonly type: { readonly k: 'map'; readonly key: EirType; readonly value: EirType } };
type Written = ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration | ts.MethodDeclaration;

/** The module's variables, as the object they are fields of. */
const MODULE: Expr = { e: 'state', type: { k: 'obj', name: STATE } };

class SystemLowerer {
    private readonly locals: Local[] = [];
    private next = 0;
    /** A stack, not one map: a `const` in a row loop must not outlive the loop. */
    private readonly scopes: Map<string, Local>[] = [new Map()];
    /** Depth inside a `res.modify` body, where writing the resource is the point. */
    private inModify = 0;
    /** The names this file imports from the engine's module, each to the name the module exports it as. */
    engineImports: ReadonlyMap<string, string> = new Map();
    /** The source statement each lowered statement came from, for a refusal made after the body is lowered. */
    private readonly origins = new Map<Stmt, ts.Node>();
    /**
     * The names `const v = res.get()` bound: the resource object itself, which the interpreter hands back and a
     * write through changes (the compiled road writes its block, copied back after the call, as for `modify`).
     */
    private readonly views = new WeakSet<Local>();

    /** The resource local the module's own `let`s are read through, once one is. */
    /** One `ResMut` per module whose state the body reaches, by resource. */
    private readonly moduleLocals = new Map<string, Local>();
    /** For a helper: the module resources it was given as parameters, and no others. */
    private sealedShared = false;
    /** The module resources a helper being lowered reaches, its callees' included. */
    sharedParams: readonly string[] = [];
    /** Which names are module constant tables. */
    tables: TableResolver | null = null;
    /** Each table the body reads, as the local it is made into at the body's start. */
    private readonly tableLocals = new Map<ts.ArrayLiteralExpression, Local>();
    /** The statements that make them, which go before the body. */
    private readonly prelude: Stmt[] = [];

    /**
     * The local a module constant table is read through: made from its literal once, at the start of the call. The
     * table is never written (touchedObjects), so a copy per call answers as the one array JS keeps.
     */
    private tableLocal(id: ts.Identifier): Local | null {
        if (!this.types || this.tryLookup(id.text)) return null;
        const table = this.tables?.(id);
        if (!table) return null;
        const known = this.tableLocals.get(table.init);
        if (known) return known;
        const value = this.expr(table.init);
        const local: Local = { id: this.next++, name: `%table_${table.name}`, type: value.type };
        this.locals.push(local);
        this.tableLocals.set(table.init, local);
        this.prelude.push({ s: 'let', id: local.id, value });
        return local;
    }
    /**
     * Set to collect every refusal instead of stopping at the first: a refused
     * statement is dropped and the next one lowered, and a refused parameter is
     * kept as a local whose every use is a consequence, not a refusal.
     */
    collected: Collected[] | null = null;
    private readonly refusedLocals = new Set<number>();
    /** Components with no shape, kept open while collecting so the body behind
     *  them is still read: every field of one lowers, as a number. */
    private readonly openComps = new Set<string>();
    /** Where a system's deferred calls are filed; null in a helper, which makes none. */
    callRegistry: { readonly sites: Map<string, CallSite>; next: number; readonly resources: ReadonlySet<string> } | null = null;
    /** One channel per deferred call, joined to the parameters after the body. */
    private readonly callLocals: Local[] = [];
    /** Resource parameters a deferred call names as its receiver. */
    private readonly receivers = new Set<number>();
    /** The engine's random-state resource, once a `Math.random()` asks for it. */
    private randomLocal: Local | null = null;
    /** Lowering a function rather than a system: it has no random state to draw from, whatever its statements. */
    helper = false;
    /**
     * Whether an element an array of numbers may lack is read as one that may be undefined, everywhere: a function is
     * lowered so when, lowered plainly, it could tell the NaN it reads from the undefined JS does (lowerModule).
     */
    precise = false;
    /**
     * Whether a value TypeScript takes to be there, and which may not be, throws where it is given to a place that
     * could not hold undefined, which JS puts there: for a function that could not be compiled otherwise.
     */
    guarded = false;
    /**
     * Statements an expression needs run before the statement it is in — a
     * random draw, taken where C cannot reorder it. Null in a pure helper,
     * which may not draw at all.
     */
    private pending: Stmt[] | null = null;
    /** The type a whole-bodied function returns (`lowerBody`); null in a system,
     *  whose `return` leaves it with no value. */
    private fnReturn: EirType | null = null;
    /** For each loop being lowered, innermost last: the statements a `continue`
     *  runs before it goes — a `for`'s step, a `do`'s test, nothing for the rest. */
    private readonly loopSteps: (readonly Stmt[])[] = [];
    /** Set in a module function: objects of a fixed shape, read through the checker. */
    types: ModuleTypes | null = null;
    /** What names stand for, by the checker's symbols: the module's functions, its classes and its variables. */
    names: ModuleNames | null = null;
    /** The module's generic functions, as they are used (uses.ts). */
    uses: Uses | null = null;
    /** The module's variables, as fields of one object: the field `v` is, or why it has none. */
    variables: ((v: ModuleVar) => { readonly name: string; readonly type: EirType } | string) | null = null;
    closures: Closures | null = null;
    /** In a function written inside another: that one, its scopes as they are where this one stands. */
    private parent: SystemLowerer | null = null;
    /** What this function takes from around it: the fields that hold it, what `parent` gives each, and this function itself. */
    private env: { readonly type: EirType & { k: 'obj' }; readonly fields: [string, EirType][]; readonly given: [string, Expr][]; view: Local | null; readonly self: Local; readonly node: Written } | null = null;
    /** The name this function calls itself by. */
    private ownName: string | null = null;
    /** Whether what it returns is dropped: its type says it answers nothing. */
    private drops = false;
    /** Whether what it returns is only asked whether it is true. */
    private asksTruth = false;
    /** The locals held in a cell, each with what the cell holds. */
    private readonly cells = new Map<number, EirType>();
    /** The locals that hold one function known here, by the function's name: called so. */
    private readonly known = new Map<number, string>();
    /** What the functions this one makes are named after. */
    private title = '';

    /** Whether a name is a local's here, or of a function this one is in. */
    private inScope(name: string): boolean {
        return this.scopes.some((sc) => sc.has(name)) || name === this.ownName || (this.parent?.inScope(name) ?? false);
    }

    /** `value` given the name `id` declares: a local, or a cell where a function inside this one shares it. */
    private bind(id: ts.Identifier, value: Expr, constant: boolean, from: ts.Node = id.parent): Stmt[] {
        if (this.names?.shares(from)) {
            if (value.type.k === 'struct' || value.type.k === 'array') throw new NotInSubset(id, `'${id.text}', shared with a function inside, holds a ${typeName(value.type)}`);
            const type = this.types!.cellType(value.type);
            const local = this.define(id.text, type);
            this.cells.set(local.id, value.type);
            return [{ s: 'let', id: local.id, value: { e: 'object', type, fields: [['v', value]] } }];
        }
        const local = this.define(id.text, value.type);
        const made: Stmt = { s: 'let', id: local.id, value };
        return value.type.k === 'buf' && !value.type.nil && constant ? [made, this.view(local)] : [made];
    }

    /** This function once it has `this`, taken from the one it is in where it has none of its own. */
    private around(node: ts.Expression): SystemLowerer {
        if (!this.self && this.parent) this.expr(node);
        return this;
    }

    /** A local of the function this one is in, as one of its own: taken into its environment, and out of it at its start. */
    private fromAround(name: string): Local | null {
        if (!this.parent || !this.env) return null;
        if (name === this.ownName) { this.scopes[0]!.set(name, this.env.self); return this.env.self; }
        const from = this.parent.tryLookup(name);
        if (!from) return null;
        if (from.type.k === 'array' || from.type.k === 'struct') throw new NotInSubset(this.env.node, `'${name}', used in a function inside, is held by value`);
        const own = this.fromEnv(name, { e: 'read', place: { p: 'local', id: from.id }, type: from.type });
        this.scopes[0]!.set(name, own);
        const cell = this.parent.cells.get(from.id);
        if (cell) this.cells.set(own.id, cell);
        const known = this.parent.known.get(from.id);
        if (known) this.known.set(own.id, known);
        if (this.parent.viewOf.has(from.id)) this.prelude.push(this.view(own));
        return own;
    }

    private fromEnv(name: string, value: Expr): Local {
        const env = this.env!;
        const field = `${name}${env.fields.length}`;
        env.fields.push([field, value.type]);
        env.given.push([field, value]);
        if (!env.view) {
            env.view = { id: this.next++, name: '%env', type: env.type };
            this.locals.push(env.view);
            this.prelude.unshift({ s: 'let', id: env.view.id, value: { e: 'cast', v: { e: 'read', place: { p: 'local', id: env.self.id }, type: env.self.type }, type: env.type } });
        }
        const own: Local = { id: this.next++, name, type: value.type };
        this.locals.push(own);
        this.prelude.push({ s: 'let', id: own.id, value: { e: 'oop', op: 'get', args: [{ e: 'read', place: { p: 'local', id: env.view.id }, type: env.type }], field, type: value.type } });
        return own;
    }

    /** The shape of `t` where it is a function held as a value. */
    private fnOf(t: EirType | null | undefined): FnShape | null {
        return t?.k === 'obj' && this.types ? this.types.structs.get(t.name)?.fn ?? null : null;
    }

    /**
     * A function written as a value: lowered as one of the module's own that takes its environment first, and an
     * object of what it takes from here. `given` is the type it is held as, which its context says where it is null.
     */
    private closure(node: Written, given: EirType | null = null,
        own: { readonly name?: string; readonly direct?: boolean; readonly asked?: boolean } = {}): { readonly value: Expr; readonly runs: string } {
        const { checker } = this.types!;
        if (node.asteriskToken || ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) throw new NotInSubset(node, 'an async function or a generator');
        if (!ts.isArrowFunction(node) && usesThis(node.body!)) throw new NotInSubset(node, 'this in a function that is no method');
        if (!this.closures) throw new NotInSubset(node, 'a function as a value');
        const ctx = ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) ? undefined : checker.getContextualType(node);
        const asked = ctx ? this.types!.held(checker.getNonNullableType(ctx)) : null;
        const type = (given ?? (this.fnOf(asked) ? asked : null) ?? this.types!.of(checker.getTypeAtLocation(node))) as EirType & { k: 'obj' };
        const shape = this.fnOf(type);
        if (!shape) throw new NotInSubset(node, `a function of a type this layer does not hold: ${this.types!.blame(checker.getTypeAtLocation(node))}`);
        const runs = this.closures.name(`${this.title}.${own.name ?? 'fn'}`);
        const made = this.types!.env(type.name, runs, own.direct ?? false);
        const child = this.closures.lowerer(this.precise, this.guarded);
        child.parent = this;
        child.title = runs;
        child.ownName = own.name ?? (ts.isFunctionExpression(node) && node.name ? node.name.text : null);
        child.drops = shape.ret.k === 'void';
        child.asksTruth = own.asked ?? false;
        const self: Local = { id: child.next++, name: '%self', type };
        child.locals.push(self);
        child.known.set(self.id, runs);
        child.env = { type: made.type, fields: made.fields, given: [], view: null, self, node };
        this.closures.add(child.lowerClosure(runs, node, shape), this.title);
        const fields: [string, Expr][] = [['id', { e: 'const', value: made.id, type: F64 }], ...child.env.given];
        return { value: { e: 'cast', v: { e: 'object', type: made.type, fields }, type }, runs };
    }

    private lowerClosure(name: string, node: Written, shape: FnShape): EirFn {
        const params = [this.env!.self];
        shape.params.forEach((want, i) => {
            const p = node.parameters[i];
            const given: Local = { id: this.next++, name: p && ts.isIdentifier(p.name) ? `%${p.name.text}` : `%p${i}`, type: want };
            this.locals.push(given);
            params.push(given);
            if (p) this.prelude.push(...this.parameter(p, { e: 'read', place: { p: 'local', id: given.id }, type: want }));
        });
        for (const p of node.parameters.slice(shape.params.length)) {
            this.prelude.push(...this.parameter(p, { e: 'nil', which: 1, type: withNil(this.types!.of(this.types!.checker.getTypeAtLocation(p)) ?? F64, 1) }));
        }
        this.fnReturn = shape.ret;
        const body = node.body!;
        const stmts = ts.isBlock(body) ? this.scoped(() => this.block(body.statements)) : this.expressionBody(body);
        stmts.unshift(...this.prelude);
        if (shape.ret.nil && shape.ret.nil & 1 && !alwaysReturns(stmts)) stmts.push({ s: 'return', value: { e: 'nil', which: 1, type: shape.ret } });
        if (shape.ret.k !== 'void' && !alwaysReturns(stmts)) throw new NotInSubset(body, `a function can reach its end without returning a ${typeName(shape.ret)}`);
        const ids = new Set(params.map((l) => l.id));
        return { name, params, locals: this.locals.filter((l) => !ids.has(l.id)), body: stmts, ret: shape.ret };
    }

    /** `x => e`: a return of it, or where nothing is answered what it does. */
    private expressionBody(body: ts.Expression): Stmt[] {
        const out: Stmt[] = [];
        this.stated(body, out, () => out.push(...(this.drops ? this.effect(body) : [this.returnOf(body)])));
        return out;
    }

    /** `node` for what it does, its value dropped. */
    private effect(node: ts.Expression): Stmt[] {
        while (ts.isParenthesizedExpression(node)) node = node.expression;
        if (ts.isVoidExpression(node)) return this.effect(node.expression);
        if (ts.isCallExpression(node)) return this.callStmt(node);
        if (isAssigning(node)) return this.assignment(node);
        if (ts.isIdentifier(node) && node.text === 'undefined') return [];
        return this.dropped(this.expr(node));
    }

    /** `value`, evaluated for what it does. */
    private dropped(value: Expr): Stmt[] {
        if (value.e === 'call' || value.e === 'lop' || value.e === 'cop' || value.e === 'bop') return [{ s: 'do', value }];
        const local: Local = { id: this.next++, name: `%dropped${this.next}`, type: value.type };
        this.locals.push(local);
        return [{ s: 'let', id: local.id, value }];
    }

    /** A parameter `p` of a function held as a value, `given` what its type says it is handed. */
    private parameter(p: ts.ParameterDeclaration, given: Expr): Stmt[] {
        if (p.dotDotDotToken) throw new NotInSubset(p, 'a rest parameter');
        const whole = this.types!.checker.getTypeAtLocation(p);
        const t = this.types!.of(whole);
        // One nothing reads (`(_, i) => i`) needs no place.
        if (!t && ts.isIdentifier(p.name) && !p.initializer && 'body' in p.parent && p.parent.body && !uses(p.parent.body, p.name.text)) return [];
        if (!t) throw new NotInSubset(p, `a parameter is of a type this layer does not hold: ${this.types!.blame(whole)}`);
        const want = p.initializer ? withNil(t, (t.nil ?? 0) & ~1) : t;
        let value = given;
        if (p.initializer && given.type.nil && given.type.nil & 1) {
            const init = p.initializer;
            value = this.reading(given, (v) => ({
                e: 'select', cond: { e: 'isnil', which: 1, v, type: BOOL }, then: this.fit(init, this.expr(init), want), otherwise: { e: 'as', v, type: want }, type: want,
            }));
        }
        if (!ts.isIdentifier(p.name)) return this.takeApart(p.name, value);
        // Handed what may be nothing where it says it is not, it is what TypeScript let it be.
        const plain = value.type.nil && !want.nil && sameType(withNil(value.type, 0), want);
        return this.bind(p.name, plain ? { e: 'as', v: value, type: want } : this.fit(p, value, want), true, p);
    }

    /** A block's statements, each function declared in it given its value as early as what it uses allows. */
    private block(list: readonly ts.Statement[]): Stmt[] {
        if (!this.names || !list.some(ts.isFunctionDeclaration)) return list.flatMap((st) => this.stmt(st));
        const { checker } = this.types!;
        const at = new Map<ts.Node, number>();
        list.forEach((st, i) => { if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) at.set(d, i); });
        const placed = list.map((st, i) => {
            if (!ts.isFunctionDeclaration(st)) return { st, i };
            let after = -1;
            const look = (n: ts.Node): void => {
                if (ts.isIdentifier(n)) {
                    for (const d of checker.getSymbolAtLocation(n)?.declarations ?? []) {
                        let v: ts.Node = d;
                        while (ts.isBindingElement(v) || ts.isObjectBindingPattern(v) || ts.isArrayBindingPattern(v)) v = v.parent;
                        after = Math.max(after, at.get(v) ?? -1);
                    }
                }
                ts.forEachChild(n, look);
            };
            look(st);
            return { st, i: after + 0.5 };
        });
        return placed.sort((a, b) => a.i - b.i).flatMap(({ st }) => this.stmt(st));
    }

    /** `function f() {}` inside another, or `const f = () => ...`: a local that holds it, called by its name where that is known. */
    private namedClosure(name: ts.Identifier, node: Written, constant: boolean, holds: EirType | null): Stmt[] {
        const only = constant && this.names!.onlyCalled(name.parent);
        const { value, runs } = this.closure(node, holds, { name: name.text, direct: only });
        const out = this.bind(name, value, constant);
        const local = this.scopes[this.scopes.length - 1]!.get(name.text)!;
        if (constant && !this.cells.has(local.id)) this.known.set(local.id, runs);
        return out;
    }

    /** A call of a function held as a value, or null where the callee is none. */
    private valueCall(node: ts.CallExpression): Expr | null {
        if (!this.names || !this.fnOf(this.types!.of(this.kindAt(node.expression)))) return null;
        if (ts.isIdentifier(node.expression) && !this.tryLookup(node.expression.text) && this.names.entry(node.expression)) return null;
        // The standard library's own (`Math.abs`) are lowered as what they do.
        const said = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression;
        if (this.names.symbolOf(said)?.declarations?.some((d) => d.getSourceFile().isDeclarationFile)) return null;
        let f = this.expr(node.expression);
        if (!this.fnOf(f.type)) throw new NotInSubset(node.expression, `a call of a ${typeName(f.type)}`);
        if (f.type.nil) f = { e: 'as', v: f, type: withNil(f.type, 0) };
        const def = this.fnOf(f.type)!;
        const n = node.arguments.length;
        if (n > def.params.length) throw new NotInSubset(node, `a function of ${def.params.length} arguments given ${n}`);
        const args = def.params.map((want, i): Expr => {
            const a = node.arguments[i];
            if (a) return this.fit(a, this.nilExprFor(a, want), want, 'an argument');
            if (!((want.nil ?? 0) & 1)) throw new NotInSubset(node, `a function of ${def.params.length} arguments given ${n}`);
            return { e: 'nil', which: 1, type: want };
        });
        const known = f.e === 'read' && f.place.p === 'local' ? this.known.get(f.place.id) : undefined;
        return { e: 'call', target: { k: 'fn', name: known ?? CALL + (f.type as { name: string }).name }, args: [f, ...args], type: def.ret };
    }

    /** `f`, a function value, as one of another type that TypeScript lets it be: one that calls it with what it takes. */
    private adapted(node: ts.Node, f: Expr, want: EirType & { k: 'obj' }): Expr {
        const from = this.fnOf(f.type)!, to = this.fnOf(want)!;
        const runs = this.closures!.name(`${this.title}.as`);
        const made = this.types!.env(want.name, runs, false);
        made.fields.push(['f', f.type]);
        const locals: Local[] = [{ id: 0, name: '%self', type: want }, ...to.params.map((type, i) => ({ id: i + 1, name: `p${i}`, type }))];
        const self: Expr = { e: 'read', place: { p: 'local', id: 0 }, type: want };
        const inner: Expr = { e: 'oop', op: 'get', args: [{ e: 'cast', v: self, type: made.type }], field: 'f', type: f.type };
        this.closures!.add(this.passing(node, runs, locals, CALL + (f.type as { name: string }).name, [inner], from.params, from.ret, to.ret), this.title);
        return { e: 'cast', v: { e: 'object', type: made.type, fields: [['id', { e: 'const', value: made.id, type: F64 }], ['f', f]] }, type: want };
    }

    /** A function of `params`, a function value first, that calls `target` with `lead` and as many of the rest as it takes. */
    passing(node: ts.Node, name: string, params: readonly Local[], target: string, lead: readonly Expr[], takes: readonly EirType[], gives: EirType, ret: EirType): EirFn {
        const args = takes.map((want, i): Expr => {
            const p = params[i + 1];
            if (!p) {
                if (!((want.nil ?? 0) & 1)) throw new NotInSubset(node, 'a function that takes more than it would be given');
                return { e: 'nil', which: 1, type: want };
            }
            const v: Expr = { e: 'read', place: { p: 'local', id: p.id }, type: p.type };
            if (want.k === 'array' && p.type.k === 'buf' && !p.type.nil && p.type.elem === want.elem) return { e: 'view', v, type: want };
            if (!sameType(v.type, want) && this.fnOf(v.type)) throw new NotInSubset(node, 'a function taking a function of another type than it would be given');
            return this.fit(node, v, want, 'an argument');
        });
        const call: Expr = { e: 'call', target: { k: 'fn', name: target }, args: [...lead, ...args], type: gives };
        const body: Stmt[] = ret.k === 'void' ? [{ s: 'do', value: call }, { s: 'return', value: null }] : [{ s: 'return', value: this.fit(node, call, ret, 'what a function answers') }];
        return { name, params, locals: [], body, ret };
    }

    /** `xs.map(f)`, `xs.sort()`: an array method that calls a function. */
    private listEach(node: ts.CallExpression, xs: Expr, method: ListMethod): Expr {
        const list = xs.type as EirType & { k: 'list' };
        const given = node.arguments;
        if (!this.closures) throw new NotInSubset(node, `array method '${method}' is not in this layer`);
        const answer = (): EirType => {
            const t = this.types!.checker.getTypeAtLocation(node);
            const of = this.types!.of(t);
            if (!of) throw new NotInSubset(node, `${method} answers a value this layer does not hold: ${this.types!.blame(t)}`);
            return of;
        };
        const out: EirType = method === 'forEach' ? VOID : method === 'some' || method === 'every' ? BOOL : method === 'findIndex' ? F64
            : method === 'find' ? withNil(list.elem, (list.elem.nil ?? 0) | 1) : method === 'filter' || method === 'sort' ? list : answer();
        if (method === 'map' && out.k !== 'list') throw new NotInSubset(node, 'map answers no array this layer holds');
        const most = method === 'reduce' ? 2 : 1;
        if (given.length > most || (method !== 'sort' && given.length < 1)) throw new NotInSubset(node, `${method} with ${given.length} arguments`);
        if (method === 'reduce' && given.length < 2) throw new NotInSubset(node, 'reduce with no initial value');
        if (method === 'sort' && !given[0] && (list.elem.nil || (list.elem.k !== 'f64' && list.elem.k !== 'string'))) throw new NotInSubset(node, `a sort of ${typeName(list.elem)}s by their text`);
        const sent: readonly EirType[] = method === 'sort' ? [list.elem, list.elem] : [...(method === 'reduce' ? [out] : []), list.elem, F64, list];
        const ret: EirType = method === 'forEach' ? VOID : method === 'map' ? (out as { elem: EirType }).elem : method === 'reduce' ? out : method === 'sort' ? F64 : BOOL;
        let f: Expr | null = null;
        let called: Called | null = null;
        let fn = given[0];
        while (fn && ts.isParenthesizedExpression(fn)) fn = fn.expression;
        if (fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) {
            const params = sent.slice(0, fn.parameters.length);
            if (fn.parameters.length > sent.length) throw new NotInSubset(fn, `${method} calls a function of ${fn.parameters.length} arguments`);
            const self = this.types!.fnType(params, ret);
            const { value, runs } = this.closure(fn, self, { direct: true, asked: ret.k === 'bool' });
            f = value;
            called = { name: runs, self, params, ret };
        } else if (fn) {
            f = this.expr(fn);
            const shape = this.fnOf(f.type);
            if (!shape || f.type.nil) throw new NotInSubset(fn, `${method} of a ${typeName(f.type)}`);
            if (!sameType(shape.ret, ret) || shape.params.some((p, i) => !sent[i] || !sameType(p, sent[i]!))) {
                f = this.adapted(fn, f, this.types!.fnType(sent.slice(0, shape.params.length), ret));
            }
            called = { name: CALL + (f.type as { name: string }).name, self: f.type, params: this.fnOf(f.type)!.params, ret };
        }
        const name = `%${method} ${typeName(list)} ${typeName(out)} ${called?.name ?? ''}`;
        if (!this.closures.has(name)) this.closures.add(listFn(name, method, list, called, out), this.title);
        const rest = method === 'reduce' ? [this.valueFor(given[1]!, out, `reduce's initial value`)] : [];
        return { e: 'call', target: { k: 'fn', name }, args: [xs, ...(f ? [f] : []), ...rest], type: out };
    }

    /** `Array.from({ length: n }, (_, i) => ...)`. */
    private listFrom(node: ts.CallExpression, length: ts.Expression, list: EirType & { k: 'list' }): Expr {
        if (!this.closures) throw new NotInSubset(node, 'Array.from is not in this layer');
        const n = this.listNumber(length, 'a length');
        let fn = node.arguments[1]!;
        while (ts.isParenthesizedExpression(fn)) fn = fn.expression;
        if (!(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) || fn.parameters.length > 2) throw new NotInSubset(fn, 'Array.from calls a function written there, of an element and its index');
        const [nothing] = fn.parameters;
        if (nothing && (!ts.isIdentifier(nothing.name) || uses(fn.body, nothing.name.text))) throw new NotInSubset(fn, 'Array.from({ length }) hands on no element: its function takes only the index');
        const params = [withNil(F64, 1), F64].slice(0, fn.parameters.length);
        const self = this.types!.fnType(params, list.elem);
        const { value, runs } = this.closure(fn, self, { direct: true, asked: false });
        const called: Called = { name: runs, self, params, ret: list.elem };
        const name = `%from ${typeName(list)} ${runs}`;
        if (!this.closures.has(name)) this.closures.add(listOfLength(name, list, called), this.title);
        return { e: 'call', target: { k: 'fn', name }, args: [n, value], type: list };
    }

    /** `this`: a method's receiver, or the object a constructor has made. */
    private self: Local | null = null;
    /** In a constructor before its object is made: each field's value so far, or null. */
    private building: Map<string, Local | null> | null = null;

    /** The module variable `node` names, as the field it is, or null when it names none. */
    private moduleVar(node: ts.Node): { readonly name: string; readonly type: EirType; readonly of: Expr } | null {
        if (!this.names || !this.variables || !ts.isIdentifier(node)) return null;
        const local = this.tryLookup(node.text);
        const cell = local && this.cells.get(local.id);
        if (cell) return { name: 'v', type: cell, of: { e: 'read', place: { p: 'local', id: local!.id }, type: local!.type } };
        if (local) return null;
        const v = this.names.variable(node);
        // One JS holds is asked for there (`hostExpr`).
        if (v && this.types!.inHost(this.types!.checker.getTypeAtLocation(v.decl.name))) return null;
        // A constant that folds is read as its value.
        if (!v || ((v.decl.parent.flags & ts.NodeFlags.Const) && this.foldConst(node))) return null;
        const at = this.variables(v);
        if (typeof at === 'string') throw new NotInSubset(node, `'${v.name}' is ${at}`);
        return { ...at, of: MODULE };
    }

    /** Object locals that hold an object this function made: what it may return. */
    private readonly fresh = new Set<number>();

    constructor(
        private readonly comps: Map<string, CompShape>,
        /** `const Speed = defineComponent('FixtureSpeed', …)` — a query names the
         *  BINDING, and the shape is filed under the declared name. */
        private readonly bindings: ReadonlyMap<string, string>,
        /** Module-level literals, folded where they are read. */
        private readonly consts: ReadonlyMap<string, ConstValue>,
        /** Module-level pure functions, callable from a system or from each other. */
        private readonly fns: ReadonlyMap<string, EirFn>,
        /** Why a function is absent, so the call site can say more than "no". */
        private readonly fnFailures: ReadonlyMap<string, string> = new Map(),
        /** Event payloads by declared name, and the const each is bound to. */
        private readonly events: ReadonlyMap<string, CompShape> = new Map(),
        private readonly eventBindings: ReadonlyMap<string, string> = new Map(),
        /** Events with no payload VALUE beside their type. Compiled code reads a
         *  payload by position, and only the value tells the runtime which
         *  position is which. */
        private readonly unpayloaded: ReadonlySet<string> = new Set(),
        /** Which names are the program's module state: its own module's, and what it imports. */
        private readonly shared: SharedResolver | null = null,
    ) {}

    /** The `ResMut` local a module's state is read through, made on first use. */
    private sharedLocal(node: ts.Node, resource: string): Local {
        const known = this.moduleLocals.get(resource);
        if (known) return known;
        if (this.sealedShared) throw new NotInSubset(node, `reaches '${resource}', which its callers were not told of`);
        const local: Local = { id: this.next++, name: '%module', type: { k: 'res', name: resource, mut: true } };
        this.locals.push(local);
        this.moduleLocals.set(resource, local);
        return local;
    }

    /** Whether `id` names module state, a field or an object of fields. */
    private isShared(id: ts.Identifier): boolean {
        return !this.tryLookup(id.text) && !!this.shared?.(id);
    }

    /**
     * A field of a module-state resource: how a read or write of a module `let`,
     * or of a member of a module `const` object, lowers — `id`, or `id.member`.
     * The resource joins the system's parameters, as a `ResMut` the host fills
     * before the call and copies back after it. Null where `id` is something else.
     */
    private moduleField(id: ts.Identifier, member?: ts.Identifier): Place | null {
        if (this.tryLookup(id.text)) return null;
        const hit = this.shared?.(id);
        if (!hit) return null;
        let field = hit.name;
        if (hit.object) {
            if (!member) {
                throw new NotInSubset(id, `'${id.text}' is an object the host keeps: compiled code reads and writes `
                    + 'its number and boolean members, by name');
            }
            field = `${hit.name}.${member.text}`;
            if (!hit.state.fields.some(([f]) => f === field)) {
                throw new NotInSubset(member, `'${hit.name}.${member.text}' stays on the host: only members whose `
                    + 'value is a number or boolean literal are shared with compiled code');
            }
        } else if (member) {
            return null;
        }
        return { p: 'field', base: { p: 'local', id: this.sharedLocal(id, hit.state.resource).id }, path: [field] };
    }

    /**
     * Give a helper the module resources it reaches as parameters after its
     * own, so a call passes its caller's: what `helperShared` found for it.
     */
    /** A helper's parameters as its callers see them: its own, then the module resources it reaches. */
    signatureParams(decl: ts.SignatureDeclaration): Local[] {
        return [...this.bindParams(decl.parameters), ...this.bindShared(decl, this.sharedParams)];
    }

    private bindShared(node: ts.Node, resources: readonly string[]): Local[] {
        const out = resources.map((resource) => this.sharedLocal(node, resource));
        this.sealedShared = true;
        return out;
    }

    /** The event a binding names, or null when the program declares no such one. */
    private eventName(binding: string): string | null {
        const name = this.eventBindings.get(binding) ?? binding;
        return this.events.has(name) ? name : null;
    }

    /** Lower a module-level function; `lower` does the same for a system body. */
    lowerFn(name: string, params: readonly ts.ParameterDeclaration[], body: ts.ConciseBody): EirFn {
        const bound = [...this.bindParams(params), ...this.bindShared(body, this.sharedParams)];
        // One `return <expr>` and nothing else: that is what makes inlining a
        // substitution rather than a control-flow splice, and it covers the
        // numeric helpers the corpus writes.
        const value = ts.isBlock(body)
            ? (() => {
                const only = body.statements.length === 1 ? body.statements[0] : undefined;
                if (!only || !ts.isReturnStatement(only) || !only.expression) {
                    throw new NotInSubset(body, 'a function body must be a single return of an expression');
                }
                return this.expr(only.expression);
            })()
            : this.expr(body);
        const paramIds = new Set(bound.map((b) => b.id));
        return {
            name,
            params: bound,
            locals: this.locals.filter((l) => !paramIds.has(l.id)),
            body: [{ s: 'return', value }],
            ret: value.type,
        };
    }

    /**
     * A function with a whole body: statements, and a `return` of `ret` on every
     * path. What `lowerModule` compiles; a helper a system calls stays one
     * `return` (`lowerFn`), because the inliner substitutes it.
     */
    lowerBody(name: string, params: readonly ts.ParameterDeclaration[], body: ts.ConciseBody, ret: EirType): EirFn {
        // A call to a whole body stays a call, and a call passes numbers, booleans and objects, not a resource.
        if (this.sharedParams.length > 0) {
            throw new NotInSubset(body, `reaches module state (${this.sharedParams.join(', ')}), which a helper does `
                + 'only as a single return of an expression');
        }
        const bound = this.bindParams(params);
        this.fnReturn = ret;
        this.title = name;
        const stmts = ts.isBlock(body)
            ? this.scoped(() => this.block(body.statements))
            : [this.returnOf(body)];
        stmts.unshift(...this.prelude);
        // C has no `undefined` to fall off the end with, and JS would return one.
        if (ret.nil && ret.nil & 1 && !alwaysReturns(stmts)) stmts.push({ s: 'return', value: { e: 'nil', which: 1, type: ret } });
        if (ret.k !== 'void' && !alwaysReturns(stmts)) {
            throw new NotInSubset(body, `'${name}' can reach its end without returning a ${typeName(ret)}`);
        }
        const paramIds = new Set(bound.map((b) => b.id));
        return { name, params: bound, locals: this.locals.filter((l) => !paramIds.has(l.id)), body: stmts, ret };
    }

    /** A function, or a member of a class: `this` its first parameter. */
    lowerEntry(entry: Entry, ret: EirType, self: EirType | null): EirFn {
        if ((entry.decl as ts.FunctionLikeDeclaration).asteriskToken || (ts.canHaveModifiers(entry.decl) ? ts.getModifiers(entry.decl) ?? [] : []).some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) throw new NotInSubset(entry.decl, 'an async function or a generator');
        if (entry.kind === 'init') return this.lowerInit(entry, self as EirType & { k: 'obj' });
        if (entry.kind === 'new' && this.names!.treeOf(entry.cls!)) return this.lowerMade(entry, ret as EirType & { k: 'obj' });
        if (entry.kind === 'new') return this.lowerMaker(entry, ret as EirType & { k: 'obj' });
        this.receiverParam(self);
        const f = this.lowerBody(entry.name, entry.params, entry.body!, ret);
        return this.self ? { ...f, params: [this.self, ...f.params], locals: f.locals.filter((l) => l.id !== this.self!.id) } : f;
    }

    /** The parameters `entry` is called with. */
    signature(entry: Entry, self: EirType | null): Local[] {
        this.receiverParam(entry.kind === 'new' ? null : self);
        return [...(this.self ? [this.self] : []), ...(this.inherited(entry) ?? this.bindParams(entry.params))];
    }

    /** What a class of a tree is made with, by the function that does what its constructor does; and one with none of its own, what the class it extends is. */
    private inherited(entry: Entry): Local[] | null {
        if (entry.kind !== 'new' && entry.kind !== 'init') return null;
        const cls = entry.cls!;
        if (!this.names!.treeOf(cls)) return null;
        const copied = (name: string): Local[] => {
            const f = this.fns.get(name);
            if (!f) throw new NotInSubset(cls, `'${name}' cannot be lowered: ${this.fnFailures.get(name) ?? 'not lowered'}`);
            return f.params.slice(1).map((p, i) => { const l: Local = { id: this.next++, name: `p${i}`, type: p.type }; this.locals.push(l); return l; });
        };
        if (entry.kind === 'new') return copied(this.initName(cls, cls));
        if (ts.isConstructorDeclaration(entry.decl)) return null;
        const parent = this.names!.parentOf(cls);
        if (parent) return copied(this.initName(cls, parent));
        if (!this.names!.errorOf(cls)) return [];
        const l: Local = { id: this.next++, name: 'message', type: withNil(STRING, 1) };
        this.locals.push(l);
        return [l];
    }

    /** The function that does what the constructor of `of` does, to an instance of `cls`, which is one. */
    private initName(cls: ts.ClassDeclaration, of: ts.ClassDeclaration): string {
        const entry = this.names!.initOf(of)!;
        return this.uses!.nameOn(this.types!.checker.getTypeAtLocation(cls), entry) ?? entry.name;
    }

    /** `new C(...)` of a class of a tree: an object of C, no field of its own given yet, then what its constructor does. */
    private lowerMade(entry: Entry, type: EirType & { k: 'obj' }): EirFn {
        const params = this.inherited(entry)!;
        const self: Local = { id: this.next++, name: 'this', type };
        const read = (l: Local): Expr => ({ e: 'read', place: { p: 'local', id: l.id }, type: l.type });
        const number = this.names!.numbered(entry.cls!).first;
        const body: Stmt[] = [
            { s: 'let', id: self.id, value: { e: 'object', type, fields: this.ungivenFields(type, new Map([[KIND, { e: 'const', value: number, type: F64 }]])) } },
            { s: 'do', value: { e: 'call', target: { k: 'fn', name: this.initName(entry.cls!, entry.cls!) }, args: [self, ...params].map(read), type: VOID } },
            { s: 'return', value: read(self) },
        ];
        return { name: entry.name, params, locals: [self], body, ret: type };
    }

    /** Every field of the shape, those of `given` as they are and the rest holding nothing. */
    private ungivenFields(type: EirType & { k: 'obj' }, given: ReadonlyMap<string, Expr>): [string, Expr][] {
        return this.types!.structs.get(type.name)!.fields.map(([n, t]) => [n, given.get(n)
            ?? (n === KIND ? { e: 'const', value: 0, type: F64 } : (t.nil ?? 0) & 1 ? { e: 'nil', which: 1, type: t } : { e: 'absent', type: t })]);
    }

    /** The fields of its own the constructor being lowered has not given yet. */
    private readonly ungiven = new Set<string>();

    /**
     * What a constructor of a class of a tree does to an object: what the one it extends does, then its fields'
     * initializers in order, the parameters that are fields, and the rest of the body. While a field of its own has
     * no value the object is only written, and read for what has one; one a class under it has is undefined, as in JS.
     */
    private lowerInit(entry: Entry, self: EirType & { k: 'obj' }): EirFn {
        const names = this.names!;
        this.title = entry.name;
        const cls = entry.cls!;
        const def = this.types!.structs.get(self.name)!;
        this.receiverParam(self);
        const bound = this.inherited(entry) ?? this.bindParams(entry.params);
        const params = new Set([this.self!, ...bound].map((l) => l.id));
        const read = (l: Local): Expr => ({ e: 'read', place: { p: 'local', id: l.id }, type: l.type });
        const out: Stmt[] = [];
        const typeOf = (name: string): EirType => {
            const t = def.fields.find(([n]) => n === name)?.[1];
            if (!t) throw new NotInSubset(cls, `'${name}' is not a field of ${def.name}`);
            return t;
        };
        const give = (name: string, value: Expr): void => {
            out.push({ s: 'do', value: { e: 'oop', op: 'set', args: [read(this.self!), value], field: name, type: VOID } });
            this.ungiven.delete(name);
        };
        const props = cls.members.filter((m): m is ts.PropertyDeclaration => ts.isPropertyDeclaration(m) && !ts.isComputedPropertyName(m.name)
            && !(ts.getModifiers(m) ?? []).some((x) => x.kind === ts.SyntaxKind.StaticKeyword || x.kind === ts.SyntaxKind.AbstractKeyword || x.kind === ts.SyntaxKind.DeclareKeyword));
        const given = entry.params.filter((p) => ts.isParameterPropertyDeclaration(p, p.parent));
        for (const p of props) if (p.initializer || !((typeOf(memberText(p.name)).nil ?? 0) & 1)) this.ungiven.add(memberText(p.name));
        for (const p of given) this.ungiven.add((p.name as ts.Identifier).text);
        const fields = (): void => {
            for (const m of props) {
                if (!m.initializer) continue;
                const name = memberText(m.name);
                this.stated(m.initializer, out, () => give(name, this.valueFor(m.initializer!, typeOf(name), `field '${name}'`)));
            }
            for (const p of given) {
                const local = this.lookup(p, (p.name as ts.Identifier).text);
                give(local.name, this.fit(p, read(local), typeOf(local.name)));
            }
        };
        const base = (node: ts.Node, args: readonly ts.Expression[] | null): void => {
            const parent = names.parentOf(cls);
            if (parent) {
                const name = this.initName(cls, parent);
                const lead = read(this.self!);
                out.push({ s: 'do', value: args ? this.callFn(node, name, args, [lead], true) : { e: 'call', target: { k: 'fn', name }, args: [lead, ...bound.map(read)], type: VOID } });
                return;
            }
            const error = names.errorOf(cls)!;
            if (args && args.length > 1) throw new NotInSubset(args[1]!, 'an Error given more than its message');
            const text = (value: string): Expr => ({ e: 'text', value, type: STRING });
            const said = args ? args[0] && this.asked(args[0]) : read(bound[0]!);
            const written = (v: Expr): Expr => shown(this.toText(node as ts.Expression, v));
            give('message', !said ? text('') : !((said.type.nil ?? 0) & 1) ? written(said) : this.reading(said, (v): Expr => ({
                e: 'select', cond: { e: 'isnil', which: 1, v, type: BOOL }, then: text(''), otherwise: written({ e: 'as', v, type: withNil(v.type, v.type.nil! & 2) }), type: STRING,
            })));
            give(ERROR_CLASS, text(error));
            give('name', text(error));
        };
        this.fnReturn = VOID;
        this.scoped(() => {
            const body = entry.body && ts.isBlock(entry.body) ? entry.body.statements : [];
            const above = extendsOf(cls) !== null;
            const at = body.findIndex((st) => superCall(st) !== null);
            if (above && entry.body && at < 0) throw new NotInSubset(cls, 'a constructor that calls super() anywhere but as a statement of its own');
            for (const st of above ? body.slice(0, Math.max(0, at)) : []) out.push(...this.stmt(st));
            if (above) {
                const call = entry.body ? superCall(body[at]!)! : null;
                this.stated(call ?? cls, out, () => base(call ?? cls, call ? call.arguments : null));
            }
            fields();
            for (const st of body.slice(above ? at + 1 : 0)) {
                if (returnsIn(st)) throw new NotInSubset(st, 'a return in a constructor');
                out.push(...this.stmt(st));
                for (const n of [...this.ungiven]) if (givesField(st, n)) this.ungiven.delete(n);
            }
        });
        const [none] = this.ungiven;
        if (none !== undefined) throw new NotInSubset(entry.decl, `the constructor of ${cls.name!.text} leaves '${none}' without a value`);
        out.unshift(...this.prelude);
        return { name: entry.name, params: [this.self!, ...bound], locals: this.locals.filter((l) => !params.has(l.id)), body: out, ret: VOID };
    }

    private receiverParam(self: EirType | null): void {
        if (!self) return;
        this.self = { id: this.next++, name: 'this', type: self };
        this.locals.push(this.self);
    }

    /**
     * `new C(...)`: the fields' initializers in the order declared, the parameters that are fields, then the body.
     * The object is made once every field has its value, and each value is held in a local till then: nothing can
     * see a field that has none, which C could not tell from one that has. So what comes before may only give
     * fields values (`this.x = ...`, as a statement of its own) and read those given.
     */
    private lowerMaker(entry: Entry, type: EirType & { k: 'obj' }): EirFn {
        this.title = entry.name;
        const cls = entry.cls!;
        const def = this.types!.structs.get(type.name)!;
        const bound = this.bindParams(entry.params);
        const params = new Map(entry.params.map((p, i) => [p, bound[i]!]));
        const out: Stmt[] = [];
        const building = this.building = new Map<string, Local | null>(def.fields.map(([n]) => [n, null]));
        const give = (name: string, value: Expr, node: ts.Node): void => {
            const ft = def.fields.find(([n]) => n === name)?.[1];
            if (!ft) throw new NotInSubset(node, `'${name}' is not a field of ${def.name}`);
            const held = building.get(name);
            if (held) { out.push({ s: 'assign', target: { p: 'local', id: held.id }, value }); return; }
            const local: Local = { id: this.next++, name: `%this_${name}`, type: ft };
            this.locals.push(local);
            out.push({ s: 'let', id: local.id, value });
            building.set(name, local);
        };
        const typeOf = (name: string): EirType => def.fields.find(([n]) => n === name)![1];
        for (const m of cls.members) {
            if (!ts.isPropertyDeclaration(m) || !def.fields.some(([n]) => n === memberText(m.name))) continue;
            const name = memberText(m.name);
            if (m.initializer) this.stated(m.initializer, out, () => give(name, this.valueFor(m.initializer!, typeOf(name), `field '${name}'`), m));
            else if ((typeOf(name).nil ?? 0) & 1) give(name, { e: 'nil', which: 1, type: typeOf(name) }, m);
        }
        for (const p of entry.params) {
            if (!ts.isParameterPropertyDeclaration(p, p.parent)) continue;
            // The parameter as the body has it, its default taken.
            const local = this.lookup(p, (p.name as ts.Identifier).text);
            give(local.name, { e: 'read', place: { p: 'local', id: local.id }, type: local.type }, p);
        }
        const made = (): Stmt => {
            const missing = [...building].find(([, l]) => !l);
            if (missing) throw new NotInSubset(entry.decl, `the constructor of ${def.name} uses its object before '${missing[0]}' has a value`);
            const value: Expr = { e: 'object', type, fields: [...building].map(([n, l]) => [n, { e: 'read', place: { p: 'local', id: l!.id }, type: l!.type }] as const) };
            this.building = null;
            this.self = { id: this.next++, name: 'this', type };
            this.locals.push(this.self);
            return { s: 'let', id: this.self.id, value };
        };
        this.fnReturn = VOID;
        this.scoped(() => {
            for (const st of entry.body && ts.isBlock(entry.body) ? entry.body.statements : []) {
                const given = this.building ? this.fieldGiven(st) : null;
                if (given) {
                    this.stated(st, out, () => give(given.name, this.valueFor(given.value, typeOf(given.name), `field '${given.name}'`), st));
                    continue;
                }
                if (this.building && usesThis(st)) out.push(made());
                if (returnsIn(st)) throw new NotInSubset(st, 'a return in a constructor');
                out.push(...this.stmt(st));
            }
        });
        if (this.building) out.push(made());
        out.push({ s: 'return', value: { e: 'read', place: { p: 'local', id: this.self!.id }, type } });
        out.unshift(...this.prelude);
        const paramIds = new Set([...params.values()].map((b) => b.id));
        return { name: entry.name, params: bound, locals: this.locals.filter((l) => !paramIds.has(l.id)), body: out, ret: type };
    }

    /** `lower`, as a statement of its own: what it needs run first goes before what it adds. */
    private stated(node: ts.Node, out: Stmt[], lower: () => void): void {
        const outer = this.pending;
        this.pending = [];
        try {
            const at = out.length;
            lower();
            out.splice(at, 0, ...this.pending);
            for (const s of out.slice(at)) if (!this.origins.has(s)) this.origins.set(s, node);
        } finally { this.pending = outer; }
    }

    /** `this.x = v` with nothing of `this` in `v` but fields already given, or null. */
    private fieldGiven(st: ts.Statement): { name: string; value: ts.Expression } | null {
        if (!ts.isExpressionStatement(st) || !ts.isBinaryExpression(st.expression) || st.expression.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return null;
        const { left, right } = st.expression;
        if (!ts.isPropertyAccessExpression(left) || left.expression.kind !== ts.SyntaxKind.ThisKeyword || !this.building!.has(left.name.text)) return null;
        const early = (n: ts.Node): boolean => (n.kind === ts.SyntaxKind.ThisKeyword
            ? !(ts.isPropertyAccessExpression(n.parent) && this.building!.get(n.parent.name.text)) : ts.forEachChild(n, early) ?? false);
        return early(right) ? null : { name: left.name.text, value: right };
    }

    /** A module variable's first value, as the function that gives it. */
    lowerStart(name: string, field: { readonly name: string; readonly type: EirType }, init: ts.Expression | undefined): EirFn {
        const out: Stmt[] = [];
        this.fnReturn = VOID;
        const give = (): void => {
            const value: Expr = init ? this.valueFor(init, field.type, `'${field.name}'`) : { e: 'nil', which: 1, type: field.type };
            out.push({ s: 'do', value: { e: 'oop', op: 'set', args: [MODULE, value], field: field.name, type: VOID } });
        };
        this.stated(init ?? ts.factory.createIdentifier(field.name), out, give);
        out.unshift(...this.prelude);
        return { name, params: [], locals: this.locals, body: out, ret: VOID };
    }

    /** What a statement at the top of a file does as the module loads. */
    lowerLoad(name: string, st: ts.Statement): EirFn {
        this.fnReturn = VOID;
        const body = this.scoped(() => this.block([st]));
        return { name, params: [], locals: this.locals, body: [...this.prelude, ...body], ret: VOID };
    }

    private returnOf(node: ts.Expression): Stmt {
        const want = this.fnReturn!;
        if (this.asksTruth) return { s: 'return', value: this.cond(node) };
        const value = want.k === 'struct' ? this.freshExpr(node) : this.nilExprFor(node, want);
        if (want.k === 'struct') {
            if (value.type.k !== 'struct' || value.type.name !== want.name) {
                throw new NotInSubset(node, `returns a ${typeName(value.type)} where ${typeName(want)} is declared`);
            }
            // The caller gets a copy, which is the object only if nothing else
            // can reach it: one this function made, not one it was handed.
            if (!this.isFresh(value)) {
                throw new NotInSubset(node, 'a function returns an object it made, not one it was given or a part of one');
            }
            return { s: 'return', value };
        }
        if (!sameType(withNil(value.type, 0), withNil(want, 0)) && value.e !== 'nil' && value.e !== 'select' && want.k !== 'mix' && !this.fnOf(want)) {
            throw new NotInSubset(node, `returns a ${typeName(value.type)} where ${typeName(want)} is declared`);
        }
        return { s: 'return', value: this.fit(node, value, want) };
    }

    bindParams(params: readonly ts.ParameterDeclaration[]): Local[] {
        return params.map((p) => {
            if (p.dotDotDotToken) throw new NotInSubset(p, 'a rest parameter');
            if (this.types && !ts.isIdentifier(p.name)) return this.taken(p, p.name);
            if (!ts.isIdentifier(p.name)) throw new NotInSubset(p, 'a parameter must be a plain name');
            if (this.types && p.initializer) return this.defaulted(p, p.name.text, p.initializer);
            if (!p.type && !this.names) {
                throw new NotInSubset(p, `parameter '${p.name.text}' needs a type annotation`);
            }
            const t = (p.questionToken || !p.type ? null : annotatedType(p.type))
                ?? (this.types && !p.questionToken && p.type?.kind === ts.SyntaxKind.StringKeyword ? STRING : null)
                ?? (this.types ? structOrList(this.types.of(this.types.checker.getTypeAtLocation(p))) : null);
            // Kept or returned, a typed array is held by reference; only read and written, it is its elements.
            if (this.names && (t?.k === 'buf' || (t?.k === 'array' && this.names.keeps(p)))) {
                const held = this.define(p.name.text, { ...t, k: 'buf' } as EirType);
                if (!t.nil) this.prelude.push(this.view(held));
                return held;
            }
            if (!t) {
throw new NotInSubset(p.type ?? p, this.types
                    ? `parameter '${p.name.text}' is of a type this layer does not hold: ${this.types.blame(this.types.checker.getTypeAtLocation(p))}`
                    : 'a parameter must be annotated number, boolean or a typed array');
            }
            if (this.names?.shares(p)) {
                const given: Local = { id: this.next++, name: `%${p.name.text}`, type: t };
                this.locals.push(given);
                this.prelude.push(...this.bind(p.name, { e: 'read', place: { p: 'local', id: given.id }, type: t }, false, p));
                return given;
            }
            return this.define(p.name.text, t);
        });
    }

    /** `[x, y]: Vec2`, `{ a, b }: O = {...}`: a parameter taken apart at the body's start. */
    private taken(p: ts.ParameterDeclaration, pattern: ts.BindingPattern): Local {
        const whole = this.types!.checker.getTypeAtLocation(p);
        const t = this.types!.of(whole);
        if (!t) throw new NotInSubset(p, `a parameter is of a type this layer does not hold: ${this.types!.blame(whole)}`);
        const given: Local = { id: this.next++, name: '%taken', type: p.initializer ? withNil(t, (t.nil ?? 0) | 1) : t };
        this.locals.push(given);
        const read: Expr = { e: 'read', place: { p: 'local', id: given.id }, type: given.type };
        const value: Expr = p.initializer ? {
            e: 'select', cond: { e: 'isnil', which: 1, v: read, type: BOOL },
            then: this.fit(p.initializer, this.expr(p.initializer), t), otherwise: { e: 'as', v: read, type: t }, type: t,
        } : read;
        this.prelude.push(...this.takeApart(pattern, value));
        return given;
    }

    /** What `const [a, , b] = v` or `const { x, y: z = 1 } = v` binds: `v` held, then each name read of it in order. */
    private takeApart(pattern: ts.BindingPattern, value: Expr): Stmt[] {
        const out: Stmt[] = [];
        const v = this.once(value, out);
        const array = ts.isArrayBindingPattern(pattern);
        pattern.elements.forEach((el, i) => {
            if (!ts.isBindingElement(el)) return;
            if (el.dotDotDotToken) throw new NotInSubset(el, 'a rest element of a pattern');
            const said = el.propertyName ?? el.name;
            if (!array && !ts.isIdentifier(said) && !ts.isStringLiteral(said)) throw new NotInSubset(said, 'a pattern\'s field is a plain name');
            let part = array ? this.elementOf(el, v, i) : this.partOf(el, v, (said as ts.Identifier).text);
            if (el.initializer) {
                const init = el.initializer;
                part = this.reading(part, (x) => {
                    const plain = withNil(x.type, (x.type.nil ?? 0) & ~1);
                    return { e: 'select', cond: { e: 'isnil', which: 1, v: x, type: BOOL }, then: this.fit(init, this.expr(init), plain), otherwise: x.type.nil ? { e: 'as', v: x, type: plain } : x, type: plain };
                });
            }
            if (!ts.isIdentifier(el.name)) { out.push(...this.takeApart(el.name, part)); return; }
            // As TypeScript has it there: an element an array may lack is of its type all the same.
            const nil = (part.type.nil ?? 0) & this.types!.nilOf(this.types!.checker.getTypeAtLocation(el.name));
            if (nil !== (part.type.nil ?? 0)) part = { e: 'as', v: part, type: withNil(part.type, nil) };
            if (part.type.k === 'struct' || part.type.k === 'array') throw new NotInSubset(el, `a pattern's name cannot hold ${part.type.k === 'struct' ? 'an object held by value' : 'a typed array'}`);
            out.push(...this.bind(el.name, part, false));
        });
        return out;
    }

    /** Element `i` of `v`, a tuple or an array, as a pattern takes it. */
    private elementOf(node: ts.Node, v: Expr, i: number): Expr {
        if (v.type.k === 'list') {
            const at: Expr = { e: 'const', value: i, type: F64 };
            return v.type.elem.k === 'f64' && !v.type.elem.nil ? { e: 'lop', op: 'get', args: [v, at], type: withNil(F64, 1) } : heldElem(v, at);
        }
        if (!this.tupleOf(v.type)) throw new NotInSubset(node, `an array pattern of a ${typeName(v.type)}`);
        return this.partOf(node, v, String(i));
    }

    /** Field `name` of `v`, an object held either way. */
    private partOf(node: ts.Node, v: Expr, name: string): Expr {
        const def = v.type.k === 'obj' || v.type.k === 'struct' ? this.types!.structs.get(v.type.name) : undefined;
        if (def?.host) {
            if (!ts.isBindingElement(node)) throw new NotInSubset(node, 'a pattern over an object JS holds, assigned');
            if (node.initializer || !ts.isIdentifier(node.name)) throw new NotInSubset(node, 'a default, or a pattern in a pattern, over an object JS holds');
            return this.askHost(node.name, { op: 'get', name }, [{ e: 'needs', v, name, type: withNil(v.type, 0) }]);
        }
        if (def?.family?.some((m) => slotOf(m, name) !== name)) throw new NotInSubset(node, `a pattern over '${name}', which types used together have as something else each`);
        const type = def?.fields.find(([n]) => n === name)?.[1];
        if (!type) throw new NotInSubset(node, `'${name}' is not a field of ${def?.name ?? `a ${typeName(v.type)}`}`);
        if (v.type.k === 'obj') return { e: 'oop', op: 'get', args: [v], field: name, type };
        if (v.e !== 'read') throw new NotInSubset(node, 'a pattern over an object made there: name it first');
        const { place } = v;
        return { e: 'read', place: place.p === 'field' ? { ...place, path: [...place.path, name] } : { p: 'field', base: place, path: [name] }, type };
    }

    /** The shape of `t` where it is a tuple. */
    private tupleOf(t: EirType | null): StructDef | null {
        const def = t?.k === 'obj' ? this.types!.structs.get(t.name) : undefined;
        return def?.tuple ? def : null;
    }

    /** The tuple type `node` is of, as its shape, or null. */
    private tupleAt(node: ts.Expression): StructDef | null {
        return this.types && this.types.checker.isTupleType(this.kindAt(node)) ? this.tupleOf(this.types.of(this.kindAt(node))) : null;
    }

    /** The whole number `node` is known to be where it stands: `1`, or a constant that folds to one. */
    private indexAt(node: ts.Expression): number | null {
        const t = this.kindAt(node);
        return t.isNumberLiteral() && Number.isInteger(t.value) && t.value >= 0 ? t.value : null;
    }

    /** `x = 5`, a parameter with a default: taken as one that may be undefined, and given it at the body's start. */
    private defaulted(p: ts.ParameterDeclaration, name: string, init: ts.Expression): Local {
        const t = this.types!.of(this.types!.checker.getTypeAtLocation(p));
        if (!t || t.k === 'struct') throw new NotInSubset(p, `parameter '${name}' has a default of a type this layer does not take one of`);
        const given: Local = { id: this.next++, name: `%${name}`, type: withNil(t, (t.nil ?? 0) | 1) };
        this.locals.push(given);
        const read: Expr = { e: 'read', place: { p: 'local', id: given.id }, type: given.type };
        const value: Expr = {
            e: 'select', cond: { e: 'isnil', which: 1, v: read, type: BOOL },
            then: this.fit(init, this.expr(init), t), otherwise: { e: 'as', v: read, type: t }, type: t,
        };
        if (this.names) this.prelude.push(...this.bind(p.name as ts.Identifier, value, true, p));
        else this.prelude.push({ s: 'let', id: this.define(name, t).id, value });
        return given;
    }

    /**
     * `e` as a value of `want`, which TypeScript let it be: one that may be nothing given where that is allowed, a
     * bare `null` of the type wanted. Refused where they differ in more than that.
     */
    private fit(node: ts.Node, e: Expr, want: EirType, what = 'a value'): Expr {
        if (this.guarded && e.e !== 'nil' && !want.nil && want.k !== 'mix') {
            const from = e.e === 'as' && e.v.e !== 'nil' ? e.v : e;
            if (from.type.nil && sameType(withNil(from.type, 0), want)) return { e: 'needs', v: from, name: node.getText().slice(0, 40), type: want };
        }
        if (sameType(e.type, want)) return e;
        if (isHostType(withNil(e.type, 0)) !== isHostType(withNil(want, 0)) && e.e !== 'nil' && e.e !== 'select') throw new NotInSubset(node, isHostType(withNil(want, 0)) ? `${what} is a ${typeName(e.type)}, where JS holds the object` : `${what} is an object JS holds, where a ${typeName(want)} is wanted`);
        if (e.e !== 'nil' && !e.type.nil && this.fnOf(want) && this.fnOf(e.type) && !sameType(e.type, withNil(want, 0))) {
            return this.fit(node, this.adapted(node, e, withNil(want, 0) as EirType & { k: 'obj' }), want, what);
        }
        if (e.e === 'nil' && ((want.nil ?? 0) & e.which)) return { ...e, type: want };
        if (want.k === 'mix' && e.e !== 'nil' && !(e.type.nil && e.type.nil & ~(want.nil ?? 0))) {
            const from = e.type.k === 'mix' ? e.type.of : [withNil(e.type, 0)];
            if (e.type.k === 'mix' && e.type.open ? want.open : from.every((x) => holds(want, x))) return { e: 'mix', v: e, type: want };
            // One it holds as another of its kind: a function of fewer arguments.
            const like = e.type.k === 'mix' || e.type.nil ? undefined : want.of.find((y) => mixKind(y) === mixKind(e.type));
            if (like && this.fnOf(like)) return { e: 'mix', v: this.fit(node, e, like, what), type: want };
        }
        if (e.e === 'select' && !sameType(withNil(e.type, 0), withNil(want, 0))) return { ...e, then: this.fit(node, e.then, want, what), otherwise: this.fit(node, e.otherwise, want, what), type: want };
        if (!sameType(withNil(e.type, 0), withNil(want, 0))) throw new NotInSubset(node, `${what} is a ${typeName(want)}, not a ${typeName(e.type)}`);
        return { e: 'as', v: e, type: want };
    }

    /**
     * `node` lowered so that a read of nothing is told from NaN: an element of an array of numbers as one that may
     * be undefined. For what asks (`??`, `=== undefined`) or keeps it (a place that may hold undefined).
     */
    private nilExpr(node: ts.Expression): Expr {
        const e = this.expr(node);
        // Narrowed by TypeScript, it is still asked of what it was: an assignment narrows by the type of what was
        // given, and `xs[i]` is typed a number wherever it reads.
        if (e.e === 'needs') return e.v.e === 'pick' ? (e.v.v.type.nil ? e.v.v : e) : e.v.type.nil ? e.v : e;
        if ((e.e === 'as' || e.e === 'pick' || e.e === 'mix') && e.v.type.nil) return e.v.e === 'as' && e.v.v.type.nil ? e.v.v : e.v;
        return e.type.k === 'f64' && !e.type.nil && (e.e === 'index' || (e.e === 'lop' && (e.op === 'get' || e.op === 'pop')) || (e.e === 'bop' && e.op === 'get'))
            ? { ...e, type: withNil(e.type, 1) } : e;
    }

    /** `node` lowered for what writes it out: in a `precise` function, still knowing whether it is anything. */
    private asked(node: ts.Expression): Expr {
        return this.precise ? this.nilExpr(node) : this.expr(node);
    }

    /** `node`'s type but for undefined and null: which kind of thing it is. */
    private kindAt(node: ts.Expression): ts.Type {
        const { checker } = this.types!;
        const kind = checker.getNonNullableType(checker.getTypeAtLocation(node));
        if (!(kind.flags & ts.TypeFlags.Never)) return kind;
        // Narrowed to nothing where it stands (`let p: P | null = null; p?.x`): it is still declared one kind.
        const symbol = checker.getSymbolAtLocation(node);
        return symbol ? checker.getNonNullableType(checker.getTypeOfSymbol(symbol)) : kind;
    }

    /** `node` lowered for a place of type `want`, not yet made one. */
    private nilExprFor(node: ts.Expression, want: EirType, local = false): Expr {
        // A local that may be null holds undefined too where it is given it: what it holds is followed (ranges.ts), as
        // what a field or an element holds is not.
        return this.types && ((want.nil ?? 0) & 1 || (local && want.nil)) ? this.nilExpr(node) : this.expr(node);
    }

    /** `node` lowered for a place of type `want`. */
    private valueFor(node: ts.Expression, want: EirType, what?: string, local = false): Expr {
        return this.fit(node, this.nilExprFor(node, want, local), want, what);
    }

    /** `v` read as often as `body` reads what it is given: bound to a local unless it is one, or a constant. */
    private reading(v: Expr, body: (v: Expr) => Expr): Expr {
        if (v.e === 'const' || v.e === 'nil' || (v.e === 'read' && v.place.p === 'local')) return body(v);
        const local: Local = { id: this.next++, name: `%b${this.next}`, type: v.type };
        this.locals.push(local);
        const b = body({ e: 'read', place: { p: 'local', id: local.id }, type: v.type });
        return { e: 'bind', id: local.id, v, body: b, type: b.type };
    }

    /** The kinds `typeof` calls `word`, of those `t` may be; null is an object to it. */
    private kindsCalled(t: EirType, word: string): readonly MixKind[] {
        if (t.k === 'mix' && t.open && (word === 'function' || word === 'object')) return [word === 'function' ? 'fn' : 'ref'];
        return (t.k === 'mix' ? t.of : [withNil(t, 0)]).flatMap((x): MixKind[] => {
            const kind = mixKind(x);
            const called = x.k === 'f64' ? 'number' : x.k === 'bool' ? 'boolean' : x.k === 'string' ? 'string' : this.fnOf(x) ? 'function' : 'object';
            return kind && called === word ? [kind] : [];
        });
    }

    /** Whether `e` is one of `kinds`, or a nothing of `nil`. */
    private isOf(e: Expr, kinds: readonly MixKind[], nil: number, shape?: string): Expr {
        const no: Expr = { e: 'const', value: false, type: BOOL };
        const or = (l: Expr, r: Expr): Expr => (l === no ? r : r === no ? l : { e: 'logic', op: '||', l, r, type: BOOL });
        return this.reading(e, (v) => {
            const has = (v.type.nil ?? 0) & nil;
            const nothing: Expr = has ? { e: 'isnil', which: has as Nil, v, type: BOOL } : no;
            if (v.type.k === 'mix' && kinds[0] === 'ref') return or(nothing, { e: 'logic', op: '&&', l: { e: 'is', kinds, v, type: BOOL }, r: { e: 'not', v: { e: 'is', kinds: ['fn'], v, type: BOOL }, type: BOOL }, type: BOOL });
            if (v.type.k === 'mix') return or(nothing, kinds.length === 0 ? no : { e: 'is', kinds, v, ...(shape && v.type.open ? { shape } : {}), type: BOOL });
            // Of one type: it is that wherever it is something.
            if (kinds.length === 0) return nothing;
            const rest = (v.type.nil ?? 0) & ~nil;
            return rest ? or(nothing, { e: 'not', v: { e: 'isnil', which: 3, v, type: BOOL }, type: BOOL }) : { e: 'const', value: true, type: BOOL };
        });
    }

    /** `typeof x === 'number'`, or null where neither side is a typeof beside a word. */
    private typeTest(node: ts.BinaryExpression): Expr | null {
        const [a, b] = ts.isTypeOfExpression(node.left) ? [node.left, node.right] : ts.isTypeOfExpression(node.right) ? [node.right, node.left] : [];
        return a && b && ts.isStringLiteralLike(b) ? this.typeIs(a.expression, b.text) : null;
    }

    private typeIs(x: ts.Expression, word: string): Expr {
        const e = this.nilExpr(x);
        if (isHostType(withNil(e.type, 0))) return { e: 'strop', op: 'eq', args: [this.askHost(x, { op: 'typeof' }, [e], STRING), { e: 'text', value: word, type: STRING }], type: BOOL };
        return this.isOf(e, this.kindsCalled(e.type, word), word === 'undefined' ? 1 : word === 'object' ? 2 : 0);
    }

    /** `typeof x` for its word. */
    private typeWord(node: ts.TypeOfExpression): Expr {
        const words = ['number', 'boolean', 'string', 'function', 'object'];
        return this.reading(this.nilExpr(node.expression), (v) => {
            if (isHostType(withNil(v.type, 0))) return this.askHost(node.expression, { op: 'typeof' }, [v], STRING);
            const said = words.map((w) => [w, this.isOf(v, this.kindsCalled(v.type, w), w === 'object' ? 2 : 0)] as const).filter(([, is]) => !(is.e === 'const' && is.value === false));
            const text = (value: string): Expr => ({ e: 'text', value, type: STRING });
            return said.reduceRight<Expr>((rest, [w, is]) => (is.e === 'const' ? text(w) : { e: 'select', cond: is, then: text(w), otherwise: rest, type: STRING }), text('undefined'));
        });
    }

    /** `l === r` of values that may be of several types. */
    private equal(node: ts.Node, l: Expr, r: Expr): Expr {
        if (r.e === 'nil') return { e: 'isnil', which: r.which, v: l, type: BOOL };
        if (isHostType(withNil(l.type, 0)) !== isHostType(withNil(r.type, 0))) throw new NotInSubset(node, 'an object JS holds compared with one it does not');
        if (l.type.k === 'mix' || r.type.k === 'mix') {
            const both = mixOf([l.type, r.type]);
            if (!both) throw new NotInSubset(node, `a ${typeName(l.type)} compared with a ${typeName(r.type)}`);
            return { e: 'mop', op: 'eq', args: [this.fit(node, l, both), this.fit(node, r, both)], type: BOOL };
        }
        if (l.type.k !== r.type.k) throw new NotInSubset(node, `a ${typeName(l.type)} compared with a ${typeName(r.type)}`);
        switch (l.type.k) {
            case 'string': return { e: 'strop', op: 'eq', args: [l, r], type: BOOL };
            case 'f64': case 'bool': return l.type.nil || r.type.nil || l.type.k === 'bool' ? { e: 'nileq', l, r, type: BOOL } : { e: 'bin', op: '==', l, r, type: BOOL };
            case 'obj': return { e: 'oop', op: 'same', args: [l, r], field: '', type: BOOL };
            default: throw new NotInSubset(node, `a ${typeName(l.type)} compared`);
        }
    }

    /** `'r' in shape`: whether it is of one of the types that have the field. */
    private hasField(node: ts.BinaryExpression): Expr {
        const table = this.types!.of(this.kindAt(node.right));
        if (table?.k === 'map' && table.table) {
            // The key first, as JS takes it: held, where the table takes any reading.
            return this.reading(this.tableKey(node.left, { type: table } as Table), (key) => ({ e: 'cop', op: 'has', args: [this.tableOf(node.right)!, key], type: BOOL }));
        }
        if (this.hosted(node.right)) throw new NotInSubset(node, 'in, of an object JS holds');
        if (!ts.isStringLiteralLike(node.left)) throw new NotInSubset(node, 'in, of a name only known when it runs');
        const name = node.left.text;
        const o = this.expr(node.right);
        const def = o.type.k === 'obj' && !o.type.nil ? this.types!.structs.get(o.type.name)! : null;
        if (!def || def.cls || def.fn || def.tuple) throw new NotInSubset(node, `in, of a ${typeName(o.type)}`);
        const all = def.family ?? [{ fields: def.fields.map(([n]) => n), optional: def.optional ?? [], tags: {} }];
        if (all.some((m) => m.optional.includes(name))) throw new NotInSubset(node, `in, of a field that may be left out: compare it with undefined`);
        const has = all.flatMap((m, i) => (m.fields.includes(name) ? [i] : []));
        if (!def.family) return { e: 'seq', first: this.receiver(node.right, name), body: { e: 'const', value: has.length > 0, type: BOOL }, type: BOOL };
        return this.reading({ e: 'oop', op: 'get', args: [o], field: KIND, type: F64 }, (k) => (has.length === 0 ? { e: 'const', value: false, type: BOOL }
            : has.map((i): Expr => ({ e: 'bin', op: '==', l: k, r: { e: 'const', value: i, type: F64 }, type: BOOL })).reduce((l, r) => ({ e: 'logic', op: '||', l, r, type: BOOL }))));
    }

    /** `x instanceof C` of a class nothing extends: whether it is something, and of that class among several types. */
    private instanceTest(node: ts.BinaryExpression): Expr {
        if (this.hosted(node.left)) throw new NotInSubset(node, 'instanceof, of an object JS holds');
        const error = this.errorClass(node.right);
        if (error) {
            const e = this.nilExpr(node.left);
            const own = this.types!.errorType();
            if (!(e.type.k === 'mix' ? e.type.of : [withNil(e.type, 0)]).some((t) => sameType(t, own)) && !(e.type.k === 'mix' && e.type.open)) return this.isOf(e, [], 0);
            return this.reading(e, (v) => {
                const is = this.isOf(v, ['obj'], 0, own.name);
                // What JS threw that is no Error is held as one, of no class.
                const cls: Expr = { e: 'oop', op: 'get', args: [v.type.k === 'mix' ? { e: 'pick', v, type: own } : v.type.nil ? { e: 'as', v, type: own } : v], field: ERROR_CLASS, type: STRING };
                if (error === 'Error') return { e: 'logic', op: '&&', l: is, r: { e: 'strop', op: 'ne', args: [cls, { e: 'text', value: '', type: STRING }], type: BOOL }, type: BOOL };
                const one: Expr = v.type.k === 'mix' ? { e: 'pick', v, type: own } : v.type.nil ? { e: 'as', v, type: own } : v;
                return { e: 'logic', op: '&&', l: is, type: BOOL, r: { e: 'strop', op: 'eq', type: BOOL, args: [{ e: 'oop', op: 'get', args: [one], field: ERROR_CLASS, type: STRING }, { e: 'text', value: error, type: STRING }] } };
            });
        }
        const made = this.names!.maker(node.right);
        if (!made) throw new NotInSubset(node, 'instanceof something that is no class of the module');
        const self = this.types!.of(this.types!.checker.getTypeAtLocation(made.cls!));
        const tree = this.names!.treeOf(made.cls!);
        if (tree && self?.k === 'obj') {
            const { first, last } = this.names!.numbered(made.cls!);
            const num = (value: number): Expr => ({ e: 'const', value, type: F64 });
            return this.reading(this.nilExpr(node.left), (v) => {
                if (!(v.type.k === 'mix' ? holds(v.type, self) : sameType(withNil(v.type, 0), self))) return this.isOf(v, [], 0);
                const is = this.isOf(v, ['obj'], 0, self.name);
                if (tree.root !== 'Error' && first === 1 && last === tree.classes.length) return is;
                const one: Expr = v.type.k === 'mix' ? { e: 'pick', v, type: self } : v.type.nil ? { e: 'as', v, type: self } : v;
                return { e: 'logic', op: '&&', l: is, type: BOOL, r: this.reading({ e: 'oop', op: 'get', args: [one], field: KIND, type: F64 }, (k): Expr => ({
                    e: 'logic', op: '&&', type: BOOL, l: { e: 'bin', op: '>=', l: k, r: num(first), type: BOOL }, r: { e: 'bin', op: '<=', l: k, r: num(last), type: BOOL },
                })) };
            });
        }
        const e = this.nilExpr(node.left);
        const of = e.type.k === 'mix' ? e.type.of : [withNil(e.type, 0)];
        const is = self && (of.some((t) => sameType(t, self)) || (e.type.k === 'mix' && e.type.open));
        if (!is && of.some((t) => t.k === 'obj')) return this.isOf(e, [], 0);
        return this.isOf(e, is ? ['obj'] : [], 0, self?.k === 'obj' ? self.name : undefined);
    }

    /** The library's Error, or one of the classes JS has of it, that `node` names, or null. */
    private errorClass(node: ts.Expression): string | null {
        if (!this.names || !ts.isIdentifier(node) || !ERRORS.has(node.text) || this.tryLookup(node.text)) return null;
        return this.names.symbolOf(node)?.declarations?.some((d) => /[\\/]lib\.[^\\/]+\.d\.ts$/.test(d.getSourceFile().fileName)) ? node.text : null;
    }

    /** `new Error(message)`, or as JS also has it `Error(message)`. */
    private newError(node: ts.NewExpression | ts.CallExpression, cls: string): Expr {
        const [message, more] = node.arguments ?? [];
        if (more) throw new NotInSubset(more, 'an Error given more than its message');
        const text = (value: string): Expr => ({ e: 'text', value, type: STRING });
        const said: Expr = message ? shown(this.toText(message, this.asked(message))) : text('');
        const type = this.types!.errorType();
        return { e: 'object', fields: this.ungivenFields(type, new Map([[ERROR_CLASS, text(cls)], ['name', text(cls)], ['message', said]])), type };
    }

    /** An Error as JS writes one out: its name and its message, or whichever it has. */
    private errorText(e: Expr): Expr {
        return this.reading(e, (o) => {
            const field = (name: string): Expr => ({ e: 'oop', op: 'get', args: [o], field: name, type: STRING });
            const none = (s: Expr): Expr => ({ e: 'strop', op: 'eq', args: [s, { e: 'text', value: '', type: STRING }], type: BOOL });
            const join = (l: Expr, r: Expr): Expr => ({ e: 'strop', op: 'concat', args: [l, r], type: STRING });
            const both = join(join(field('name'), { e: 'text', value: ': ', type: STRING }), field('message'));
            return { e: 'select', cond: none(field('message')), then: field('name'), type: STRING, otherwise: { e: 'select', cond: none(field('name')), then: field('message'), otherwise: both, type: STRING } };
        });
    }

    /** `Array.isArray(x)`, or null for another call. */
    private arrayTest(node: ts.CallExpression): Expr | null {
        const callee = node.expression;
        if (!this.names || !ts.isPropertyAccessExpression(callee) || callee.name.text !== 'isArray' || !ts.isIdentifier(callee.expression)
            || callee.expression.text !== 'Array' || this.tryLookup('Array') || node.arguments.length !== 1) return null;
        const e = this.nilExpr(node.arguments[0]!);
        if (isHostType(withNil(e.type, 0))) return this.askHost(node.arguments[0]!, { op: 'isArray' }, [e], BOOL);
        if (e.type.k === 'mix' && e.type.open) return this.isOf(e, ['list', 'olist', 'slist', 'alist', 'tuple'], 0);
        const kinds = (e.type.k === 'mix' ? e.type.of : [withNil(e.type, 0)]).filter((t) => t.k === 'list' || this.tupleOf(t)).map((t) => mixKind(t)!);
        return this.isOf(e, kinds, 0);
    }

    /** `x.length`, or `x[i]`, of one that is an array, a typed array or a string, whichever it is; null where some of them has none. */
    private ofEach(e: Expr, read: (v: Expr) => Expr | null): Expr | null {
        if (e.type.k !== 'mix' || e.type.nil || e.type.open) return null;
        const { of } = e.type;
        return this.reading(e, (v) => {
            const each = of.map((t) => [mixKind(t)!, read({ e: 'pick', v, type: t })] as const);
            const first = each[0]![1];
            if (!first || each.some(([, x]) => !x || !sameType(x.type, first.type))) throw new NotInSubset(ts.factory.createEmptyStatement(), 'a member of only some of several types');
            return each.reduceRight<Expr | null>((rest, [kind, x]) => (rest ? { e: 'select', cond: { e: 'is', kinds: [kind], v, type: BOOL }, then: x!, otherwise: rest, type: first.type } : x), null)!;
        });
    }

    private lengthOf(v: Expr): Expr | null {
        if (v.type.k === 'list') return { e: 'lop', op: 'length', args: [v], type: F64 };
        if (v.type.k === 'buf') return { e: 'bop', op: 'length', args: [v], type: F64 };
        return v.type.k === 'string' ? { e: 'strop', op: 'length', args: [v], type: F64 } : null;
    }

    private elementAt(v: Expr, i: Expr): Expr | null {
        if (v.type.k === 'list') return this.element({ e: 'lop', op: 'get', args: [v, i], type: v.type.elem });
        return v.type.k === 'buf' ? this.element({ e: 'bop', op: 'get', args: [v, i], type: F64 }) : null;
    }

    /** `switch (x)`: each case's test in turn, each run on to where it leaves. */
    private switchStmt(node: ts.SwitchStatement): Stmt[] {
        const { clauses } = node.caseBlock;
        return this.scoped(() => {
            const pre: Stmt[] = [];
            const typed = ts.isTypeOfExpression(node.expression) ? node.expression : null;
            const x = typed ? null : this.once(this.expr(node.expression), pre);
            const test = (c: ts.CaseClause): Expr => {
                if (typed && ts.isStringLiteralLike(c.expression)) return this.typeIs(typed.expression, c.expression.text);
                return this.equal(c, x ?? this.expr(node.expression), this.expr(c.expression));
            };
            const inner = clauses.some((c) => c.statements.some((s) => breaksSwitch(s, true)));
            const id = this.next++;
            this.exits.push({ kind: 'switch', label: this.labelOf(node), leave: id });
            /** What runs from clause `i` on, to the first that leaves. */
            const from = (i: number): Stmt[] => {
                const out: Stmt[] = [];
                for (let k = i; k < clauses.length; k++) {
                    let list = clauses[k]!.statements as readonly ts.Statement[];
                    if (list.length === 1 && ts.isBlock(list[0]!)) list = list[0].statements;
                    const last = list[list.length - 1];
                    const ends = last !== undefined && ts.isBreakStatement(last) && !last.label;
                    out.push(...this.scoped(() => this.block(ends ? list.slice(0, -1) : list)));
                    if (ends || (last && leaves(last))) return out;
                }
                return out;
            };
            const whole = clauses.findIndex(ts.isDefaultClause);
            // Every value its type has is a case: the last is for whatever is left, as TypeScript takes it.
            const covered = whole < 0 && this.coversAll(node);
            let rest: Stmt[] = whole >= 0 ? from(whole) : [];
            const cases = clauses.map((c, i) => [c, i] as const).filter(([c]) => ts.isCaseClause(c)) as unknown as (readonly [ts.CaseClause, number])[];
            const groups: { tests: ts.CaseClause[]; at: number }[] = [];
            for (const [c, i] of cases) {
                const last = groups[groups.length - 1];
                // Cases with nothing between them are one.
                if (last && last.at === i - 1 && clauses[i - 1]!.statements.length === 0) { last.tests.push(c); last.at = i; } else groups.push({ tests: [c], at: i });
            }
            const lowered = groups.map((g) => ({ test: g.tests.map(test).reduce((l, r) => ({ e: 'logic', op: '||', l, r, type: BOOL })), body: from(g.at) }));
            if (covered && lowered.length > 0) rest = lowered.pop()!.body;
            for (const g of lowered.reverse()) rest = [{ s: 'if', cond: g.test, then: g.body, otherwise: rest }];
            this.exits.pop();
            // A break among a case's statements leaves it.
            return inner ? [...pre, { s: 'block', id, body: rest }] : [...pre, ...rest];
        });
    }

    /** Whether each value the type of what is switched on may be is a case. */
    private coversAll(node: ts.SwitchStatement): boolean {
        const { checker } = this.types!;
        const t = checker.getTypeAtLocation(node.expression);
        const all = t.isUnion() ? t.types : [t];
        const cases = node.caseBlock.clauses.flatMap((c) => (ts.isCaseClause(c) ? [checker.getTypeAtLocation(c.expression)] : []));
        return all.every((x) => (x.flags & (ts.TypeFlags.Literal | ts.TypeFlags.EnumLiteral)) !== 0 && cases.some((c) => checker.isTypeAssignableTo(x, c)));
    }

    /** Whether `e` is JS's truth: not undefined, null, false, 0, NaN or the empty string. */
    private truth(e: Expr): Expr {
        const t = e.type;
        if (t.k === 'bool' && !t.nil) return e;
        if (t.k === 'bool') return { e: 'as', v: e, type: BOOL };
        const held = (v: Expr): Expr => ({ e: 'not', v: { e: 'isnil', which: 3, v, type: BOOL }, type: BOOL });
        if (t.k === 'f64') {
            return this.reading(t.nil ? { e: 'as', v: e, type: F64 } : e, (v) => ({
                // Neither for a zero, and neither for NaN.
                e: 'logic', op: '||', l: { e: 'bin', op: '<', l: v, r: { e: 'const', value: 0, type: F64 }, type: BOOL }, r: { e: 'bin', op: '>', l: v, r: { e: 'const', value: 0, type: F64 }, type: BOOL }, type: BOOL,
            }));
        }
        if (t.k === 'string') {
            return this.reading(e, (v) => ({
                e: 'logic', op: '&&', l: held(v),
                r: { e: 'bin', op: '!=', l: { e: 'strop', op: 'length', args: [t.nil ? { e: 'as', v, type: STRING } : v], type: F64 }, r: { e: 'const', value: 0, type: F64 }, type: BOOL }, type: BOOL,
            }));
        }
        if (t.k === 'mix') return { e: 'mop', op: 'truth', args: [e], type: BOOL };
        return t.k === 'obj' || t.k === 'list' || t.k === 'set' || t.k === 'map' || t.k === 'buf' ? held(e) : e;
    }

    /** `node` where only its truth is asked: `&&`, `||` and `!` of whatever their sides are. */
    private cond(node: ts.Expression): Expr {
        while (ts.isParenthesizedExpression(node)) node = node.expression;
        if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
            return { e: 'not', v: this.cond(node.operand), type: BOOL };
        }
        if (ts.isBinaryExpression(node)) {
            const op = LOGIC_OPS.get(node.operatorToken.kind);
            if (op) return { e: 'logic', op, l: this.cond(node.left), r: this.cond(node.right), type: BOOL };
        }
        return this.truth(this.types ? this.nilExpr(node) : this.expr(node));
    }

    /** `a ?? b`: `a` unless it is nothing, taken once. */
    private coalesce(node: ts.BinaryExpression): Expr {
        const l = this.nilExpr(node.left);
        let right = node.right;
        while (ts.isParenthesizedExpression(right)) right = right.expression;
        // `xs ?? []`: an array of what the other is.
        const none = l.type.k === 'list' && ts.isArrayLiteralExpression(right) && right.elements.length === 0;
        const r: Expr = none ? { e: 'lop', op: 'make', args: [], type: withNil(l.type, 0) } : this.expr(node.right);
        if (l.type.k !== 'mix') return this.choose(node, l, r, (v) => ({ e: 'isnil', which: 3, v, type: BOOL }), 0);
        // One of several types is, where it is something, the one TypeScript knows it to be there.
        return this.reading(l, (v) => {
            const some = this.something(node.left, v);
            const one = withNil(some.type, 0);
            const plain = r.e === 'nil' || sameType(one, withNil(r.type, 0)) ? one : mixOf([one, withNil(r.type, 0)]);
            if (!plain) throw new NotInSubset(node, `a ${typeName(one)} or a ${typeName(r.type)}: a value of two kinds`);
            const type = withNil(plain, r.e === 'nil' ? r.which : r.type.nil ?? 0);
            return { e: 'select', cond: { e: 'isnil', which: 3, v, type: BOOL }, then: this.fit(node, r, type), otherwise: this.fit(node, some, type), type };
        });
    }

    /**
     * `l` or `r`, by a test of `l`, which is taken once: `r` where the test holds. `keeps` is what of nothing `l`
     * may still be where it does not.
     */
    private choose(node: ts.Node, l: Expr, r: Expr, test: (v: Expr) => Expr, keeps: number, swap = false): Expr {
        if (l.e === 'nil') return swap ? l : r;
        let plain = withNil(l.type, 0);
        if (r.e !== 'nil' && !sameType(plain, withNil(r.type, 0))) plain = mixOf([plain, withNil(r.type, 0)]) ?? plain;
        if (r.e !== 'nil' && plain.k !== 'mix' && !sameType(plain, withNil(r.type, 0))) throw new NotInSubset(node, `a ${typeName(l.type)} or a ${typeName(r.type)}: a value of two kinds`);
        const type = withNil(plain, ((l.type.nil ?? 0) & keeps) | (r.e === 'nil' ? r.which : r.type.nil ?? 0));
        return this.reading(l, (v) => {
            const some: Expr = type.k === 'mix' && !sameType(withNil(v.type, 0), withNil(type, 0)) ? { e: 'mix', v, type: withNil(type, (type.nil ?? 0) | (v.type.nil ?? 0)) } : v;
            const kept: Expr = sameType(some.type, type) ? some : { e: 'as', v: some, type };
            const other = this.fit(node, r, type);
            return { e: 'select', cond: test(v), then: swap ? kept : other, otherwise: swap ? other : kept, type };
        });
    }

    /** `==` or `!=`, to which null and undefined are one. */
    private loose(node: ts.BinaryExpression): boolean {
        return node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken || node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken;
    }

    /** What stands for a node while an optional chain through it is lowered: what `a` gave, known to be something. */
    private readonly standing = new Map<ts.Node, Expr>();
    /** The `?.` already tested. */
    private readonly tested = new Set<ts.Node>();

    /** The innermost `?.` in the chain `node` ends whose left side is not yet tested, or null. */
    private question(node: ts.Expression): (ts.PropertyAccessExpression | ts.ElementAccessExpression | ts.CallExpression) | null {
        let at: ts.PropertyAccessExpression | ts.ElementAccessExpression | ts.CallExpression | null = null;
        for (let n: ts.Expression = node; ; n = n.expression) {
            if (!ts.isPropertyAccessExpression(n) && !ts.isElementAccessExpression(n) && !ts.isCallExpression(n) && !ts.isNonNullExpression(n)) return at;
            if (this.standing.has(n)) return at;
            if (!ts.isNonNullExpression(n) && n.questionDotToken && !this.tested.has(n)) at = n;
        }
    }

    /** `a?.b.c`: undefined where `a` is nothing, and nothing after it evaluated; else the chain on what `a` gave. */
    private chain(node: ts.Expression, q: ts.PropertyAccessExpression | ts.ElementAccessExpression | ts.CallExpression): Expr {
        const base = this.nilExpr(q.expression);
        return this.reading(base, (v) => {
            this.standing.set(q.expression, this.something(q.expression, v));
            this.tested.add(q);
            const rest = this.nilExpr(node);
            this.standing.delete(q.expression);
            this.tested.delete(q);
            if (rest.type.k === 'void') throw new NotInSubset(node, 'a call through ?. for what it does is a statement of its own');
            const type = withNil(rest.type, (rest.type.nil ?? 0) | 1);
            return { e: 'select', cond: { e: 'isnil', which: 3, v, type: BOOL }, then: { e: 'nil', which: 1, type }, otherwise: this.fit(node, rest, type), type };
        });
    }

    /**
     * `e`, read at `node`, as TypeScript knows it there: narrowed by a test, or by `!`, to something. Only a type:
     * where the program was wrong a field of nothing still throws, and a number is what JS's arithmetic makes of it.
     */
    private narrowed(node: ts.Expression, e: Expr): Expr {
        if ((!e.type.nil && e.type.k !== 'mix') || !this.types || e.e === 'nil') return e;
        // TypeScript takes an element to be there, so `xs[i] ?? 'none'` to be of the array's type alone.
        let made: ts.Expression = node;
        while (ts.isParenthesizedExpression(made)) made = made.expression;
        if (e.type.k === 'mix' && ts.isBinaryExpression(made) && made.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) return e;
        const said = this.types.checker.getTypeAtLocation(node);
        // Of a type that says nothing of it, it may be either still.
        const nil = (e.type.nil ?? 0) & (said.flags & (ts.TypeFlags.Unknown | ts.TypeFlags.Any) ? 3 : this.types.nilOf(said));
        const plain: Expr = nil === (e.type.nil ?? 0) ? e : { e: 'as', v: e, type: withNil(e.type, nil) };
        if (plain.type.k !== 'mix') {
            // An array read for a member says there which it was (`member`); given to a place, it must be one.
            let at: ts.Node = node;
            while (ts.isParenthesizedExpression(at.parent) || ts.isNonNullExpression(at.parent)) at = at.parent;
            const member = (ts.isPropertyAccessExpression(at.parent) || ts.isElementAccessExpression(at.parent)) && at.parent.expression === at;
            return !nil && plain !== e && !member && ['list', 'buf', 'set', 'map'].includes(plain.type.k) ? this.trusted(node, e) : plain;
        }
        return this.among(node, plain, said, nil);
    }

    /** `v`, what `node` gave, where it is known not to be nothing. */
    private something(node: ts.Expression, v: Expr): Expr {
        const plain: Expr = v.type.nil ? { e: 'as', v, type: withNil(v.type, 0) } : v;
        const { checker } = this.types!;
        return plain.type.k === 'mix' ? this.among(node, plain, checker.getNonNullableType(checker.getTypeAtLocation(node)), 0) : plain;
    }

    /** `x as T` of one of any type, or null for any other: a number, a boolean or a string by TypeScript's word, and anything held by reference where it is one. */
    private saidToBe(node: ts.AsExpression | ts.TypeAssertion, known: EirType): Expr | null {
        let x: ts.Expression = node.expression;
        while (ts.isParenthesizedExpression(x)) x = x.expression;
        const from = this.types!.of(this.types!.checker.getTypeAtLocation(x));
        if (from?.k !== 'mix' || !from.open || (known.k === 'mix' && known.open)) return null;
        // `x as unknown as T` of what is a T.
        const v = this.nilExpr(x);
        if (v.type.k === 'mix' && !v.type.open && !known.nil && holds(v.type, known)) return this.trusted(node, { e: 'pick', v, type: known });
        if (v.type.k !== 'mix' || !v.type.open) return this.fit(node, v, known);
        if (v.e === 'mix' && sameType(v.v.type, known)) return v.v;
        if (known.k === 'mix') {
            if (known.of.some((t) => isRef(t) && t.k !== 'string')) throw new NotInSubset(node, `an unknown said to be a ${typeName(known)}: test which it is`);
            return { e: 'mix', v, type: known };
        }
        if (known.k === 'struct' || known.k === 'array') throw new NotInSubset(node, `an unknown said to be a ${typeName(known)}`);
        const as: Expr = { e: 'pick', v, type: known };
        return known.nil ? as : this.trusted(node, as);
    }

    /** Whether `node` is an object JS holds: of a type this layer cannot hold, or got of such an object. */
    private hosted(node: ts.Expression): boolean {
        if (!this.names) return false;
        const stands = this.standing.get(node);
        if (stands) return isHostType(stands.type);
        if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return this.hosted(node.expression);
        if (ts.isConditionalExpression(node)) return this.hosted(node.whenTrue) || this.hosted(node.whenFalse);
        if (ts.isBinaryExpression(node)) {
            const op = node.operatorToken.kind;
            return (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.AmpersandAmpersandToken) && this.hosted(node.right);
        }
        if (ts.isIdentifier(node)) {
            const local = this.tryLookup(node.text);
            if (local) return isHostType(this.cells.get(local.id) ?? local.type);
            return this.hostName(node) !== null;
        }
        const from = ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) ? node.expression
            : ts.isCallExpression(node) ? ts.isPropertyAccessExpression(node.expression) || ts.isElementAccessExpression(node.expression) ? node.expression.expression : node.expression : null;
        if (from && this.hosted(from)) return isHostType(this.hostType(node));
        return ts.isCallExpression(node) && this.types!.inHost(this.types!.checker.getTypeAtLocation(node));
    }

    /** What JS holds that `node`, no local's, names: a variable the module exports, or one of the host's own. */
    private hostName(node: ts.Identifier): HostCall | null {
        const symbol = this.names!.symbolOf(node);
        const v = this.names!.variable(node);
        const said = this.types!.checker.getTypeAtLocation(node);
        if (v) return this.types!.inHost(said) ? { op: 'module', name: v.name } : null;
        const own = symbol?.declarations?.some((d) => ts.isVariableDeclaration(d) && /[\\/]lib\.dom[^\\/]*\.d\.ts$/.test(d.getSourceFile().fileName)) ?? false;
        return own && this.types!.inHost(said) ? { op: 'global', name: node.text } : null;
    }

    /** What is held of what JS answers at `node`: a number, a boolean or a string, or an object it goes on holding. */
    private hostType(node: ts.Expression): EirType | null {
        const { checker } = this.types!;
        const t = checker.getTypeAtLocation(node);
        if (t.flags & (ts.TypeFlags.Void | ts.TypeFlags.Undefined | ts.TypeFlags.Never)) return VOID;
        if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return null;
        const of = this.types!.of(t);
        if (of && crossesToHost(of)) return of;
        const some = checker.getNonNullableType(t);
        const object = (x: ts.Type): boolean => (x.flags & ts.TypeFlags.Object) !== 0 || (x.isUnionOrIntersection() && x.types.every(object));
        return object(some) ? withNil(HOST, this.types!.nilOf(t)) : null;
    }

    /** `call` of JS with `args`, answered at `node`. */
    private askHost(node: ts.Expression, call: HostCall, args: readonly Expr[], ret: EirType | null = this.hostType(node)): Expr {
        if (!ret) throw new NotInSubset(node, `JS answers a value this layer cannot hold to its type: ${this.types!.checker.typeToString(this.types!.checker.getTypeAtLocation(node)).slice(0, 60)}`);
        for (const a of args) if (!crossesToHost(a.type)) throw new NotInSubset(node, `a ${typeName(a.type)} handed to JS`);
        // What it throws is caught as an Error.
        this.types!.errorType();
        const f = hostFn(call, args.map((a) => a.type), ret);
        if (!this.closures!.has(f.name)) this.closures!.add(f, this.title);
        return { e: 'call', target: { k: 'fn', name: f.name }, args: [...args], type: ret };
    }

    /** `node`, given to JS: nothing is still told from NaN. */
    private hostArg(node: ts.Expression): Expr {
        if (ts.isSpreadElement(node)) throw new NotInSubset(node, 'a spread handed to JS');
        const e = this.nilExpr(node);
        return e.e === 'nil' ? { e: 'nil', which: e.which, type: withNil(F64, e.which) } : e;
    }

    /** What JS does where `node` asks something of an object it holds, or names one; null for any other. */
    private hostExpr(node: ts.Expression): Expr | null {
        if (!this.names) return null;
        if (ts.isIdentifier(node)) {
            if (this.tryLookup(node.text) || node.text === 'undefined') return null;
            const name = this.hostName(node);
            if (!name) return null;
            const v = this.names.variable(node);
            if (v && !v.exported) throw new NotInSubset(node, `'${v.name}' is a module variable JS holds, and nothing exports`);
            return this.askHost(node, name, []);
        }
        if (ts.isPropertyAccessExpression(node) && this.hosted(node.expression)) {
            if (ts.isPrivateIdentifier(node.name)) throw new NotInSubset(node, 'a private name of an object JS holds');
            return this.askHost(node, { op: 'get', name: node.name.text }, [this.receiver(node.expression, node.name.text)]);
        }
        if (ts.isElementAccessExpression(node) && this.hosted(node.expression)) {
            const ret = this.hostType(node);
            // One past the end, or a key there is not, is undefined whatever the type says.
            return this.reading(this.receiver(node.expression, 'an element'), (o) => this.askHost(node, { op: 'get' }, [o, this.hostArg(node.argumentExpression)], ret && ret.k !== 'void' ? withNil(ret, (ret.nil ?? 0) | 1) : ret));
        }
        if (ts.isCallExpression(node)) {
            let callee: ts.Expression = node.expression;
            while (ts.isParenthesizedExpression(callee) || ts.isNonNullExpression(callee)) callee = callee.expression;
            if (callee.kind === ts.SyntaxKind.SuperKeyword) return null;
            const ret = this.hostType(node);
            if (ts.isPropertyAccessExpression(callee) && !this.standing.has(callee) && this.hosted(callee.expression)) {
                if (ts.isPrivateIdentifier(callee.name)) throw new NotInSubset(node, 'a private name of an object JS holds');
                const on = this.receiver(callee.expression, callee.name.text);
                return this.askHost(node, { op: 'call', name: callee.name.text }, [on, ...node.arguments.map((a) => this.hostArg(a))], ret);
            }
            if (ts.isElementAccessExpression(callee) && this.hosted(callee.expression)) throw new NotInSubset(node, 'a method of an object JS holds, by a name known when it runs');
            if (this.standing.has(callee) && ts.isPropertyAccessExpression(callee) && isHostType(this.standing.get(callee)!.type)) throw new NotInSubset(node, 'a method JS may lack, called where it has it');
            if (this.hosted(callee)) return this.askHost(node, { op: 'apply' }, [this.receiver(callee, 'a call'), ...node.arguments.map((a) => this.hostArg(a))], ret);
        }
        return null;
    }

    /** `o.x = v`, `o[k] += v`, `o.x++` of an object JS holds; null for any other. */
    private hostWrite(node: ts.Expression): Stmt[] | null {
        const unary = (ts.isPostfixUnaryExpression(node) || ts.isPrefixUnaryExpression(node)) && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken);
        let target = unary ? (node as ts.PrefixUnaryExpression).operand as ts.Expression : ts.isBinaryExpression(node) ? node.left : null;
        while (target && (ts.isParenthesizedExpression(target) || ts.isNonNullExpression(target))) target = target.expression;
        if (!this.names || !target || !(ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) || !this.hosted(target.expression)) return null;
        const pre: Stmt[] = [];
        const field = ts.isPropertyAccessExpression(target) ? target.name : null;
        if (field && ts.isPrivateIdentifier(field)) throw new NotInSubset(node, 'a private name of an object JS holds');
        const said = field ? { name: field.text } : {};
        const o = this.once(this.receiver(target.expression, field?.text ?? 'an element'), pre);
        const at = [o, ...(field ? [] : [this.once(this.hostArg((target as ts.ElementAccessExpression).argumentExpression), pre)])];
        const plain = ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken;
        let value: Expr;
        if (plain) value = this.hostArg((node as ts.BinaryExpression).right);
        else {
            const now = this.askHost(target, { op: 'get', ...said }, at);
            if (now.type.k === 'string' && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken) value = this.joined(now, node.right);
            else if (now.type.k === 'f64' && !now.type.nil) value = this.writtenValue(node, unary, now, 'a field');
            else throw new NotInSubset(node, `a ${typeName(now.type)} JS holds, only assigned`);
        }
        return [...pre, { s: 'do', value: this.askHost(target, { op: 'set', ...said }, [...at, value], VOID) }];
    }

    /** `plain`, one of several types, as the fewer or the one TypeScript says it is. */
    private among(node: ts.Expression, plain: Expr, said: ts.Type, nil: number): Expr {
        const to = this.types!.of(said);
        if (plain.type.k !== 'mix') return plain;
        if (!to || sameType(withNil(to, 0), withNil(plain.type, 0))) return plain;
        // Said to be of any type, it is still one of those it was known to be of.
        if (to.k === 'mix') return !to.open && to.of.every((x) => holds(plain.type as EirType & { k: 'mix' }, x) && (!isRef(x) || x.k === 'string' || !(plain.type as { open?: true }).open)) ? { e: 'mix', v: plain, type: withNil(to, nil) } : plain;
        return holds(plain.type, withNil(to, 0)) && !nil ? this.trusted(node, { e: 'pick', v: plain, type: withNil(to, 0) }) : plain;
    }

    /**
     * `e`, held by reference and only of its type if TypeScript is right about it: a call since the test may have put
     * another there. Reading a member of that is JS's TypeError at the latest, and here at once.
     */
    private trusted(node: ts.Expression, e: Expr): Expr {
        // One of several types says itself that it is undefined.
        if (!isRef(e.type) || e.type.k === 'mix') return e;
        let at: ts.Node = node;
        while (ts.isParenthesizedExpression(at.parent) || ts.isNonNullExpression(at.parent)) at = at.parent;
        const read = at.parent;
        return { e: 'needs', v: e, name: ts.isPropertyAccessExpression(read) && read.expression === at ? read.name.text : node.getText().slice(0, 40), type: withNil(e.type, 0) };
    }

    /** The constant a dotted path names, or null when the root is not one. */
    private constAt(root: string, path: readonly string[]): ConstValue | null {
        let cur = this.consts.get(root);
        if (cur === undefined) return null;
        for (const key of path) {
            if (cur === null || typeof cur !== 'object') return null;
            cur = (cur as Record<string, ConstValue>)[key];
            if (cur === undefined) return null;
        }
        return cur;
    }

    private compName(binding: string): string {
        return this.bindings.get(binding) ?? binding;
    }

    private define(name: string, type: EirType): Local {
        const l: Local = { id: this.next++, name, type };
        this.locals.push(l);
        this.scopes[this.scopes.length - 1]!.set(name, l);
        return l;
    }

    /** `const a = <a typed array held>`: its elements and length taken once, which its reads and writes go through. */
    private view(held: Local): Stmt {
        const type: EirType = { k: 'array', elem: (held.type as { elem: ArrayElem }).elem };
        const view: Local = { id: this.next++, name: `%${held.name}`, type };
        this.locals.push(view);
        this.viewOf.set(held.id, view);
        return { s: 'let', id: view.id, value: { e: 'view', v: { e: 'read', place: { p: 'local', id: held.id }, type: held.type }, type } };
    }

    private readonly viewOf = new Map<number, Local>();

    /** The local a name binds to, or null — for a caller that wants to ask, not throw. */
    private tryLookup(name: string): Local | null {
        for (let i = this.scopes.length - 1; i >= 0; i--) {
            const l = this.scopes[i]!.get(name);
            if (l) return l;
        }
        return this.fromAround(name);
    }

    private lookup(node: ts.Node, name: string): Local {
        for (let i = this.scopes.length - 1; i >= 0; i--) {
            const l = this.scopes[i]!.get(name);
            if (l && this.refusedLocals.has(l.id)) {
                throw new NotInSubset(node, `'${name}' is a parameter already refused`, 'pending', true);
            }
            if (l) return l;
        }
        const around = this.fromAround(name);
        if (around) return around;
        // Some of these are heap values (an array, a class) and some are not —
        // a numeric enum member is a compile-time constant nobody folds yet. The
        // default stands: claiming it cannot be done needs a reason.
        throw new NotInSubset(node, `'${name}' is not a value this system declared`);
    }

    private scoped<T>(fn: () => T): T {
        this.scopes.push(new Map());
        try { return fn(); } finally { this.scopes.pop(); }
    }

    /** `[Query(Mut(Transform), Mover), Res(Time)]` -> one param type each. */
    private paramTypes(node: ts.Expression): EirType[] {
        if (!ts.isArrayLiteralExpression(node)) {
            throw new NotInSubset(node, "defineSystem's parameter list must be an array literal");
        }
        return node.elements.map((el) => {
            if (!this.collected) return this.paramType(el);
            try {
                return this.paramType(el);
            } catch (e) {
                if (!(e instanceof NotInSubset)) throw e;
                this.collected.push({ node: e.node, message: e.message, kind: e.kind });
                return REFUSED_PARAM;
            }
        });
    }

    private paramType(el: ts.Expression): EirType {
        // `Query(...).without(X)`: rows that lack X. The host matches them, so it is part of the query, not code.
        if (ts.isCallExpression(el) && ts.isPropertyAccessExpression(el.expression)
            && ts.isCallExpression(el.expression.expression)) {
            const filter = el.expression.name.text;
            if (filter === 'without') {
                const inner = this.paramType(el.expression.expression);
                if (inner.k !== 'query') throw new NotInSubset(el, '.without() filters a Query(...)');
                const names = el.arguments.map((a) => {
                    if (!ts.isIdentifier(a)) throw new NotInSubset(a, '.without() names components by their bindings');
                    const name = this.compName(a.text);
                    if (!this.comps.has(name) || this.events.has(name)) {
                        throw new NotInSubset(a, `no declared shape for component '${name}'`);
                    }
                    return name;
                });
                return { ...inner, without: [...(inner.without ?? []), ...names] };
            }
            let root: ts.Expression = el.expression.expression;
            while (ts.isCallExpression(root) && ts.isPropertyAccessExpression(root.expression)) root = root.expression.expression;
            if (ts.isCallExpression(root) && ts.isIdentifier(root.expression) && root.expression.text === 'Query') {
                const refusal = new NotInSubset(el, `query filter .${filter}() is not lowered yet`);
                if (!this.collected) throw refusal;
                this.collected.push({ node: el, message: refusal.message, kind: refusal.kind });
                return this.paramType(el.expression.expression);
            }
        }
        {
            if (!ts.isCallExpression(el) || !ts.isIdentifier(el.expression)) {
                throw new NotInSubset(el, 'each parameter must be Query(...) or Res(...)');
            }
            const kind = el.expression.text;
            if (kind === 'Res' || kind === 'ResMut') {
                const arg = el.arguments[0];
                if (!arg || !ts.isIdentifier(arg)) throw new NotInSubset(el, `${kind}(...) needs a named resource`);
                return { k: 'res', name: this.compName(arg.text), mut: kind === 'ResMut' } as EirType;
            }
            if (kind === 'EventWriter' || kind === 'EventReader') {
                const arg = el.arguments[0];
                if (!arg || !ts.isIdentifier(arg)) throw new NotInSubset(el, `${kind}(...) needs a named event`);
                const name = this.eventName(arg.text);
                if (!name) {
                    throw new NotInSubset(el, `'${arg.text}' is not an event this program declares`);
                }
                if (this.unpayloaded.has(name)) {
                    throw new NotInSubset(el, `'${name}' is declared without a payload value, so nothing`
                        + ' at run time can say which field a compiled system read. Give defineEvent a'
                        + ` default: defineEvent<...>('${name}', { ... })`, 'permanent');
                }
                return kind === 'EventWriter'
                    ? { k: 'channel', name, channel: 'event' } as EirType
                    : { k: 'events', name } as EirType;
            }
            if (kind === 'Commands') {
                if (el.arguments.length !== 0) throw new NotInSubset(el, 'Commands() takes no arguments');
                return { k: 'channel', name: 'Commands', channel: 'commands' } as EirType;
            }
            if (kind !== 'Query') {
                // GetWorld hands over the whole World — arbitrary access, the one
                // thing a closed contract cannot have. The rest are parameters
                // nobody has lowered yet.
                throw new NotInSubset(el, `'${kind}' is not a parameter intrinsic`,
                    kind === 'GetWorld' ? 'permanent' : 'pending');
            }
            const args: QueryArg[] = el.arguments.map((a) => this.queryArg(a));
            return { k: 'query', args } as EirType;
        }
    }

    /**
     * A query names only components whose shape is known, even one the body never reads: the runtime checks
     * every queried component's fields against the module, and a shape left out on this side refuses the
     * whole module there (a string field, or a component the SDK declares).
     */
    private queryArg(node: ts.Expression): QueryArg {
        let arg: QueryArg;
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
            if (node.expression.text !== 'Mut') {
                throw new NotInSubset(node, `'${node.expression.text}(...)' is not a query argument this subset lowers`);
            }
            const inner = node.arguments[0];
            if (!inner || !ts.isIdentifier(inner)) throw new NotInSubset(node, 'Mut(...) needs a named component');
            arg = { comp: this.compName(inner.text), mut: true };
        } else {
            if (!ts.isIdentifier(node)) throw new NotInSubset(node, 'a query argument must be a named component');
            arg = { comp: this.compName(node.text), mut: false };
        }
        if (!this.comps.has(arg.comp) && !this.openComps.has(arg.comp)) {
            const refusal = new NotInSubset(node, `no declared shape for component '${arg.comp}'`);
            if (!this.collected) throw refusal;
            this.collected.push({ node, message: refusal.message, kind: refusal.kind });
            this.openComps.add(arg.comp);
        }
        return arg;
    }

    lower(name: string, params: ts.Expression, fn: ts.ArrowFunction): EirSystem {
        const types = this.paramTypes(params);
        if (fn.parameters.length !== types.length) {
            throw new NotInSubset(fn, `the callback takes ${fn.parameters.length} parameters but ${types.length} were declared`);
        }
        const bound: Local[] = fn.parameters.map((p, i) => {
            if (!ts.isIdentifier(p.name)) throw new NotInSubset(p, 'a system parameter must be a plain name');
            const local = this.define(p.name.text, types[i]!);
            if (types[i] === REFUSED_PARAM) this.refusedLocals.add(local.id);
            return local;
        });
        const body = ts.isBlock(fn.body)
            ? fn.body.statements.flatMap((s) => this.stmt(s))
            : (() => { throw new NotInSubset(fn, 'the callback must have a block body'); })();
        this.checkIntegerWrites(body, fn);
        body.unshift(...this.prelude);
        // The module's state and the random state, if the body touched them, are
        // more parameters: the host fills their blocks like any resource's.
        bound.push(...this.moduleLocals.values());
        if (this.randomLocal) bound.push(this.randomLocal);
        bound.push(...this.callLocals);
        // A resource only ever called is a service: no slot, nothing to mirror.
        for (const [i, param] of bound.entries()) {
            if (param.type.k === 'res' && this.receivers.has(param.id) && !mentions(body, param.id)) {
                bound[i] = { ...param, type: { k: 'service', name: param.type.name } };
            }
        }
        const paramIds = new Set(bound.map((b) => b.id));
        return {
            name,
            params: bound,
            locals: this.locals.filter((l) => !paramIds.has(l.id)),
            body,
        };
    }

    private stmt(node: ts.Statement): Stmt[] {
        const outer = this.pending;
        this.pending = [];
        try {
            const body = this.stmtBody(node);
            // After the body: lowering it is what adds its draws to `pending`.
            const lowered = [...this.pending, ...body];
            for (const s of lowered) if (!this.origins.has(s)) this.origins.set(s, node);
            return lowered;
        } catch (e) {
            if (!this.collected || !(e instanceof NotInSubset)) throw e;
            if (!e.consequence) this.collected.push({ node: e.node, message: e.message, kind: e.kind });
            // What a dropped declaration names exists for the rest of the scope,
            // refused: its uses follow from this refusal and are not their own.
            if (ts.isVariableStatement(node)) {
                for (const d of node.declarationList.declarations) {
                    if (ts.isIdentifier(d.name)) this.refusedLocals.add(this.define(d.name.text, REFUSED_PARAM).id);
                }
            }
            return [];
        } finally {
            this.pending = outer;
        }
    }

    /**
     * `Math.random()`, as a draw taken just before the statement it is in and
     * read as a local. In order of appearance, so a line with two draws takes
     * them in one order on every backend.
     */
    private randomDraw(node: ts.Node): Expr {
        const random = engine().random;
        if (!random) {
            throw new NotInSubset(node, 'Math.random is not exactly specified by ECMAScript, and this engine '
                + 'gives compiled code no random state of its own', 'permanent');
        }
        if (!this.pending || this.helper) throw new NotInSubset(node, 'Math.random in a helper function: only a system may draw');
        if (!this.randomLocal) {
            const local: Local = { id: this.next++, name: '%random', type: { k: 'res', name: random.resource, mut: true } };
            this.locals.push(local);
            this.randomLocal = local;
        }
        const draw: Local = { id: this.next++, name: `%draw${this.next}`, type: F64 };
        this.locals.push(draw);
        this.pending.push({ s: 'random', id: draw.id, state: { p: 'field', base: { p: 'local', id: this.randomLocal.id }, path: ['state'] } });
        return { e: 'read', place: { p: 'local', id: draw.id }, type: F64 };
    }

    private stmtBody(node: ts.Statement): Stmt[] {
        if (ts.isForOfStatement(node)) {
            const elements = this.names ? this.forOfElements(node) ?? this.forOfText(node) : null;
            if (elements) return elements;
            const walked = this.types ? this.valuesOf(node.expression) : null;
            if (walked) return this.forOfValues(node, walked.from, walked.taken, undefined, walked.elem);
            return [this.inLoop([], () => this.rowLoop(node))];
        }
        if (this.names && ts.isForInStatement(node)) return this.forIn(node);
        if (ts.isForStatement(node)) return this.forLoop(node);
        if (ts.isWhileStatement(node)) {
            const cond = this.loopCond(node.expression);
            return [{ s: 'while', cond, body: this.inLoop([], () => this.scoped(() => this.stmt(node.statement))) }];
        }
        if (ts.isDoStatement(node)) {
            // The test after the body, as a break out of an endless loop; a
            // `continue` takes the test too, as JS's goes to it.
            const cond = this.loopCond(node.expression);
            const test: Stmt = { s: 'if', cond: { e: 'not', v: cond, type: BOOL }, then: [{ s: 'break' }], otherwise: [] };
            const body = this.inLoop([test], () => this.scoped(() => this.stmt(node.statement)));
            return [{ s: 'while', cond: TRUE, body: [...body, test] }];
        }
        if (ts.isExpressionStatement(node)) {
            if (ts.isCallExpression(node.expression)) {
                const call = this.callStmt(node.expression);
                // One that never comes back (`fail('...')`): nothing runs on past it.
                const never = this.names && this.types!.checker.getTypeAtLocation(node.expression).flags & ts.TypeFlags.Never;
                return never ? [...call, { s: 'throw', value: { e: 'nil', which: 1, type: this.types!.thrown() } }] : call;
            }
            return this.assignment(node.expression);
        }
        if (this.names && ts.isSwitchStatement(node)) return this.switchStmt(node);
        if (ts.isBlock(node)) return this.scoped(() => this.block(node.statements));
        if (this.names && ts.isFunctionDeclaration(node) && node.name && node.body) return this.namedClosure(node.name, node, true, null);
        if (ts.isVariableStatement(node)) return this.declarations(node.declarationList);
        if (ts.isEmptyStatement(node)) return [];
        if (ts.isIfStatement(node)) return [this.ifStmt(node)];
        // A bare `return` leaves the SYSTEM; one with a value belongs to a
        // module function, which `fn()` lowers on its own.
        if (ts.isReturnStatement(node)) {
            let gone = node.expression;
            while (gone && ts.isParenthesizedExpression(gone)) gone = gone.expression;
            if (this.names && gone && ts.isCallExpression(gone) && this.types!.checker.getTypeAtLocation(gone).flags & ts.TypeFlags.Never) {
                return [...this.callStmt(gone), { s: 'throw', value: { e: 'nil', which: 1, type: this.types!.thrown() } }];
            }
            if (this.fnReturn?.k === 'void') {
                const through = this.returnThrough(node);
                if (through) return through;
                if (node.expression && this.drops) return [...this.effect(node.expression), { s: 'return', value: null }];
                if (node.expression) throw new NotInSubset(node, 'a function that returns nothing returns no value');
                return [{ s: 'return', value: null }];
            }
            if (this.fnReturn) {
                const through = this.returnThrough(node);
                if (through) return through;
                if (!node.expression && (this.fnReturn.nil ?? 0) & 1) return [{ s: 'return', value: { e: 'nil', which: 1, type: this.fnReturn } }];
                if (!node.expression) throw new NotInSubset(node, `a return needs a ${typeName(this.fnReturn)}`);
                return [this.returnOf(node.expression)];
            }
            if (node.expression) throw new NotInSubset(node, 'a system returns no value');
            return [{ s: 'return', value: null }];
        }
        if (ts.isContinueStatement(node)) return this.jump(node, 'continue', node.label?.text);
        if (ts.isBreakStatement(node)) return this.jump(node, 'break', node.label?.text);
        if (this.names && ts.isLabeledStatement(node)) return this.labelled(node);
        if (this.names && ts.isThrowStatement(node)) return [{ s: 'throw', value: this.fit(node, this.nilExpr(node.expression), this.types!.thrown(), 'what is thrown') }];
        if (this.names && ts.isTryStatement(node)) return this.tryStmt(node);
        throw new NotInSubset(node, `${ts.SyntaxKind[node.kind]} is not a statement this subset lowers`);
    }

    /** `const x = expr` — the local takes the initializer's type; there is none to declare. */
    private declarations(list: ts.VariableDeclarationList): Stmt[] {
        return list.declarations.flatMap((d) => {
            if (!ts.isIdentifier(d.name)) {
                if (!this.types || !d.initializer) throw new NotInSubset(d, 'a declaration must bind a plain name');
                const whole = this.freshExpr(d.initializer);
                if (whole.type.k !== 'struct' || whole.e === 'read') return this.takeApart(d.name, whole);
                // Made here and held by value: it needs somewhere to be made.
                const local = this.define(`%made${this.next}`, whole.type);
                return [{ s: 'let', id: local.id, value: whole } as Stmt, ...this.takeApart(d.name, { e: 'read', place: { p: 'local', id: local.id }, type: whole.type })];
            }
            if (this.names && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) {
                const said = d.type ? this.types!.of(this.types!.checker.getTypeAtLocation(d.name)) : null;
                if (!said?.nil) return this.namedClosure(d.name, d.initializer, (list.flags & ts.NodeFlags.Const) !== 0, said);
            }
            // What it is declared to hold, which its first value may be less than: `let best: Hit | null = null`.
            const said = this.types ? this.types.checker.getTypeAtLocation(d.name) : null;
            const holds = said && (this.types!.nilOf(said) !== 0) ? this.types!.of(said) : null;
            if (!d.initializer) {
                if (holds && (holds.nil ?? 0) & 1) return this.bind(d.name, { e: 'nil', which: 1, type: holds }, false);
                const type = said && this.names ? holds ?? this.types!.of(said) : null;
                if (!type || type.k === 'array' || type.k === 'struct' || isHostType(type)) throw new NotInSubset(d, 'a local must be initialized where it is declared');
                // Undefined until it is given a value, which TypeScript sees to but where a function inside reads it.
                return this.bind(d.name, { e: 'nil', which: 1, type: withNil(type, 1) }, false);
            }
            const viewed = this.resourceGet(d.initializer);
            if (viewed) {
                if (!(list.flags & ts.NodeFlags.Const)) throw new NotInSubset(d, `a resource from ${viewed.name}.get() is held by a const, not a let`);
                const view: Local = { ...viewed };
                this.views.add(view);
                this.scopes[this.scopes.length - 1]!.set(d.name.text, view);
                return [];
            }
            let value = holds ? this.valueFor(d.initializer, holds, `'${d.name.text}'`, true) : this.freshExpr(d.initializer);
            // An element TypeScript says is there, held as one that may not be, for what asks later.
            if (this.precise && value.e === 'as' && value.type.k === 'f64' && value.v.type.nil) value = value.v;
            // So is an entry a table may lack.
            if ((value.e === 'as' || value.e === 'needs') && !value.type.nil && value.v.type.nil && value.type.k !== 'f64' && ((value.v.e === 'cop' && value.v.op === 'get' && (value.v.args[0]!.type as { table?: true }).table)
                || (value.v.e === 'lop' && (value.v.op === 'get' || value.v.op === 'pop')))) value = value.v;
            if (value.type.k === 'struct') {
                // A `let` could be pointed at another object later, and one made
                // in a loop would then outlive the pass that made it.
                if (!(list.flags & ts.NodeFlags.Const)) throw new NotInSubset(d, 'an object is held by a const, not a let');
                const local = this.define(d.name.text, value.type);
                if (this.isFresh(value)) this.fresh.add(local.id);
                return { s: 'let', id: local.id, value } as Stmt;
            }
            // A string local holds an id, which nothing can drop while the
            // system runs; only storing it into a field is a copy.
            if (value.type.k !== 'f64' && value.type.k !== 'bool' && value.type.k !== 'str' && value.type.k !== 'string' && value.type.k !== 'list' && value.type.k !== 'obj'
                && value.type.k !== 'set' && value.type.k !== 'map' && value.type.k !== 'buf' && value.type.k !== 'mix') {
                // A component or query is a reference, and the contract has no
                // reference values — only memory it was handed, and numbers.
                throw new NotInSubset(d, `a local cannot hold a ${value.type.k}`, 'permanent');
            }
            // A `let` may be pointed at another typed array: only a const is read through a view of one.
            return this.bind(d.name, value, (list.flags & ts.NodeFlags.Const) !== 0);
        });
    }

    /** The `ResMut` local `node` reads as `res.get()`, or null; a type assertion around it changes no value. */
    private resourceGet(node: ts.Expression): Local | null {
        while (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isParenthesizedExpression(node)
            || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
        if (!ts.isCallExpression(node) || node.arguments.length !== 0 || !ts.isPropertyAccessExpression(node.expression)
            || node.expression.name.text !== 'get' || !ts.isIdentifier(node.expression.expression)) return null;
        const target = this.tryLookup(node.expression.expression.text);
        if (target?.type.k !== 'res') return null;
        if (!target.type.mut) throw new NotInSubset(node, `'${target.name}' is a Res, read as itself; only a ResMut has .get()`);
        return target;
    }

    /** Lower `fn` as the body of a loop whose `continue` runs `step` first. */
    private inLoop<T>(step: readonly Stmt[], fn: () => T): T {
        this.loopSteps.push(step);
        const { label, at } = this.labels;
        this.labels = { label: null, at: null };
        this.exits.push({ kind: 'loop', label, at });
        try {
            const body = fn();
            // What `continue outer` from a loop inside goes on past: the rest of this body, not its step.
            return at && Array.isArray(body) ? [{ s: 'block', id: at.again, body }] as unknown as T : body;
        } finally { this.loopSteps.pop(); this.exits.pop(); }
    }

    /**
     * What `break`, `continue` and `return` leave, innermost last: a loop, with the blocks a jump past it by name goes
     * to the end of; a switch or a labelled statement, a block; and a `finally`, which any of them runs on its way.
     */
    private readonly exits: Exit[] = [];
    /** The name the loop about to be lowered has, and where a jump past it by that name goes. */
    private labels: { label: string | null; at: { readonly out: number; readonly again: number } | null } = { label: null, at: null };

    private labelOf(node: ts.Node): string | null {
        return node.parent && ts.isLabeledStatement(node.parent) ? node.parent.label.text : null;
    }

    /** `outer: for (...) ...`: a loop another's `break outer` or `continue outer` may leave, or a statement one may. */
    private labelled(node: ts.LabeledStatement): Stmt[] {
        const id = this.next++;
        if (!ts.isIterationStatement(node.statement, false)) {
            if (ts.isSwitchStatement(node.statement)) return this.stmt(node.statement);
            this.exits.push({ kind: 'switch', label: node.label.text, leave: id });
            const body = this.stmt(node.statement);
            this.exits.pop();
            return [{ s: 'block', id, body }];
        }
        const again = this.next++;
        this.labels = { label: node.label.text, at: { out: id, again } };
        const body = this.stmt(node.statement);
        this.labels = { label: null, at: null };
        return [{ s: 'block', id, body }];
    }

    /** `break` or `continue`, of what `label` names or the innermost it may leave; through each `finally` on the way. */
    private jump(node: ts.Node, kind: 'break' | 'continue', label?: string): Stmt[] {
        for (let i = this.exits.length - 1, loops = 0; i >= 0; i--) {
            const x = this.exits[i]!;
            if (x.kind === 'finally') return x.through(() => this.jump(node, kind, label), `${kind} ${label ?? ''}`);
            const mine = label !== undefined ? x.label === label : kind === 'break' || x.kind === 'loop';
            if (mine && x.kind === 'switch') return [{ s: 'leave', block: x.leave }];
            if (mine && x.kind === 'loop') {
                if (loops > 0) return [{ s: 'leave', block: kind === 'break' ? x.at!.out : x.at!.again }];
                if (kind === 'break') return [{ s: 'break' }];
                // A copy of its own: each statement is one object, in one place, which
                // the emitter's labels and the analyses' facts are keyed by.
                return [...structuredClone(this.loopSteps[this.loopSteps.length - 1] ?? []), { s: 'continue' }];
            }
            if (x.kind === 'loop') loops++;
        }
        // A system's row loop, which `inLoop` does not know.
        if (label !== undefined) throw new NotInSubset(node, `a ${kind} of '${label}'`);
        return [{ s: kind }];
    }

    /** `return e` from in a `try` whose `finally` runs first, or null where there is none. */
    private returnThrough(node: ts.ReturnStatement): Stmt[] | null {
        const at = [...this.exits].reverse().find((x) => x.kind === 'finally');
        if (!at || at.kind !== 'finally') return null;
        const ret = this.fnReturn!;
        if (!node.expression || ret.k === 'void') {
            const first = node.expression ? this.effect(node.expression) : [];
            const value: Expr | null = ret.k === 'void' ? null : { e: 'nil', which: 1, type: ret };
            return [...first, ...at.through(() => this.leaveWith(value), 'return')];
        }
        const done = this.returnOf(node.expression) as Stmt & { s: 'return' };
        const held: Local = { id: at.result, name: '%result', type: ret };
        const read: Expr = { e: 'read', place: { p: 'local', id: held.id }, type: ret };
        return [{ s: 'assign', target: { p: 'local', id: held.id }, value: done.value! }, ...at.through(() => this.leaveWith(read), 'return')];
    }

    /** `return value` from where this stands, a `finally` further out run on the way. */
    private leaveWith(value: Expr | null): Stmt[] {
        const at = [...this.exits].reverse().find((x) => x.kind === 'finally');
        if (!at || at.kind !== 'finally') return [{ s: 'return', value }];
        const set: Stmt[] = value ? [{ s: 'assign', target: { p: 'local', id: at.result }, value }] : [];
        const read: Expr | null = value && { e: 'read', place: { p: 'local', id: at.result }, type: value.type };
        return [...set, ...at.through(() => this.leaveWith(read), 'return')];
    }

    /** `try { } catch (e) { } finally { }`. */
    private tryStmt(node: ts.TryStatement): Stmt[] {
        const thrown = this.types!.thrown();
        const local = (name: string, type: EirType): Local => { const l: Local = { id: this.next++, name, type }; this.locals.push(l); return l; };
        const read = (l: Local): Expr => ({ e: 'read', place: { p: 'local', id: l.id }, type: l.type });
        const guarded = (): Stmt[] => {
            const body = this.scoped(() => this.block(node.tryBlock.statements));
            const { catchClause } = node;
            if (!catchClause) return body;
            const said = catchClause.variableDeclaration;
            if (said && !ts.isIdentifier(said.name)) throw new NotInSubset(said, 'a pattern of what is caught');
            const caught = said ? local('%caught', thrown) : null;
            const handler = this.scoped(() => [...(said ? this.bind(said.name as ts.Identifier, read(caught!), false) : []), ...this.block(catchClause.block.statements)]);
            return [{ s: 'try', body, caught: caught?.id ?? null, handler }];
        };
        if (!node.finallyBlock) return guarded();
        // What ends the rest is noted, and done once the `finally` has run: nothing, a throw, or one of the ways out.
        const why = local('%why', F64), error = local('%error', thrown);
        const num = (value: number): Expr => ({ e: 'const', value, type: F64 });
        const set = (l: Local, value: Expr): Stmt => ({ s: 'assign', target: { p: 'local', id: l.id }, value });
        const id = this.next++;
        const ways: { readonly as: string; readonly go: () => Stmt[] }[] = [];
        if (this.fnReturn?.k === 'struct') throw new NotInSubset(node, 'a finally in a function that returns an object held by value');
        const ret = this.fnReturn && this.fnReturn.k !== 'void' ? local('%result', this.fnReturn) : null;
        this.exits.push({
            kind: 'finally', label: null, result: ret?.id ?? -1,
            through: (go, as) => {
                let n = ways.findIndex((w) => w.as === as);
                if (n < 0) n = ways.push({ as, go }) - 1;
                return [set(why, num(n + 2)), { s: 'leave', block: id }];
            },
        });
        const body = guarded();
        this.exits.pop();
        const last = this.scoped(() => this.block(node.finallyBlock!.statements));
        const after = ways.map(({ go }, n): Stmt => ({ s: 'if', cond: { e: 'bin', op: '==', l: read(why), r: num(n + 2), type: BOOL }, then: go(), otherwise: [] }));
        const start: Stmt[] = [{ s: 'let', id: why.id, value: num(0) }, { s: 'let', id: error.id, value: { e: 'nil', which: 1, type: thrown } }];
        if (ret) start.push({ s: 'let', id: ret.id, value: (ret.type.nil ?? 0) & 1 ? { e: 'nil', which: 1, type: ret.type } : { e: 'absent', type: ret.type } });
        // Where nothing runs on past the body, nothing does past this either.
        const ends = this.ends(body);
        return [...start, { s: 'block', id, body: [{ s: 'try', body, caught: error.id, handler: [set(why, num(1))] }] }, ...last,
            { s: 'if', cond: { e: 'bin', op: '==', l: read(why), r: num(1), type: BOOL }, then: [{ s: 'throw', value: read(error) }], otherwise: [] }, ...after,
            ...(ends ? [{ s: 'throw', value: read(error) } as Stmt] : [])];
    }

    /** Whether nothing runs on past `stmts`: each way through them returns, throws, or leaves. */
    private ends(stmts: readonly Stmt[]): boolean {
        return stmts.some((st) => st.s === 'return' || st.s === 'throw' || st.s === 'leave' || st.s === 'break' || st.s === 'continue'
            || ((st.s === 'if' || st.s === 'try') && bodiesOf(st).every((b) => this.ends(b))) || alwaysReturns([st]));
    }

    /**
     * A loop's test, evaluated on every pass. A random draw in it would be taken
     * once, before the loop, the way a statement's draws are; so there is none.
     */
    private loopCond(node: ts.Expression): Expr {
        const before = this.pending?.length ?? 0;
        const cond = this.cond(node);
        if ((this.pending?.length ?? 0) !== before) {
            throw new NotInSubset(node, 'Math.random in a loop condition: draw it into a local inside the loop');
        }
        if (cond.type.k !== 'bool') throw new NotInSubset(node, 'a loop condition must be a boolean');
        return cond;
    }

    /** `for (init; cond; step) body`, as `init; while (cond) { body; step }`. */
    private forLoop(node: ts.ForStatement): Stmt[] {
        return this.scoped(() => {
            const init = node.initializer === undefined ? []
                : ts.isVariableDeclarationList(node.initializer) ? this.declarations(node.initializer)
                    : this.exprStmt(node.initializer);
            const cond = node.condition ? this.loopCond(node.condition) : TRUE;
            // Each pass has its own of what the loop declares: one a function took is left to it, a copy stepped.
            const declared = this.names && node.initializer && ts.isVariableDeclarationList(node.initializer) ? node.initializer.declarations : [];
            const each = declared.flatMap((d): Stmt[] => {
                const l = ts.isIdentifier(d.name) ? this.scopes[this.scopes.length - 1]!.get(d.name.text) : undefined;
                const cell = l && this.cells.get(l.id);
                if (!l || !cell) return [];
                const was: Expr = { e: 'oop', op: 'get', args: [{ e: 'read', place: { p: 'local', id: l.id }, type: l.type }], field: 'v', type: cell };
                return [{ s: 'assign', target: { p: 'local', id: l.id }, value: { e: 'object', type: l.type, fields: [['v', was]] } }];
            });
            const step = [...each, ...(node.incrementor ? this.exprStmt(node.incrementor) : [])];
            const body = this.inLoop(step, () => this.scoped(() => this.stmt(node.statement)));
            return [...init, { s: 'while', cond, body: [...body, ...step] } as Stmt];
        });
    }

    /** An expression run for its effect: `i++, j--` is two of them. */
    private exprStmt(node: ts.Expression): Stmt[] {
        if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.CommaToken) {
            return [...this.exprStmt(node.left), ...this.exprStmt(node.right)];
        }
        if (ts.isCallExpression(node)) return this.callStmt(node);
        return this.assignment(node);
    }

    private ifStmt(node: ts.IfStatement): Stmt {
        const cond = this.cond(node.expression);
        if (cond.type.k !== 'bool') throw new NotInSubset(node.expression, 'an if condition must be a boolean');
        const then = this.scoped(() => this.stmt(node.thenStatement));
        const otherwise = node.elseStatement ? this.scoped(() => this.stmt(node.elseStatement!)) : [];
        return { s: 'if', cond, then, otherwise };
    }

    /** `for (const x of a)` over a typed array: its elements, counted; null over anything else. */
    private forOfElements(node: ts.ForOfStatement): Stmt[] | null {
        if (this.types!.of(this.kindAt(node.expression))?.k !== 'buf') return null;
        return this.scoped(() => {
            const pre: Stmt[] = [];
            let arr = this.arrayLocal(node.expression);
            if (!arr) {
                const held = this.define(`%of${this.next}`, this.types!.of(this.kindAt(node.expression))!);
                const v = this.expr(node.expression);
                if (v.type.nil || v.type.k !== 'buf') throw new NotInSubset(node.expression, `a for…of over a ${typeName(v.type)}`);
                pre.push({ s: 'let', id: held.id, value: v }, this.view(held));
                arr = { p: 'local', id: this.viewOf.get(held.id)!.id };
            }
            const decl = ts.isVariableDeclarationList(node.initializer) ? node.initializer.declarations[0] : undefined;
            if (!decl || !ts.isIdentifier(decl.name)) throw new NotInSubset(node, 'a for…of declares what it binds: `for (const x of xs)`');
            const { name } = decl;
            const i = this.define(`%at${this.next}`, F64);
            const at: Expr = { e: 'read', place: { p: 'local', id: i.id }, type: F64 };
            const one = (value: number): Expr => ({ e: 'const', value, type: F64 });
            const step: Stmt = { s: 'assign', target: { p: 'local', id: i.id }, value: { e: 'bin', op: '+', l: at, r: one(1), type: F64 } };
            const body = this.inLoop([step], () => this.scoped(() => {
                const x = this.bind(name, { e: 'index', arr: arr!, index: at, type: F64 }, false);
                return [...x, ...this.stmt(node.statement)];
            }));
            return [...pre, { s: 'let', id: i.id, value: one(0) }, { s: 'while', cond: { e: 'bin', op: '<', l: at, r: { e: 'len', arr: arr!, type: F64 }, type: BOOL }, body: [...body, step] }];
        });
    }

    /** `for (const ch of s)`: each code point, as a part of the string. */
    private forOfText(node: ts.ForOfStatement): Stmt[] | null {
        const text = this.textOf(node.expression);
        if (!text) return null;
        return this.scoped(() => {
            const of = this.define(`%of${this.next}`, STRING), at = this.define(`%at${this.next}`, F64), end = this.define(`%end${this.next}`, F64);
            const read = (l: Local): Expr => ({ e: 'read', place: { p: 'local', id: l.id }, type: l.type });
            const step: Stmt = { s: 'assign', target: { p: 'local', id: at.id }, value: read(end) };
            const decl = ts.isVariableDeclarationList(node.initializer) ? node.initializer.declarations[0] : undefined;
            if (!decl || !ts.isIdentifier(decl.name)) throw new NotInSubset(node, 'a for…of declares what it binds: `for (const ch of text)`');
            const name = decl.name;
            const body = this.inLoop([step], () => this.scoped(() => [
                ...this.bind(name, { e: 'strop', op: 'slice', args: [read(of), read(at), read(end)], type: STRING }, false), ...this.stmt(node.statement)]));
            return [
                { s: 'let', id: of.id, value: text },
                { s: 'let', id: at.id, value: { e: 'const', value: 0, type: F64 } },
                {
                    s: 'while', cond: { e: 'bin', op: '<', l: read(at), r: { e: 'strop', op: 'length', args: [read(of)], type: F64 }, type: BOOL },
                    body: [{ s: 'let', id: end.id, value: this.lib(node, 'pointEnd', [read(of), read(at)], F64) }, ...body, step],
                },
            ];
        });
    }

    /** An array written where it is walked (`['x', 'y'] as const`), or a tuple, and what each element is held as; else null. */
    private walkedTuple(node: ts.Expression): { readonly from: Expr; readonly elem: EirType } | null {
        const { checker } = this.types!;
        const t = this.kindAt(node);
        if (!checker.isTupleType(t)) return null;
        let made: ts.Expression = node;
        while (ts.isParenthesizedExpression(made) || ts.isAsExpression(made) || ts.isSatisfiesExpression(made)) made = made.expression;
        const each = checker.getIndexTypeOfType(t, ts.IndexKind.Number);
        const elem = each && this.types!.of(each);
        if (!elem || !mayHold(elem)) return null;
        const type: EirType & { k: 'list' } = { k: 'list', elem };
        if (ts.isArrayLiteralExpression(made)) {
            const spread = made.elements.some((x) => ts.isSpreadElement(x) || ts.isOmittedExpression(x));
            return { from: spread ? this.spreadList(made.elements, type) : { e: 'lop', op: 'make', args: made.elements.map((x) => this.listValue(x, elem, 'an array element')), type }, elem };
        }
        const from = this.tupleAt(node) && this.objOf(node);
        return from && { from, elem };
    }

    /** Element `at` of the tuple `o`, a whole number inside it, as an `elem`: halved down to, so a long one is no long search. */
    private placeOf(node: ts.Node, o: Expr, at: Expr, elem: EirType): Expr {
        const { fields } = this.tupleOf(o.type)!;
        const from = (lo: number, hi: number): Expr => {
            const mid = (lo + hi) >> 1;
            if (mid === lo) return this.fit(node, { e: 'oop', op: 'get', args: [o], field: fields[lo]![0], type: fields[lo]![1] }, elem, 'an array element');
            return { e: 'select', cond: { e: 'bin', op: '<', l: at, r: { e: 'const', value: mid, type: F64 }, type: BOOL }, then: from(lo, mid), otherwise: from(mid, hi), type: elem };
        };
        return from(0, fields.length);
    }

    /** `xs.entries()` and the like of an array, walked where it stands: its elements with their places, or their places. */
    private walkedPlaces(node: ts.Expression): { readonly from: Expr; readonly taken: Walked; readonly elem?: EirType } | null {
        while (ts.isParenthesizedExpression(node)) node = node.expression;
        if (!ts.isCallExpression(node) || node.arguments.length > 0 || !ts.isPropertyAccessExpression(node.expression)) return null;
        const { name, expression: on } = node.expression;
        const taken = name.text === 'entries' ? 'placed' : name.text === 'keys' ? 'places' : name.text === 'values' ? 'keys' : null;
        const tuple = taken && this.walkedTuple(on);
        if (tuple) return { ...tuple, taken };
        const from = taken && this.listOf(on);
        return from && { from, taken };
    }

    /** What a `for…of` walks when it is no query: an array, a Set or a Map, lowered; else null. */
    private valuesOf(node: ts.Expression): { readonly from: Expr; readonly taken: Walked; readonly elem?: EirType } | null {
        if (ts.isIdentifier(node) && this.tryLookup(node.text)?.type.k === 'query') return null;
        const tuple = this.names ? this.walkedTuple(node) : null;
        if (tuple) return { ...tuple, taken: 'keys' };
        const walked = (this.names ? this.walkedPlaces(node) : null) ?? this.walkedOf(node);
        if (walked) return walked;
        const from = this.names ? null : this.listOf(node) ?? this.collOf(node);
        return from && { from, taken: from.type.k === 'map' ? 'entries' : 'keys' };
    }

    /** `for (const k in t)`: its keys as they stood, those deleted since passed over. */
    private forIn(node: ts.ForInStatement): Stmt[] {
        return this.scoped(() => {
            const table = this.tableOf(node.expression);
            if (!table) throw new NotInSubset(node, 'a for…in over anything but an object used as a table');
            const t = this.define(`%in${this.next}`, table.type);
            const of: Expr = { e: 'read', place: { p: 'local', id: t.id }, type: t.type };
            return [{ s: 'let', id: t.id, value: table }, ...this.forOfValues(node, of, 'keys', of)];
        });
    }

    /**
     * `for (const x of xs)`, `for (const k of set)`, `for (const [k, v] of map)`: a walk by place, as JS's
     * iterator walks — the array's length and the collection's entries read again each step, so what is added
     * during the walk is reached, and a deleted entry is passed over. A tuple's elements are each taken as an `elem`.
     */
    private forOfValues(node: ts.ForOfStatement | ts.ForInStatement, values: Expr, taken: Walked, still?: Expr, elem?: EirType): Stmt[] {
        return this.scoped(() => {
            const t = values.type;
            // An object's keys are listed in an order of their own, as they stood when it was asked.
            if (t.k === 'map' && t.table) values = { e: 'cop', op: 'copy', args: [values], type: t };
            const of = this.define(`%of${this.next}`, t);
            const i = this.define(`%at${this.next}`, F64);
            const read = (l: Local): Expr => ({ e: 'read', place: { p: 'local', id: l.id }, type: l.type });
            const step: Stmt = { s: 'assign', target: { p: 'local', id: i.id }, value: { e: 'bin', op: '+', l: read(i), r: { e: 'const', value: 1, type: F64 }, type: F64 } };
            const tuple = this.tupleOf(t);
            const bound: Expr = tuple ? { e: 'const', value: tuple.fields.length, type: F64 } : t.k === 'list' ? { e: 'lop', op: 'length', args: [read(of)], type: F64 } : { e: 'cop', op: 'slots', args: [read(of)], type: F64 };
            const cond: Expr = { e: 'bin', op: '<', l: read(i), r: bound, type: BOOL };
            const decl = ts.isVariableDeclarationList(node.initializer) ? node.initializer.declarations[0] : undefined;
            if (!decl || node.initializer.kind !== ts.SyntaxKind.VariableDeclarationList) {
                throw new NotInSubset(node, 'a for…of declares what it binds: `for (const x of xs)`');
            }
            const at = (op: 'keyAt' | 'valueAt', type: EirType): Expr => ({ e: 'cop', op, args: [read(of), read(i)], type });
            const body = this.inLoop([step], () => this.scoped(() => {
                const binds: Stmt[] = [];
                const bind = (name: ts.BindingName, value: Expr): void => {
                    if (!ts.isIdentifier(name)) { binds.push(...this.takeApart(name, value)); return; }
                    binds.push(...this.bind(name, value, false));
                };
                // `[k, v]`, `[, v]` or `[k]`: a place left empty binds nothing.
                const pair = (pattern: ts.BindingName, what: string): readonly (ts.BindingName | null)[] => {
                    if (!ts.isArrayBindingPattern(pattern) || pattern.elements.length < 1 || pattern.elements.length > 2
                        || pattern.elements.some((x) => ts.isBindingElement(x) && (x.dotDotDotToken || x.initializer))) throw new NotInSubset(pattern, what);
                    return pattern.elements.map((x) => (ts.isBindingElement(x) ? x.name : null));
                };
                if (t.k === 'list' || tuple) {
                    const element = t.k !== 'list' ? this.placeOf(node, read(of), read(i), elem!) : t.elem.k === 'f64' && !t.elem.nil ? this.element({ e: 'lop', op: 'get', args: [read(of), read(i)], type: t.elem }) : heldElem(read(of), read(i));
                    if (taken === 'placed') {
                        const [k, v] = pair(decl.name, 'a for…of over entries() binds [index, element]');
                        if (k) bind(k, read(i));
                        if (v) bind(v, element);
                    } else bind(decl.name, taken === 'places' ? read(i) : element);
                }
                else if (t.k === 'set') bind(decl.name, at('keyAt', t.key));
                else if (t.k === 'map' && taken === 'keys') {
                    const key = at('keyAt', t.key);
                    bind(decl.name, t.table && t.key.k === 'f64' ? { e: 'strop', op: 'fromNumber', args: [key], type: STRING } : key);
                } else if (t.k === 'map' && taken === 'values') bind(decl.name, at('valueAt', t.value));
                else if (t.k === 'map') {
                    const [k, v] = pair(decl.name, 'a for…of over a Map binds [key, value]');
                    if (k) bind(k, t.table && t.key.k === 'f64' ? { e: 'strop', op: 'fromNumber', args: [at('keyAt', F64)], type: STRING } : at('keyAt', t.key));
                    if (v) bind(v, at('valueAt', t.value));
                }
                return [...binds, ...this.stmt(node.statement)];
            }));
            // An entry deleted is passed over, the place still counted.
            const skip: Stmt[] = t.k === 'list' || tuple ? [] : [{
                s: 'if', cond: { e: 'not', v: still ? { e: 'cop', op: 'has', args: [still, at('keyAt', (t as { key: EirType }).key)], type: BOOL } : { e: 'cop', op: 'liveAt', args: [read(of), read(i)], type: BOOL }, type: BOOL },
                then: [structuredClone(step), { s: 'continue' }], otherwise: [],
            }];
            return [
                { s: 'let', id: of.id, value: values },
                { s: 'let', id: i.id, value: { e: 'const', value: 0, type: F64 } },
                { s: 'while', cond, body: [...skip, ...body, step] },
            ];
        });
    }

    /** `for (const [e, a, b] of query) { ... }` — the shape a system iterates rows in. */
    private rowLoop(node: ts.ForOfStatement): Stmt {
        if (!ts.isIdentifier(node.expression)) {
            throw new NotInSubset(node.expression, 'a row loop must iterate a declared query');
        }
        const q = this.lookup(node.expression, node.expression.text);
        const qt = q.type;
        // An event reader yields ONE payload per step, so it binds a plain name
        // rather than destructuring a row of components.
        if (qt.k === 'events') return this.eventLoop(node, q, qt.name);
        if (qt.k !== 'query') throw new NotInSubset(node.expression, `'${q.name}' is not a query`);

        const decl = ts.isVariableDeclarationList(node.initializer) ? node.initializer.declarations[0] : undefined;
        if (!decl || !decl.name || !ts.isArrayBindingPattern(decl.name)) {
            throw new NotInSubset(node, 'a row loop must destructure [entity, ...components]');
        }
        // A destructuring may bind a PREFIX and may elide holes — `[, transform,
        // player]` is what most of the corpus writes. Demanding one name per
        // yielded value refused legal TypeScript for no reason.
        const elements = decl.name.elements;
        if (elements.length > qt.args.length + 1) {
            throw new NotInSubset(node, `the row binds ${elements.length} names but the query yields ${qt.args.length + 1}`);
        }

        let entity: number | null = null;
        const binds: number[] = [];
        elements.forEach((el, i) => {
            if (ts.isOmittedExpression(el)) {
                // A hole still occupies its position; the row just does not name it.
                if (i > 0) binds.push(this.define(`_hole${i}`, { k: 'comp', name: qt.args[i - 1]!.comp }).id);
                return;
            }
            if (!ts.isBindingElement(el) || !ts.isIdentifier(el.name)) {
                throw new NotInSubset(el, 'a row binding must be a plain name');
            }
            const nm = el.name.text;
            if (i === 0) {
                const l = this.define(nm, ENTITY);
                // A row's entity is bound whether or not the body reads it; the
                // leading underscore convention only says the author expects not to.
                entity = l.id;
                return;
            }
            const arg = qt.args[i - 1]!;
            binds.push(this.define(nm, { k: 'comp', name: arg.comp }).id);
        });
        // A prefix binding still needs the trailing components bound, because the
        // interpreter and every later pass index binds positionally.
        for (let i = elements.length; i < qt.args.length + 1; i++) {
            binds.push(this.define(`_tail${i}`, { k: 'comp', name: qt.args[i - 1]!.comp }).id);
        }

        const body = this.scoped(() => (ts.isBlock(node.statement)
            ? node.statement.statements.flatMap((s) => this.stmt(s))
            : this.stmt(node.statement)));
        return { s: 'rowLoop', query: { p: 'local', id: q.id }, entity, binds, body };
    }

    /**
     * A call statement: `res.modify(fn)`, which is inlined, or a channel emit.
     *
     * `ResMut` is the one parameter whose SOURCE FORM differs by road: the
     * interpreter hands a WRAPPER, so `r.n = 1` sets a field of it and the world
     * never sees the write. `.modify` is the spelling both roads take.
     */
    private callStmt(node: ts.CallExpression): Stmt[] {
        const callee = node.expression;
        // A module function called for what it does: its result, if any, dropped.
        // `cb?.(x)`, `o?.m()`: nothing done where what it stands on is nothing.
        const q = this.names ? this.question(node) : null;
        if (q) {
            const pre: Stmt[] = [];
            const base = this.once(this.nilExpr(q.expression), pre);
            this.standing.set(q.expression, this.something(q.expression, base));
            this.tested.add(q);
            const then = this.callStmt(node);
            this.standing.delete(q.expression);
            this.tested.delete(q);
            return base.type.nil ? [...pre, { s: 'if', cond: { e: 'not', v: { e: 'isnil', which: 3, v: base, type: BOOL }, type: BOOL }, then, otherwise: [] }] : [...pre, ...then];
        }
        const asked = this.hostExpr(node);
        if (asked) return this.dropped(asked);
        const member = this.memberCall(callee);
        if (member || (this.types && ts.isIdentifier(callee) && this.fns.has(this.fnName(callee)))) {
            const value = member ? this.callFn(node, member.name, node.arguments, member.receiver, true) : this.mathCall(node, true);
            // An object it makes still needs somewhere to be made.
            if (value.type.k === 'struct') return [{ s: 'let', id: this.define(`%dropped${this.locals.length}`, value.type).id, value }];
            return [{ s: 'do', value }];
        }
        // `xs.push(v)`, `xs.fill(0)`: an array changed, its answer dropped.
        const list = this.types ? this.listCall(node) : null;
        if (list) return this.dropped(list);
        const walked = this.names ? this.objectCall(node) : null;
        if (walked) return this.dropped(walked);
        // `seen.add(e)`, `counts.set(k, n)`: a Set or a Map changed.
        const buf = this.types ? this.bufCall(node) : null;
        if (buf) return [{ s: 'do', value: buf }];
        const coll = this.types ? this.collCall(node) : null;
        if (coll) return [{ s: 'do', value: coll }];
        const value = this.valueCall(node);
        if (value) return [{ s: 'do', value }];
        if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
            && callee.name.text === 'modify') {
            const target = this.tryLookup(callee.expression.text);
            if (target !== null && target.type.k === 'res') return this.modify(node, target);
        }
        const site = this.callSite(node);
        if (site) return [site];
        return [this.emit(node)];
    }

    /**
     * `tween.to(entity, ...)`, `cmds.spawn().insert(Transform, { ... })`: a call
     * on a resource or on Commands, made by the host after the system from a
     * record the code appends. Null where the receiver is neither, or the call
     * is one the subset lowers as itself (a despawn, a modify).
     */
    private callSite(node: ts.CallExpression): Stmt | null {
        if (!this.callRegistry) return null;
        const links: { method: string; args: readonly ts.Expression[] }[] = [];
        let cur: ts.Expression = node;
        while (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
            links.unshift({ method: cur.expression.name.text, args: cur.arguments });
            cur = cur.expression.expression;
        }
        if (!ts.isIdentifier(cur) || links.length === 0) return null;
        const recv = this.tryLookup(cur.text);
        let receiver: CallSite['receiver'];
        // `Material.setUniform(m, 'u_flash', s)`: a namespace of the engine's module, by the name it was imported under.
        const namespace = recv ? undefined : this.engineImports.get(cur.text);
        if (namespace !== undefined) {
            const methods = engine().calls?.[namespace];
            if (!methods) return null;
            if (links.length !== 1 || !methods.includes(links[0]!.method)) {
                throw new NotInSubset(node, `${namespace}.${links[0]!.method}() is not one of the engine calls compiled `
                    + `code makes: ${methods.map((m) => `${namespace}.${m}`).join(', ')}`);
            }
            receiver = { kind: 'engine', name: namespace };
        } else if (!recv) {
            return null;
        } else if (recv.type.k === 'res') {
            if (links[0]!.method === 'modify') return null;
            receiver = { kind: 'resource', name: recv.type.name };
        } else if (recv.type.k === 'channel' && recv.type.channel === 'commands') {
            if (links.length === 1 && COMMAND_RECORDS[links[0]!.method] !== undefined) return null;
            receiver = { kind: 'commands' };
        } else {
            return null;
        }

        const values: Expr[] = [];
        const kinds: ('number' | 'boolean' | 'string')[] = [];
        const arg = (n: ts.Expression): CallArg => {
            while (ts.isParenthesizedExpression(n)) n = n.expression;
            if (ts.isObjectLiteralExpression(n)) {
                return { k: 'object', entries: n.properties.map((p): readonly [string, CallArg] => {
                    if (ts.isShorthandPropertyAssignment(p)) return [p.name.text, arg(p.name)];
                    if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) {
                        return [p.name.text, arg(p.initializer)];
                    }
                    throw new NotInSubset(p, 'a deferred call takes object literals of `name: value` only');
                }) };
            }
            // A component or a resource named by its binding: what `insert` and
            // `insertResource` take.
            if (ts.isIdentifier(n) && !this.tryLookup(n.text)) {
                const name = this.compName(n.text);
                if (this.callRegistry!.resources.has(name) || engine().resources.names.includes(name)
                    || (engine().scriptResources ?? {})[name]) {
                    return { k: 'resource', name };
                }
                if (this.comps.get(name) && !this.events.has(name)) return { k: 'component', name };
            }
            const e = this.expr(n);
            if (e.e === 'const') return { k: 'value', value: e.value };
            if (e.e === 'str' || e.e === 'text') return { k: 'value', value: e.value };
            const kind = e.type.k === 'f64' || e.type.k === 'entity' ? 'number'
                : e.type.k === 'bool' ? 'boolean' : e.type.k === 'str' ? 'string' : null;
            if (!kind) throw new NotInSubset(n, `a ${e.type.k} cannot be passed to a deferred call`);
            values.push(e);
            kinds.push(kind);
            return { k: 'slot', index: values.length - 1 };
        };
        const chain = links.map((l) => ({ method: l.method, args: l.args.map(arg) }));

        const name = `${CALL_CHANNEL_PREFIX}${this.callRegistry.next++}`;
        this.callRegistry.sites.set(name, { name, receiver, chain, slots: kinds });
        // The payload is the call's values, a field each, so the event writer's
        // whole road — append, flush, a manifest layout — carries it unchanged.
        const shape: CompShape = {
            name, storage: 'host',
            // Each field typed as its value is, an entity included: the record
            // carries what the code computed, and the template says how to read it.
            fields: new Map(values.map((v, i) => [`s${i}`, { type: v.type, enc: HOST_ENC, offset: null }])),
        };
        this.comps.set(name, shape);
        (this.events as Map<string, CompShape>).set(name, shape);
        const channel: Local = { id: this.next++, name: `%${name}`, type: { k: 'channel', name, channel: 'event' } };
        this.locals.push(channel);
        this.callLocals.push(channel);
        if (recv?.type.k === 'res') this.receivers.add(recv.id);
        return { s: 'emit', channel: { p: 'local', id: channel.id }, record: 'send', args: values };
    }

    /**
     * `res.modify((v) => { ... })`, inlined with `v` bound to the resource.
     *
     * An ALIAS, not a copy: the body addresses exactly what `res.field` would,
     * so one authored line becomes one write on either road.
     */
    private modify(node: ts.CallExpression, target: Local): Stmt[] {
        if (target.type.k !== 'res' || !target.type.mut) {
            throw new NotInSubset(node, `'${target.name}' is a Res; only a ResMut can be modified`);
        }
        const fn = node.arguments[0];
        if (fn === undefined || node.arguments.length !== 1 || !ts.isArrowFunction(fn)) {
            throw new NotInSubset(node, 'modify takes exactly one arrow function');
        }
        if (fn.parameters.length !== 1) {
            throw new NotInSubset(node,
                `modify's callback takes 1 parameter, not ${fn.parameters.length}`);
        }
        const name = fn.parameters[0]!.name;
        if (!ts.isIdentifier(name)) {
            throw new NotInSubset(node, "modify's parameter must be a plain name");
        }
        this.inModify++;
        try {
            return this.scoped(() => {
                this.scopes[this.scopes.length - 1]!.set(name.text, target);
                return ts.isBlock(fn.body)
                    ? fn.body.statements.flatMap((st) => this.stmt(st))
                    : this.assignment(fn.body);
            });
        } finally {
            this.inModify--;
        }
    }

    /**
     * `cmds.despawn(entity)` — a record appended to a channel, not a call. The
     * SDK already defers these to a flush at system end, so this models what it
     * does rather than pretending the mutation happens here.
     */
    private emit(node: ts.CallExpression): Stmt {
        const callee = node.expression;
        if (!ts.isPropertyAccessExpression(callee) || !ts.isIdentifier(callee.expression)) {
            throw new NotInSubset(node, `a call statement must be a method on a declared channel (${calleeName(node.expression)})`);
        }
        const target = this.lookup(callee.expression, callee.expression.text);
        if (target.type.k !== 'channel') {
            throw new NotInSubset(node, `'${target.name}' is not a channel this subset can emit to`);
        }
        const record = callee.name.text;
        if (target.type.channel === 'event') {
            if (record !== 'send') {
                throw new NotInSubset(node, `an event writer has only 'send', not '${record}'`);
            }
            return this.sendEvent(node, target, target.type.name);
        }
        const arity = COMMAND_RECORDS[record];
        if (arity === undefined) {
            throw new NotInSubset(node, `Commands.${record} is not a record this subset emits yet`);
        }
        if (node.arguments.length !== arity) {
            throw new NotInSubset(node, `Commands.${record} takes ${arity} argument(s), not ${node.arguments.length}`);
        }
        const args = node.arguments.map((a) => this.expr(a));
        return { s: 'emit', channel: { p: 'local', id: target.id }, record, args };
    }

    /**
     * `for (const blow of blows)` over an `EventReader`. One binding, no entity:
     * an event is a payload rather than a row of components, and the loop is
     * the same statement so every later pass walks one shape.
     */
    private eventLoop(node: ts.ForOfStatement, reader: Local, event: string): Stmt {
        const decl = ts.isVariableDeclarationList(node.initializer)
            ? node.initializer.declarations[0] : undefined;
        if (!decl || !decl.name || !ts.isIdentifier(decl.name)) {
            throw new NotInSubset(node, 'an event loop binds one plain name');
        }
        const bindingName = decl.name.text;
        return this.scoped(() => {
            const bound = this.define(bindingName, { k: 'comp', name: event });
            const body = ts.isBlock(node.statement)
                ? node.statement.statements.flatMap((st) => this.stmt(st))
                : this.stmt(node.statement);
            return { s: 'rowLoop', query: { p: 'local', id: reader.id }, entity: null, binds: [bound.id], body };
        });
    }

    /**
     * `writer.send({ target: e, amount: 3 })` — the payload is FLATTENED into
     * the fields the event declares, in that order, so nothing needs a heap.
     * A field the event does not declare, or one it declares and the literal
     * omits, is refused: the record's shape is the contract.
     */
    private sendEvent(node: ts.CallExpression, writer: Local, event: string): Stmt {
        const arg = node.arguments[0];
        if (node.arguments.length !== 1 || !arg || !ts.isObjectLiteralExpression(arg)) {
            throw new NotInSubset(node, 'send takes one object literal');
        }
        const shape = this.events.get(event);
        if (!shape) throw new NotInSubset(node, `'${event}' has no declared payload`);

        const given = new Map<string, ts.Expression>();
        const collect = (obj: ts.ObjectLiteralExpression, prefix: string): void => {
            for (const prop of obj.properties) {
                if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) {
                    throw new NotInSubset(prop, 'a payload field must be `name: value`');
                }
                const path = prefix ? `${prefix}.${prop.name.text}` : prop.name.text;
                if (ts.isObjectLiteralExpression(prop.initializer)) {
                    collect(prop.initializer, path);
                    continue;
                }
                given.set(path, prop.initializer);
            }
        };
        collect(arg, '');

        const args: Expr[] = [];
        for (const field of shape.fields.keys()) {
            const value = given.get(field);
            if (!value) throw new NotInSubset(node, `send is missing '${field}' of event '${event}'`);
            args.push(this.expr(value));
            given.delete(field);
        }
        const extra = [...given.keys()][0];
        if (extra) throw new NotInSubset(node, `event '${event}' has no field '${extra}'`);
        return { s: 'emit', channel: { p: 'local', id: writer.id }, record: 'send', args };
    }

    private assignment(node: ts.Expression): Stmt[] {
        while (this.types && ts.isParenthesizedExpression(node)) node = node.expression;
        if (this.names && (ts.isDeleteExpression(node) || (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken))) {
            return this.dropped(this.expr(node));
        }
        if (this.types && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
            && (ts.isArrayLiteralExpression(node.left) || ts.isObjectLiteralExpression(node.left))) return this.apartAssign(node.left, node.right);
        const out = this.hostWrite(node);
        if (out) return out;
        const store = this.elementWrite(node);
        if (store) return store;
        // `x++` as a statement: its value is unused, so prefix and postfix are
        // the same write, `x = x + 1`.
        if ((ts.isPostfixUnaryExpression(node) || ts.isPrefixUnaryExpression(node))
            && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) {
            const target = this.place(node.operand);
            this.refuseBareResourceWrite(node.operand, target);
            const type = this.placeType(node.operand);
            if (type.k === 'mix') return [{ s: 'assign', target, value: this.fit(node, this.stepped(node, true, this.narrowed(node.operand, { e: 'read', place: target, type }), 'it'), type) }];
            if (type.k !== 'f64') throw new NotInSubset(node, `'${tokenText(node.operator)}' applied to a ${type.k}`);
            const op = node.operator === ts.SyntaxKind.PlusPlusToken ? '+' : '-';
            const l = this.narrowed(node.operand, { e: 'read', place: target, type });
            return [{ s: 'assign', target, value: this.fit(node, { e: 'bin', op, l, r: { e: 'const', value: 1, type: F64 }, type: withNil(type, 0) }, type) }];
        }
        if (!ts.isBinaryExpression(node)) {
            throw new NotInSubset(node, 'only assignments are statements in this subset');
        }
        let right: ts.Expression = node.right;
        while (ts.isParenthesizedExpression(right)) right = right.expression;
        // An object held by reference is pointed at a new one; a component's composite field is filled.
        if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isObjectLiteralExpression(right)
            && (this.inHostRow(node.left) || !(this.types && (this.tableWanted(right) || this.literalType(right)?.k === 'obj')))) {
            return this.compositeAssign(node, right);
        }
        return [this.plainAssignment(node)];
    }

    /**
     * `x = v`, `x += v`, `++x` or `x++` read as a value: what the statement does, in an expression. The value written
     * is held (`x++`'s, what was there) and so is what it is written to, which JS takes first.
     */
    private assigned(node: ts.Expression): Expr {
        const outer = this.pending;
        this.pending = [];
        const stmts = this.assignment(node);
        const drawn = this.pending;
        this.pending = outer;
        const last = stmts[stmts.length - 1]!;
        const steps: { readonly id: number; readonly v: Expr }[] = [];
        const hold = (v: Expr): Expr => {
            if (v.e === 'const' || v.e === 'state') return v;
            const local: Local = { id: this.next++, name: `%a${this.next}`, type: v.type };
            this.locals.push(local);
            steps.push({ id: local.id, v });
            return { e: 'read', place: { p: 'local', id: local.id }, type: v.type };
        };
        for (const s of [...drawn, ...stmts.slice(0, -1)]) {
            if (s.s !== 'let') throw new NotInSubset(node, 'an assignment read as a value, of a kind this layer only makes as a statement');
            steps.push({ id: s.id, v: s.value });
        }
        const was = ts.isPostfixUnaryExpression(node);
        /** What is written, and what the assignment reads as. */
        const written = (v: Expr): { to: Expr; value: Expr } => {
            if (!was) { const x = hold(v); return { to: x, value: x }; }
            const sum = v.e === 'as' ? v.v : v;
            if (sum.e !== 'bin') throw new NotInSubset(node, 'an increment of something that is no number');
            const x = hold(sum.l);
            const next: Expr = { ...sum, l: x };
            return { to: v.e === 'as' ? { ...v, v: next } : next, value: x };
        };
        let out: Expr;
        if (last.s === 'assign' && last.target.p === 'local') {
            const { to, value } = written(last.value);
            out = { e: 'bind', id: last.target.id, v: to, body: value, type: value.type };
        } else if (last.s === 'do' && (last.value.e === 'oop' || last.value.e === 'lop' || (last.value.e === 'bop' && last.value.op === 'set')) && last.value.type.k === 'void') {
            const at = last.value.args.slice(0, -1).map(hold);
            const { to, value } = written(last.value.args[last.value.args.length - 1]!);
            out = { e: 'seq', first: { ...last.value, args: [...at, to] } as Expr, body: value, type: value.type };
        } else throw new NotInSubset(node, 'an assignment read as a value, of a kind this layer only makes as a statement');
        for (const { id, v } of steps.reverse()) out = { e: 'bind', id, v, body: out, type: out.type };
        return out;
    }

    /** `[a, b] = [b, a]`, `({ x: o.x } = p)`: every value taken, then each given in turn. */
    private apartAssign(left: ts.ArrayLiteralExpression | ts.ObjectLiteralExpression, right: ts.Expression): Stmt[] {
        while (ts.isParenthesizedExpression(right)) right = right.expression;
        const out: Stmt[] = [];
        const values: { readonly to: ts.Expression; readonly v: Expr }[] = [];
        if (ts.isArrayLiteralExpression(left)) {
            if (left.elements.some(ts.isSpreadElement)) throw new NotInSubset(left, 'a rest element of a pattern');
            if (ts.isArrayLiteralExpression(right) && right.elements.length === left.elements.length && !right.elements.some((x) => ts.isSpreadElement(x) || ts.isOmittedExpression(x))) {
                right.elements.forEach((x, i) => { const v = this.held(this.expr(x), out); const to = left.elements[i]!; if (!ts.isOmittedExpression(to)) values.push({ to, v }); });
            } else {
                const v = this.once(this.expr(right), out);
                left.elements.forEach((to, i) => { if (!ts.isOmittedExpression(to)) values.push({ to, v: this.elementOf(to, v, i) }); });
            }
        } else {
            const v = this.once(this.expr(right), out);
            for (const p of left.properties) {
                const to = ts.isShorthandPropertyAssignment(p) && !p.objectAssignmentInitializer ? p.name : ts.isPropertyAssignment(p) ? p.initializer : null;
                if (!to || !p.name || !ts.isIdentifier(p.name)) throw new NotInSubset(p, 'a field of a pattern assigned to more than a place');
                values.push({ to, v: this.partOf(p, v, p.name.text) });
            }
        }
        for (const { to, v } of values) out.push(...this.give(to, v));
        return out;
    }

    /** `v` in a local of its own, whatever it is: what it reads may be written before it is used. */
    private held(v: Expr, out: Stmt[]): Expr {
        if (v.e === 'const') return v;
        const local: Local = { id: this.next++, name: `%held${this.next}`, type: v.type };
        this.locals.push(local);
        out.push({ s: 'let', id: local.id, value: v });
        return { e: 'read', place: { p: 'local', id: local.id }, type: v.type };
    }

    /** `v` written to the place `to` names. */
    private give(to: ts.Expression, v: Expr): Stmt[] {
        while (ts.isParenthesizedExpression(to) || ts.isNonNullExpression(to)) to = to.expression;
        const plain = (want: EirType): Expr => this.fit(to, v.type.nil && !want.nil && v.type.k === want.k ? { e: 'as', v, type: withNil(v.type, 0) } : v, want);
        const set = (o: Expr, field: string, type: EirType): Stmt[] => [{ s: 'do', value: { e: 'oop', op: 'set', args: [o, plain(type)], field, type: VOID } }];
        const variable = this.moduleVar(to);
        if (variable) return set(variable.of, variable.name, variable.type);
        if (ts.isIdentifier(to)) {
            const target = this.place(to);
            const type = this.placeType(to);
            if (target.p !== 'local' || type.k === 'struct' || type.k === 'array') throw new NotInSubset(to, 'a pattern assigned to something that is no plain local');
            return [{ s: 'assign', target, value: plain(type) }];
        }
        if (ts.isPropertyAccessExpression(to) && !this.names?.entry(to.name)) {
            const o = this.objOf(to.expression);
            if (o) { const f = this.objField(to, o, to.name.text); return set(o, f.name, f.type); }
        }
        const entry = this.entryAt(to);
        if (entry) return [{ s: 'do', value: { e: 'cop', op: 'set', args: [entry.t, entry.key, plain(entry.t.type.value)], type: VOID } }];
        if (ts.isElementAccessExpression(to)) {
            const tuple = this.tupleAt(to.expression);
            const at = tuple && this.indexAt(to.argumentExpression);
            if (tuple && at !== null && at < tuple.fields.length) return set(this.objOf(to.expression)!, String(at), tuple.fields[at]![1]);
            const list = tuple ? null : this.listOf(to.expression);
            if (list) return [{ s: 'do', value: { e: 'lop', op: 'set', args: [list, this.listNumber(to.argumentExpression, 'an array key'), plain((list.type as { elem: EirType }).elem)], type: VOID } }];
        }
        throw new NotInSubset(to, 'a pattern assigned to a place this layer does not give so');
    }

    /** Whether `target` is a field of a component row or a resource: memory the host lays out, filled field by field. */
    private inHostRow(target: ts.Expression): boolean {
        let root: ts.Expression = target;
        while (ts.isPropertyAccessExpression(root)) root = root.expression;
        if (this.resourceGet(root)) return true;
        if (!ts.isIdentifier(root)) return false;
        const local = this.tryLookup(root.text);
        return local !== null && (local.type.k === 'comp' || local.type.k === 'res' || this.views.has(local));
    }

    /**
     * An expression where a new object may stand: a `const`'s value or a return.
     * Anywhere else a literal or a call that makes an object is refused, as
     * there is nowhere for the object to live.
     */
    private freshExpr(node: ts.Expression): Expr {
        while (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) {
            node = node.expression;
        }
        if (ts.isObjectLiteralExpression(node) && this.types) return this.objectLiteral(node);
        if (ts.isCallExpression(node)) return this.mathCall(node, true);
        return this.expr(node);
    }

    private isFresh(e: Expr): boolean {
        return e.e === 'object' || (e.e === 'call' && e.type.k === 'struct')
            || (e.e === 'read' && e.place.p === 'local' && this.fresh.has(e.place.id));
    }

    /** The shape an object literal makes: a `struct`, or an `obj` when the module keeps the shape in arrays. */
    private literalType(node: ts.ObjectLiteralExpression): (EirType & { k: 'struct' | 'obj' }) | null {
        const checker = this.types!.checker;
        // What its context asks for, where that is a shape (its optional fields are the object's, left out or not), or
        // its own type.
        const ctx = checker.getContextualType(node);
        const all = ctx ? this.types!.held(checker.getNonNullableType(ctx)) : null;
        const wanted = all?.k === 'mix' ? all.of.find((x) => x.k === 'obj') ?? null : all;
        const t = wanted && (wanted.k === 'struct' || wanted.k === 'obj') ? wanted : this.types!.of(checker.getTypeAtLocation(node));
        return t && (t.k === 'struct' || t.k === 'obj') ? t : null;
    }

    /** The name a field is written under: `name`, `'name'`, `3`, `[Side.Left]`, `[KEY]`; null for one known only as it runs. */
    private keyOf(name: ts.PropertyName | undefined): string | null {
        if (!name) return null;
        if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
        if (ts.isNumericLiteral(name)) return String(Number(name.text));
        if (!ts.isComputedPropertyName(name) || !(ts.isIdentifier(name.expression) || ts.isStringLiteralLike(name.expression) || this.enumMember(name.expression))) return null;
        const t = this.kindAt(name.expression);
        return t.isStringLiteral() || t.isNumberLiteral() ? String(t.value) : null;
    }

    /** `{ run(x) { ... } }`: the field `name`, a function that has no use for the object it is called on. */
    private methodMade(node: ts.MethodDeclaration, name: string, want: EirType): Expr {
        const as = withNil(want, 0);
        return this.fit(node, this.closure(node, this.fnOf(as) ? as : null, { name }).value, want, `field '${name}'`);
    }

    /** `{ x: a, y: b }` as a new object of its shape; each field holding an object is given a new one. */
    private objectLiteral(node: ts.ObjectLiteralExpression): Expr {
        const table = this.tableWanted(node);
        if (table) return this.tableLiteral(node, table);
        const type = this.literalType(node);
        if (type && this.fnOf(type)) throw new NotInSubset(node, 'an object literal where a function is wanted');
        if (isHostType(type)) throw new NotInSubset(node, 'an object literal of a type only JS can hold');
        if (type && this.types!.structs.get(type.name)?.cls) throw new NotInSubset(node, 'an object literal where an instance of a class is wanted');
        if (!type) {
            throw new NotInSubset(node, 'an object literal must be of numbers, booleans and such objects', 'permanent');
        }
        const def = this.types!.structs.get(type.name)!;
        if (node.properties.some(ts.isSpreadAssignment)) return this.spreadLiteral(node, type as EirType & { k: 'obj' }, def);
        const given = new Map<string, Expr>();
        const member = def.family ? this.types!.memberOf(def.name, this.types!.checker.getTypeAtLocation(node)) : -1;
        if (def.family) given.set(KIND, { e: 'const', value: member, type: F64 });
        for (const prop of node.properties) {
            const name = this.keyOf(prop.name);
            const method = ts.isMethodDeclaration(prop) && prop.body ? prop : null;
            if (!name || !(method || ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop))) {
                throw new NotInSubset(prop, 'an object literal field must be `name: value` or `name`');
            }
            const slot = def.family ? slotOf(def.family[member]!, name) : name;
            const field = def.fields.find(([n]) => n === slot);
            if (!field) throw new NotInSubset(prop, `'${name}' is not a field of ${def.name}`);
            if (method) { given.set(slot, this.methodMade(method, name, field[1])); continue; }
            const init = ts.isPropertyAssignment(prop) ? prop.initializer : prop.name as ts.Identifier;
            let value: Expr;
            if (field[1].k === 'struct') {
                let inner: ts.Expression = init;
                while (ts.isParenthesizedExpression(inner)) inner = inner.expression;
                // Held by value inside this one: a shared object would be a copy.
                if (!ts.isObjectLiteralExpression(inner)) {
                    throw new NotInSubset(init, `field '${name}' holds an object, and is given a new one: \`{ ... }\``);
                }
                value = this.objectLiteral(inner);
            } else {
                value = this.valueFor(init, field[1], `field '${name}'`);
            }
            if (!sameType(value.type, field[1])) throw new NotInSubset(init, `field '${name}' is a ${typeName(field[1])}, not a ${typeName(value.type)}`);
            given.set(slot, value);
        }
        // Left out, a field is undefined; and one its own type has none of is not there.
        if (def.family) for (const [n, ft] of def.fields) if (!given.has(n) && keptIn(def.family[member]!, n) === null) given.set(n, (ft.nil ?? 0) & 1 ? { e: 'nil', which: 1, type: ft } : { e: 'absent', type: ft });
        for (const [n, ft] of def.fields) if (!given.has(n) && (ft.nil ?? 0) & 1) given.set(n, { e: 'nil', which: 1, type: ft });
        for (const [n] of def.fields) if (!given.has(n)) throw new NotInSubset(node, `the object literal leaves out '${n}'`);
        // In the order written: JS evaluates them so, and a value may call something that writes.
        return { e: 'object', fields: [...given], type };
    }

    /** `t[i]` of a tuple: a field where the index is known, else whichever it is, undefined past the last. */
    private tupleElement(node: ts.ElementAccessExpression, tuple: StructDef): Expr {
        const at = this.indexAt(node.argumentExpression);
        const o = this.objOf(node.expression)!;
        if (at !== null && at < tuple.fields.length) return { e: 'oop', op: 'get', args: [o], field: String(at), type: tuple.fields[at]![1] };
        const [, first] = tuple.fields[0]!;
        if (tuple.fields.length > 16 || tuple.fields.some(([, t]) => !sameType(t, first))) throw new NotInSubset(node, 'an element of a tuple of several types is read at an index known here');
        const type = withNil(first, (first.nil ?? 0) | 1);
        // Read of nothing, it throws before the index is looked at, whichever that is.
        const held: Expr = { e: 'needs', v: o, name: node.argumentExpression.getText(), type: withNil(o.type, 0) };
        return this.reading(held, (x) => this.reading(this.listNumber(node.argumentExpression, 'an index'), (i) => tuple.fields.reduceRight<Expr>((rest, [name, t], k) => ({
            e: 'select', cond: { e: 'bin', op: '==', l: i, r: { e: 'const', value: k, type: F64 }, type: BOOL },
            then: this.fit(node, { e: 'oop', op: 'get', args: [x], field: name, type: t }, type), otherwise: rest, type,
        }), { e: 'nil', which: 1, type })));
    }

    /** The tuple an array literal makes, or null: what its context asks for, else, `as const`, its own type. */
    private tupleWanted(node: ts.ArrayLiteralExpression): (EirType & { k: 'obj' }) | null {
        const { checker } = this.types!;
        const ctx = checker.getContextualType(node);
        const all = ctx && checker.getNonNullableType(ctx);
        const asked = all?.isUnion() ? all.types.find((x) => checker.isTupleType(x) || checker.isArrayType(x)) : all;
        const own = checker.getTypeAtLocation(node);
        const t = asked && checker.isTupleType(asked) ? asked : asked && checker.isArrayType(asked) ? null : checker.isTupleType(own) ? own : null;
        const of = t && this.types!.held(t);
        if (t && !of) throw new NotInSubset(node, `a tuple this layer does not hold: ${this.types!.blame(t)}`);
        return of && this.tupleOf(of) ? of as EirType & { k: 'obj' } : null;
    }

    /** `[a, b]` as a tuple; one spread in it gives its elements in turn. */
    private tupleLiteral(node: ts.ArrayLiteralExpression, type: EirType & { k: 'obj' }): Expr {
        const def = this.tupleOf(type)!;
        const spreads = node.elements.some(ts.isSpreadElement);
        const steps: { readonly id: number; readonly v: Expr }[] = [];
        const hold = (v: Expr): Expr => {
            if (!spreads || v.e === 'const') return v;
            const local: Local = { id: this.next++, name: `%e${this.next}`, type: v.type };
            this.locals.push(local);
            steps.push({ id: local.id, v });
            return { e: 'read', place: { p: 'local', id: local.id }, type: v.type };
        };
        const values: Expr[] = [];
        for (const x of node.elements) {
            const want = def.fields[values.length]?.[1];
            if (ts.isOmittedExpression(x) || !want) throw new NotInSubset(x, 'an array literal of another length than its tuple');
            if (!ts.isSpreadElement(x)) { values.push(hold(this.valueFor(x, want, 'a tuple\'s element'))); continue; }
            const from = this.tupleAt(x.expression);
            if (!from) throw new NotInSubset(x, 'a spread of something that is no tuple');
            const o = hold(this.objOf(x.expression)!);
            for (const [name, t] of from.fields) {
                const to = def.fields[values.length]?.[1];
                if (!to) throw new NotInSubset(x, 'an array literal of another length than its tuple');
                values.push(hold(this.fit(x, { e: 'oop', op: 'get', args: [o], field: name, type: t }, to, 'a tuple\'s element')));
            }
        }
        if (values.length !== def.fields.length) throw new NotInSubset(node, 'an array literal of another length than its tuple');
        let out: Expr = { e: 'object', fields: def.fields.map(([n], i) => [n, values[i]!] as const), type };
        for (const { id, v } of steps.reverse()) out = { e: 'bind', id, v, body: out, type };
        return out;
    }

    /** `...(c ? { a } : {})`, `...(c && { a })`: the test and the literal each way gives, or null for any other. */
    private eitherLiteral(node: ts.Expression): { readonly cond: ts.Expression; readonly then: ts.ObjectLiteralExpression | null; readonly otherwise: ts.ObjectLiteralExpression | null } | null {
        const plain = (e: ts.Expression): ts.Expression => { while (ts.isParenthesizedExpression(e)) e = e.expression; return e; };
        const literal = (e: ts.Expression): ts.ObjectLiteralExpression | null | undefined => {
            const x = plain(e);
            return ts.isObjectLiteralExpression(x) && !x.properties.some(ts.isSpreadAssignment) ? x : x.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(x) && x.text === 'undefined') ? null : undefined;
        };
        const at = plain(node);
        const [cond, a, b] = ts.isConditionalExpression(at) ? [at.condition, literal(at.whenTrue), literal(at.whenFalse)]
            : ts.isBinaryExpression(at) && at.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ? [at.left, literal(at.right), null] : [];
        return cond && a !== undefined && b !== undefined ? { cond, then: a, otherwise: b } : null;
    }

    /** `{ ...a, x: 1 }`: each field of what is spread, then those written, a later one in place of an earlier; every value taken in turn. */
    private spreadLiteral(node: ts.ObjectLiteralExpression, type: EirType & { k: 'obj' }, def: StructDef): Expr {
        if (type.k !== 'obj' as string) throw new NotInSubset(node, 'a spread into an object held by value');
        const { checker } = this.types!;
        const steps: { readonly id: number; readonly v: Expr }[] = [];
        const hold = (v: Expr): Expr => {
            if (v.e === 'const') return v;
            const local: Local = { id: this.next++, name: `%s${this.next}`, type: v.type };
            this.locals.push(local);
            steps.push({ id: local.id, v });
            return { e: 'read', place: { p: 'local', id: local.id }, type: v.type };
        };
        const given = new Map<string, Expr>();
        const member = def.family ? this.types!.memberOf(def.name, checker.getTypeAtLocation(node)) : -1;
        const slot = (n: string): string => (def.family ? slotOf(def.family[member]!, n) : n);
        for (const prop of node.properties) {
            if (ts.isSpreadAssignment(prop)) {
                const either = this.eitherLiteral(prop.expression);
                if (either) {
                    const cond = hold(this.cond(either.cond));
                    const arms = [either.then, either.otherwise].map((arm) => new Map((arm?.properties ?? []).map((p): [string, ts.Expression] => {
                        const n = this.keyOf(p.name);
                        if (n === null || !(ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p))) throw new NotInSubset(p, 'a field spread where a test holds must be `name: value` or `name`');
                        return [n, ts.isPropertyAssignment(p) ? p.initializer : p.name];
                    })));
                    for (const n of new Set([...arms[0]!.keys(), ...arms[1]!.keys()])) {
                        const want = def.fields.find(([m]) => m === slot(n))?.[1];
                        if (!want) throw new NotInSubset(prop, `a spread of '${n}', which ${def.name} has not`);
                        const [then, otherwise] = arms.map((arm): Expr => {
                            const x = arm.get(n);
                            if (x) return this.valueFor(x, want, `field '${n}'`);
                            const was = given.get(slot(n));
                            if (was) return was;
                            if (!((want.nil ?? 0) & 1)) throw new NotInSubset(prop, `a spread that may leave out '${n}'`);
                            return { e: 'nil', which: 1, type: want };
                        });
                        given.set(slot(n), hold({ e: 'select', cond, then: then!, otherwise: otherwise!, type: want }));
                    }
                    continue;
                }
                const o = hold(this.expr(prop.expression));
                const from = o.type.k === 'obj' && !o.type.nil ? this.types!.structs.get(o.type.name)! : null;
                if (!from || from.cls || from.fn || from.tuple || from.host) throw new NotInSubset(prop, `a spread of a ${typeName(o.type)}`);
                const same = from.name === def.name;
                if (from.family && !same) throw new NotInSubset(prop, 'a spread of one of several types into another');
                for (const [n, t] of from.fields) {
                    const to = same ? n : slot(n);
                    const want = def.fields.find(([m]) => m === to)?.[1];
                    // More than the object is said to have: JS keeps it, and nothing here could read it.
                    if (!want) throw new NotInSubset(prop, `a spread of '${n}', which ${def.name} has not`);
                    // Left out it leaves what was there, and undefined it takes its place.
                    if (from.optional?.includes(n) && given.has(to)) throw new NotInSubset(prop, `a spread over '${n}' of a field that may be left out`);
                    given.set(to, this.fit(prop, hold({ e: 'oop', op: 'get', args: [o], field: n, type: t }), want, `field '${n}'`));
                }
                continue;
            }
            const name = this.keyOf(prop.name);
            const want = name === null ? undefined : def.fields.find(([n]) => n === slot(name))?.[1];
            if (name && want && ts.isMethodDeclaration(prop) && prop.body) { given.set(slot(name), hold(this.methodMade(prop, name, want))); continue; }
            if (!name || !want || !(ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop))) throw new NotInSubset(prop, 'an object literal field must be `name: value` or `name`');
            given.set(slot(name), hold(this.valueFor(ts.isPropertyAssignment(prop) ? prop.initializer : prop.name, want, `field '${name}'`)));
        }
        if (def.family) {
            given.set(KIND, { e: 'const', value: member, type: F64 });
            for (const [n, ft] of def.fields) if (keptIn(def.family[member]!, n) === null && n !== KIND && !given.has(n)) given.set(n, (ft.nil ?? 0) & 1 ? { e: 'nil', which: 1, type: ft } : { e: 'absent', type: ft });
        }
        for (const [n, ft] of def.fields) if (!given.has(n) && (ft.nil ?? 0) & 1) given.set(n, { e: 'nil', which: 1, type: ft });
        for (const [n] of def.fields) if (!given.has(n)) throw new NotInSubset(node, `the object literal leaves out '${n}'`);
        let out: Expr = { e: 'object', fields: [...given], type };
        for (const { id, v } of steps.reverse()) out = { e: 'bind', id, v, body: out, type };
        return out;
    }

    /** `node` lowered when it is a string in a module function, else null; nothing is lowered twice. */
    private textOf(node: ts.Expression): Expr | null {
        if (!this.types) return null;
        if (!stringLike(this.kindAt(node))) return null;
        const e = this.expr(node);
        return e.type.k === 'string' ? e : null;
    }

    /** `node` lowered when it is an array of numbers in a module function, else null; nothing is lowered twice. */
    private listOf(node: ts.Expression): Expr | null {
        if (!this.types) return null;
        if (!this.types.checker.isArrayType(this.kindAt(node))) return null;
        const e = this.expr(node);
        return e.type.k === 'list' ? this.member(node, e) : null;
    }

    /** A number for an array: its key, a value stored, an argument. */
    private listNumber(node: ts.Expression, what: string): Expr {
        const e = this.expr(node);
        if (e.type.k !== 'f64') throw new NotInSubset(node, `${what} is a number`);
        return e;
    }

    /** An element for an array of `elem`: a value stored, a value looked for. */
    private listValue(node: ts.Expression, elem: EirType, what: string): Expr {
        return this.valueFor(node, elem, what);
    }

    /** `node` lowered when it is an object held by reference (`obj`), else null; nothing is lowered twice. */
    private objOf(node: ts.Expression): Expr | null {
        if (!this.types) return null;
        const kind = this.types.of(this.kindAt(node));
        // `Math` and its like are asked for by what is wanted of them.
        if (kind?.k !== 'obj' || (isHostType(kind) && !this.hosted(node))) return null;
        const e = this.expr(node);
        return e.type.k === 'obj' ? e : null;
    }

    /** Field `name` of an `obj`'s shape, what `node` says being of the type it has there: where it is kept and as what, or a refusal. */
    private objField(node: ts.Node, o: Expr, name: string): { readonly name: string; readonly type: EirType } {
        const def = this.types!.structs.get((o.type as { name: string }).name)!;
        let slot = name;
        const slots = new Set(def.family?.flatMap((m) => (m.fields.includes(name) ? [slotOf(m, name)] : [])));
        if (slots.size > 1) {
            // Kept apart by type, as some of the types used together have it as something else: which is what it is here.
            const t = this.types!.of(this.types!.checker.getTypeAtLocation(node));
            const parts = (x: EirType): readonly EirType[] => (x.k === 'mix' ? x.of : [withNil(x, 0)]);
            const fits = t ? [...slots].filter((s) => { const held = parts(def.fields.find(([n]) => n === s)![1]); return parts(t).every((x) => held.some((h) => sameType(h, x))); }) : [];
            if (fits.length !== 1) throw new NotInSubset(node, `'${name}' of types used together that have it as something else each, and not known here to be of one`);
            slot = fits[0]!;
        }
        const field = def.fields.find(([n]) => n === slot);
        if (!field) throw new NotInSubset(node, `'${name}' is not a field of ${def.name}`);
        return { name: slot, type: field[1] };
    }

    /** `o.f = v`, `o.f += v`, `o.f++` on an object held by reference. */
    private fieldWrite(node: ts.Expression, target: ts.Expression, o: Expr, unary: boolean, said: string): Stmt[] {
        const { name, type } = this.objField(target, o, said);
        const pre: Stmt[] = [];
        const reads = unary || (ts.isBinaryExpression(node) && node.operatorToken.kind !== ts.SyntaxKind.EqualsToken);
        // The object taken once, as JS takes it, though read and written.
        const obj = reads ? this.once(o, pre) : o;
        let value: Expr;
        if (type.k === 'mix' && reads) {
            // Whichever TypeScript knows it to be here.
            value = this.fit(node, this.stepped(node, unary, this.narrowed(target, { e: 'oop', op: 'get', args: [obj], field: name, type }), `field '${name}'`), type);
        } else if (type.k === 'f64' && (reads || !type.nil)) {
            value = this.fit(node, this.writtenValue(node, unary, this.narrowed(target, { e: 'oop', op: 'get', args: [obj], field: name, type }), `field '${name}'`), type);
        } else if (type.k === 'string' && !unary && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken) {
            // The field read first (a field of undefined throws before the value is taken), then joined.
            const current = this.narrowed(target, { e: 'oop', op: 'get', args: [obj], field: name, type });
            value = this.fit(node, this.joined(current, node.right), type);
        } else {
            if (reads || !ts.isBinaryExpression(node)) throw new NotInSubset(node, `field '${name}' is a ${typeName(type)}, only assigned`);
            value = this.listValue(node.right, type, `field '${name}'`);
        }
        return [...pre, { s: 'do', value: { e: 'oop', op: 'set', args: [obj, value], field: name, type: VOID } }];
    }

    /** `xs.push(1)`, `xs.slice(2)` …: an array call, or null when the receiver is no array of numbers. */
    /** `node` lowered when it is a Set or a Map, else null; nothing is lowered twice. */
    private collOf(node: ts.Expression): Expr | null {
        if (!this.types) return null;
        const t = this.types.of(this.kindAt(node));
        if ((t?.k !== 'set' && t?.k !== 'map') || (t.k === 'map' && t.table)) return null;
        const e = this.expr(node);
        return e.type.k === 'set' || e.type.k === 'map' ? this.member(node, e) : null;
    }

    /** `e`, an array, a Set or a Map read for the member `node.m`: one that may be nothing throws there, as JS does. */
    private member(node: ts.Expression, e: Expr): Expr {
        if (e.e !== 'as' || e.type.nil || !e.v.type.nil) return e;
        let at: ts.Node = node;
        while (ts.isParenthesizedExpression(at.parent) || ts.isNonNullExpression(at.parent)) at = at.parent;
        const read = at.parent;
        if ((!ts.isPropertyAccessExpression(read) && !ts.isElementAccessExpression(read)) || read.expression !== at) return e;
        const write = ts.isBinaryExpression(read.parent) && read.parent.left === read && read.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
        // A length written is left to be proved: only an element's write takes its value first (`elementWrite`).
        if (write && ts.isPropertyAccessExpression(read)) return e;
        // An element is named as it is written here, where JS names the key it came to.
        const name = ts.isPropertyAccessExpression(read) ? read.name.text : read.argumentExpression.getText().replace(/^(['"])(.*)\1$/, '$2');
        return { e: 'needs', v: e.v, name, type: e.type, ...(write ? { write } : {}) };
    }

    /**
     * `x ** 2`, which every engine rounds as it does `x * x`, and `2 ** 53`, of a power of two known here. ECMAScript
     * leaves any other to the engine, which may be a last bit away from what is compiled.
     */
    private power(node: ts.BinaryExpression): Expr {
        const l = this.expr(node.left), r = this.expr(node.right);
        const by = r.e === 'const' ? r.value : r.e === 'neg' && r.v.e === 'const' ? -Number(r.v.value) : null;
        if (l.type.k === 'f64' && !l.type.nil && by === 2) return this.reading(l, (x) => ({ e: 'bin', op: '*', l: x, r: x, type: F64 }));
        if (l.e === 'const' && l.value === 2 && typeof by === 'number' && Number.isInteger(by)) return { e: 'const', value: 2 ** by, type: F64 };
        // By the same algorithm as Math.pow, whichever that is.
        if (besideJs && l.type.k === 'f64' && r.type.k === 'f64') return { e: 'call', target: { k: 'math', fn: 'js.pow' }, args: [l, r], type: F64 };
        throw new NotInSubset(node, "'**' but for a square and a constant power of two is not exactly specified by ECMAScript, so a compiled build may disagree with the engine: write the product");
    }

    /** The table `node` is (an object of whatever keys it is given), lowered, or null; nothing is lowered twice. */
    private tableOf(node: ts.Expression): Table | null {
        if (!this.names) return null;
        const t = this.types!.of(this.kindAt(node));
        if (t?.k !== 'map' || !t.table) return null;
        const e = this.expr(node);
        if (e.type.k !== 'map' || !e.type.table) return null;
        // Read or written, one that may be nothing throws.
        return (e.e === 'as' && e.v.type.nil ? { e: 'needs', v: e.v, name: node.getText(), type: e.type } : e) as Table;
    }

    /** `node` as a key of `t`: the string JS makes of it, or the number it is where only numbers are keys. */
    private tableKey(node: ts.Expression, t: Table): Expr {
        const e = this.nilExpr(node);
        if (t.type.key.k !== 'f64') return e.type.k === 'string' && !this.mayLack(e) ? e : shown(this.toText(node, e));
        if (e.type.k !== 'f64' || e.type.nil) throw new NotInSubset(node, `a table keyed by numbers read at a ${typeName(e.type)}`);
        return e;
    }

    /** Whether `e`, a string, is read from where there may be none. */
    private mayLack(e: Expr): boolean {
        return (e.type.nil ?? 0) !== 0 || !(e.e === 'text' || e.e === 'strop' || (e.e === 'read' && e.place.p === 'local'));
    }

    /** The table and the key `node` (`t[k]`, `t.k`) names, or null. */
    private entryAt(node: ts.Expression): { readonly t: Table; readonly key: Expr } | null {
        while (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) node = node.expression;
        const at = ts.isElementAccessExpression(node) || ts.isPropertyAccessExpression(node) ? node : null;
        if (!at || (ts.isPropertyAccessExpression(at) && ts.isPrivateIdentifier(at.name))) return null;
        const t = this.tableOf(at.expression);
        if (!t) return null;
        if (ts.isElementAccessExpression(at)) return { t, key: this.tableKey(at.argumentExpression, t) };
        if (t.type.key.k !== 'string') throw new NotInSubset(at, 'a name read of a table keyed by numbers');
        return { t, key: { e: 'text', value: at.name.text, type: STRING } };
    }

    private entryRead(t: Table, key: Expr): Expr {
        return { e: 'cop', op: 'get', args: [t, key], type: withNil(t.type.value, (t.type.value.nil ?? 0) | 1) };
    }

    /** `t[k] = v`, `t[k] += v`, `t.k++`, or null where the target is no table's. */
    private entryWrite(node: ts.Expression, target: ts.Expression, unary: boolean): Stmt[] | null {
        const at = this.entryAt(target);
        if (!at) return null;
        const pre: Stmt[] = [];
        const reads = unary || (node as ts.BinaryExpression).operatorToken.kind !== ts.SyntaxKind.EqualsToken;
        const { value: want } = at.t.type;
        // The table and the key, each taken once, as JS takes them, though read and written.
        const t = (reads ? this.once(at.t, pre) : at.t) as Table;
        const key = reads ? this.once(at.key, pre) : at.key;
        const value = reads ? this.fit(node, this.stepped(node, unary, this.narrowed(target, this.entryRead(t, key)), 'an entry'), want, 'an entry')
            : this.valueFor((node as ts.BinaryExpression).right, want, 'an entry');
        return [...pre, { s: 'do', value: { e: 'cop', op: 'set', args: [t, key, value], type: VOID } }];
    }

    /** `delete t[k]`: true, whether or not there was one. */
    private deleted(node: ts.DeleteExpression): Expr {
        const at = this.entryAt(node.expression);
        if (!at) throw new NotInSubset(node, 'delete of anything but an entry of an object used as a table');
        return { e: 'seq', first: { e: 'cop', op: 'delete', args: [at.t, at.key], type: BOOL }, body: { e: 'const', value: true, type: BOOL }, type: BOOL };
    }

    /** `a ??= b`: `a`, given `b` where it was nothing. */
    private filled(node: ts.BinaryExpression): Expr {
        let target = node.left as ts.Expression;
        while (ts.isParenthesizedExpression(target) || ts.isNonNullExpression(target)) target = target.expression;
        const given = (was: Expr, want: EirType, set: (v: Expr) => Expr): Expr => this.reading(was, (v) => {
            const type = withNil(want, this.types!.of(this.types!.checker.getTypeAtLocation(node))?.nil ?? 0);
            if (!v.type.nil) return this.fit(node, v, type);
            return {
                e: 'select', cond: { e: 'isnil', which: 3, v, type: BOOL }, type,
                then: this.reading(this.valueFor(node.right, want), (x) => ({ e: 'seq', first: set(x), body: this.fit(node, x, type), type })), otherwise: this.fit(node, v, type),
            };
        });
        const entry = this.entryAt(target);
        if (entry) {
            return this.reading(entry.t, (t) => this.reading(entry.key, (key) => given(this.entryRead(t as Table, key), entry.t.type.value,
                (x) => ({ e: 'cop', op: 'set', args: [t, key, x], type: VOID }))));
        }
        const field = (o: Expr, name: string, type: EirType): Expr => given({ e: 'oop', op: 'get', args: [o], field: name, type }, type, (x) => ({ e: 'oop', op: 'set', args: [o, x], field: name, type: VOID }));
        const variable = this.moduleVar(target);
        if (variable) return field(variable.of, variable.name, variable.type);
        if (ts.isPropertyAccessExpression(target) && !this.names?.entry(target.name)) {
            const { name } = target;
            const o = this.objOf(target.expression);
            if (o) return this.reading(o, (x) => { const f = this.objField(target, o, name.text); return field(x, f.name, f.type); });
        }
        throw new NotInSubset(node, '??= to a place this layer does not give so');
    }

    /** The table an object literal is where one is wanted, or null. */
    private tableWanted(node: ts.ObjectLiteralExpression): (EirType & { k: 'map' }) | null {
        if (!this.names) return null;
        const ctx = this.types!.checker.getContextualType(node);
        const wanted = ctx ? this.types!.held(this.types!.checker.getNonNullableType(ctx)) : null;
        const t = ctx && !(wanted?.k === 'mix' && wanted.open) ? wanted : this.types!.of(this.types!.checker.getTypeAtLocation(node));
        return t?.k === 'map' && t.table ? t : null;
    }

    /** `{ a: 1, [k]: 2, ...t }` as a table: each entry given in turn. */
    private tableLiteral(node: ts.ObjectLiteralExpression, type: EirType & { k: 'map' }): Expr {
        const local: Local = { id: this.next++, name: `%t${this.next}`, type };
        this.locals.push(local);
        const t = { e: 'read', place: { p: 'local', id: local.id }, type } as Expr as Table;
        const steps: Expr[] = node.properties.map((prop): Expr => {
            if (ts.isSpreadAssignment(prop)) {
                const from = this.tableOf(prop.expression);
                if (!from || !sameType(from.type, type)) throw new NotInSubset(prop, 'a spread into a table of anything but one like it');
                return this.pour(from, 'entries', t);
            }
            if (!(ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop))) throw new NotInSubset(prop, 'a table is given its entries as `name: value`');
            const { name } = prop;
            const said = ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : ts.isNumericLiteral(name) ? String(Number(name.text)) : null;
            const key = ts.isComputedPropertyName(name) ? this.tableKey(name.expression, t)
                : type.key.k === 'string' ? { e: 'text', value: said!, type: STRING } as Expr : { e: 'const', value: Number(said), type: F64 } as Expr;
            if (said === '__proto__' || (key.e === 'const' && Number.isNaN(key.value))) throw new NotInSubset(prop, `an entry named '${said}'`);
            return { e: 'cop', op: 'set', args: [t, key, this.valueFor(ts.isPropertyAssignment(prop) ? prop.initializer : name as ts.Identifier, type.value, 'an entry')], type: VOID };
        });
        const body = steps.reduceRight<Expr>((rest, first) => ({ e: 'seq', first, body: rest, type }), t);
        return { e: 'bind', id: local.id, v: { e: 'cop', op: 'make', args: [], type }, body, type };
    }

    /** What `from` holds put into `into`, which it answers. */
    private pour(from: Expr, taken: Taken, into: Expr): Expr {
        const name = `%pour ${typeName(from.type)} ${taken} ${typeName(into.type)}`;
        if (!this.closures!.has(name)) this.closures!.add(pourFn(name, from.type, taken, into.type), this.title);
        return { e: 'call', target: { k: 'fn', name }, args: [from, into], type: into.type };
    }

    /** What `node` hands out one by one: a collection, and which part of each of its entries; null for anything else. */
    private walkedOf(node: ts.Expression): { readonly from: Expr; readonly taken: Taken } | null {
        while (ts.isParenthesizedExpression(node)) node = node.expression;
        if (!this.names) return null;
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
            const taken = node.expression.name.text;
            const { expression: on } = node.expression;
            const walk = taken === 'keys' || taken === 'values' || taken === 'entries' ? taken : null;
            if (walk && ts.isIdentifier(on) && on.text === 'Object' && !this.tryLookup('Object') && node.arguments.length === 1) {
                const t = this.tableOf(node.arguments[0]!);
                return t && { from: t, taken: walk };
            }
            const from = walk && node.arguments.length === 0 ? this.collOf(on) : null;
            if (from) return { from, taken: from.type.k === 'set' ? 'keys' : walk! };
        }
        const text = this.closures ? this.textOf(node) : null;
        if (text) return { from: this.lib(node, 'points', [text], { k: 'list', elem: STRING }), taken: 'keys' };
        const from = this.listOf(node) ?? this.collOf(node);
        return from && { from, taken: from.type.k === 'map' ? 'entries' : 'keys' };
    }

    /** `Object.keys(t)`, `Object.entries(t)`, `Array.from(m.values())`, `Object.hasOwn(t, k)`, `Array.from({ length: n }, f)`; or null. */
    private objectCall(node: ts.CallExpression): Expr | null {
        const callee = node.expression;
        if (!this.names || !ts.isPropertyAccessExpression(callee)) return null;
        const name = callee.name.text;
        if (name === 'hasOwnProperty' && node.arguments.length === 1) {
            const t = this.tableOf(callee.expression);
            return t && { e: 'cop', op: 'has', args: [t, this.tableKey(node.arguments[0]!, t)], type: BOOL };
        }
        if (!ts.isIdentifier(callee.expression) || this.tryLookup(callee.expression.text)) return null;
        const on = callee.expression.text;
        const [first, second] = node.arguments;
        if (on === 'Object' && name === 'hasOwn' && node.arguments.length === 2) {
            const t = this.tableOf(first!);
            return t && { e: 'cop', op: 'has', args: [t, this.tableKey(second!, t)], type: BOOL };
        }
        const list = (): EirType & { k: 'list' } => {
            const of = this.types!.of(this.types!.checker.getTypeAtLocation(node));
            if (of?.k !== 'list') throw new NotInSubset(node, `${on}.${name} answers a value this layer does not hold: ${this.types!.blame(this.types!.checker.getTypeAtLocation(node))}`);
            return of;
        };
        if (on === 'Array' && name === 'from' && node.arguments.length === 1) {
            const w = this.walkedOf(first!);
            return w && this.poured(node, w, list());
        }
        if (on === 'Array' && name === 'from' && node.arguments.length === 2 && ts.isObjectLiteralExpression(first!)) {
            const [length] = first.properties;
            if (first.properties.length !== 1 || !length || !ts.isPropertyAssignment(length) || !ts.isIdentifier(length.name) || length.name.text !== 'length') return null;
            return this.listFrom(node, length.initializer, list());
        }
        if (on !== 'Object' || (name !== 'keys' && name !== 'values' && name !== 'entries')) return null;
        const w = this.walkedOf(node);
        return w && this.poured(node, w, list());
    }

    /** What `w` hands out as a new array of `type`. */
    private poured(node: ts.Node, w: { readonly from: Expr; readonly taken: Taken }, type: EirType & { k: 'list' }): Expr {
        this.pours(node, w, type.elem);
        return this.pour(w.from, w.taken, { e: 'lop', op: 'make', args: [], type });
    }

    /** Refused where what `w` hands out is no `elem`. */
    private pours(node: ts.Node, { from, taken }: { readonly from: Expr; readonly taken: Taken }, elem: EirType): void {
        const { type } = from;
        const pair = this.tupleOf(elem);
        const key = type.k === 'map' ? (type.table ? STRING : type.key) : null;
        const ok = type.k === 'list' ? sameType(type.elem, elem) : type.k === 'set' ? sameType(type.key, elem)
            : type.k !== 'map' ? false : taken === 'keys' ? sameType(key!, elem) : taken === 'values' ? sameType(type.value, elem)
                : pair !== null && pair.fields.length === 2 && sameType(pair.fields[0]![1], key!) && sameType(pair.fields[1]![1], type.value);
        if (!ok) throw new NotInSubset(node, `the ${taken} of a ${typeName(type)} as ${typeName(elem)}s`);
    }

    /** `xs.push(a, ...ys)`: every value taken, then each pushed. */
    private pushedAll(node: ts.CallExpression, xs: Expr): Expr {
        const list = xs.type as EirType & { k: 'list' };
        return this.reading(xs, (to) => {
            const alone = node.arguments.length === 1 ? this.walkedOf((node.arguments[0] as ts.SpreadElement).expression) : null;
            if (alone) this.pours(node, alone, list.elem);
            const from = alone ?? { from: this.spreadList(node.arguments, list), taken: 'keys' as const };
            return { e: 'seq', first: this.pour(from.from, from.taken, to), body: { e: 'lop', op: 'length', args: [to], type: F64 }, type: F64 };
        });
    }

    /** `[a, ...xs, b]`: a new array, given each in turn. */
    private spreadList(given: readonly ts.Expression[], type: EirType & { k: 'list' }): Expr {
        const local: Local = { id: this.next++, name: `%l${this.next}`, type };
        this.locals.push(local);
        const xs: Expr = { e: 'read', place: { p: 'local', id: local.id }, type };
        const steps = given.map((x): Expr => {
            if (ts.isOmittedExpression(x)) throw new NotInSubset(x, 'a hole written in an array literal');
            if (!ts.isSpreadElement(x)) return { e: 'lop', op: 'push', args: [xs, this.listValue(x, type.elem, 'an array element')], type: F64 };
            const tuple = this.tupleAt(x.expression);
            if (tuple) {
                return this.reading(this.objOf(x.expression)!, (o) => ({
                    e: 'lop', op: 'push', type: F64,
                    args: [xs, ...tuple.fields.map(([n, t]) => this.fit(x, { e: 'oop', op: 'get', args: [o], field: n, type: t }, type.elem, 'an array element'))],
                }));
            }
            const w = this.closures && this.walkedOf(x.expression);
            if (!w) throw new NotInSubset(x, 'a spread of something this layer does not walk');
            this.pours(x, w, type.elem);
            return this.pour(w.from, w.taken, xs);
        });
        const body = steps.reduceRight<Expr>((rest, first) => ({ e: 'seq', first, body: rest, type }), xs);
        return { e: 'bind', id: local.id, v: { e: 'lop', op: 'make', args: [], type }, body, type };
    }

    /** `new Set<number>()`, `new Map<string, Hit>()`, `new Set(xs)`, `new Map([[k, v]])`, of the type it is written or wanted as. */
    private newCollection(node: ts.NewExpression): Expr {
        const checker = this.types!.checker;
        const ctx = checker.getContextualType(node);
        const wanted = ctx ? this.types!.held(checker.getNonNullableType(ctx)) : null;
        const t = wanted && wanted.k !== 'mix' ? wanted : this.types!.of(checker.getTypeAtLocation(node));
        if (t?.k !== 'set' && t?.k !== 'map') {
            throw new NotInSubset(node, 'a Set or a Map keyed by numbers or strings, holding numbers, strings or objects, '
                + 'its types written (`new Set<number>()`) or wanted (`const s: Set<string> = new Set()`)');
        }
        const made: Expr = { e: 'cop', op: 'make', args: [], type: t };
        let [of] = node.arguments ?? [];
        while (of && (ts.isParenthesizedExpression(of) || (ts.isAsExpression(of) && ts.isTypeReferenceNode(of.type) && of.type.getText() === 'const'))) of = of.expression;
        if (!of) return made;
        // What it is given in the source, each in turn.
        if (ts.isArrayLiteralExpression(of) && !of.elements.some(ts.isSpreadElement) && (t.k === 'set' || of.elements.every((x) => ts.isArrayLiteralExpression(x) && x.elements.length === 2))) {
            const local: Local = { id: this.next++, name: `%c${this.next}`, type: t };
            this.locals.push(local);
            const into = { e: 'read', place: { p: 'local', id: local.id }, type: t } as Expr & { type: { k: 'set' | 'map' } };
            const steps = of.elements.map((x): Expr => {
                if (t.k === 'set') return { e: 'cop', op: 'add', args: [into, this.collKey(x, into)], type: VOID };
                const [k, v] = (x as ts.ArrayLiteralExpression).elements;
                return { e: 'cop', op: 'set', args: [into, this.collKey(k!, into), this.valueFor(v!, t.value, 'what the Map holds')], type: VOID };
            });
            return { e: 'bind', id: local.id, v: made, body: steps.reduceRight<Expr>((rest, first) => ({ e: 'seq', first, body: rest, type: t }), into), type: t };
        }
        const w = this.closures && this.walkedOf(of);
        const { type: from } = w?.from ?? {};
        const fits = w && from && (t.k === 'map' ? from.k === 'map' && w.taken === 'entries' && sameType(from.value, t.value) && sameType(from.table ? STRING : from.key, t.key) && (!from.table || from.key.k === 'string')
            : from.k === 'list' ? sameType(from.elem, t.key) : w.taken === 'keys' ? sameType((from as { key: EirType }).key, t.key) : w.taken === 'values' && sameType((from as { value: EirType }).value, t.key));
        if (!fits) throw new NotInSubset(node, `new ${(node.expression as ts.Identifier).text}(...) of something this layer does not walk`);
        return this.pour(w.from, w.taken, made);
    }

    /** A key for `coll`: of its key type, or an entity where it is keyed by numbers (an entity is a number in JS). */
    private collKey(node: ts.Expression, coll: Expr & { type: { k: 'set' | 'map' } }): Expr {
        const e = this.expr(node);
        const key = (coll.type as { key: EirType }).key;
        if (sameType(e.type, key) || (key.k === 'f64' && e.type.k === 'entity')) return e;
        // One of several, or an object said to be one of a kind of its own.
        if (key.nil || (key.k !== 'f64' && key.k !== 'string')) return this.valueFor(node, key, 'the key');
        throw new NotInSubset(node, `the key is a ${typeName(e.type)}, and the collection is keyed by ${typeName(key)}s`);
    }

    /** A Set's or a Map's method, or null when the receiver is neither. */
    private collCall(node: ts.CallExpression): Expr | null {
        const callee = node.expression;
        if (!ts.isPropertyAccessExpression(callee)) return null;
        const coll = this.collOf(callee.expression) as (Expr & { type: { k: 'set' | 'map' } }) | null;
        if (!coll) return null;
        const map = coll.type.k === 'map';
        const name = callee.name.text;
        const args = node.arguments;
        const arity = (n: number): void => {
            if (args.length !== n) throw new NotInSubset(node, `${name} takes ${n} argument(s) here`);
        };
        switch (name) {
            case 'has': case 'delete':
                arity(1);
                return { e: 'cop', op: name, args: [coll, this.collKey(args[0]!, coll)], type: BOOL };
            case 'clear':
                arity(0);
                return { e: 'cop', op: 'clear', args: [coll], type: VOID };
            case 'add':
                if (map) break;
                arity(1);
                return { e: 'cop', op: 'add', args: [coll, this.collKey(args[0]!, coll)], type: VOID };
            case 'get':
                if (!map) break;
                arity(1);
                return { e: 'cop', op: 'get', args: [coll, this.collKey(args[0]!, coll)], type: withNil((coll.type as { value: EirType }).value, ((coll.type as { value: EirType }).value.nil ?? 0) | 1) };
            case 'set': {
                if (!map) break;
                arity(2);
                const key = this.collKey(args[0]!, coll);
                const want = (coll.type as { value: EirType }).value;
                const value = this.valueFor(args[1]!, want, 'what the Map holds');
                return { e: 'cop', op: 'set', args: [coll, key, value], type: VOID };
            }
            default: break;
        }
        throw new NotInSubset(node, `${map ? 'Map' : 'Set'}.prototype.${name} is not in this layer`);
    }

    /** `node` lowered when it is a typed array held by reference, else null; nothing is lowered twice. */
    private bufOf(node: ts.Expression): Expr | null {
        if (!this.names || this.types!.of(this.kindAt(node))?.k !== 'buf') return null;
        const e = this.expr(node);
        return e.type.k === 'buf' ? this.member(node, e) : null;
    }

    /** `node`, a typed array held by reference, as the elements and length a parameter of `want` takes; else null. */
    private elementsFor(node: ts.Expression, want: EirType & { k: 'array' }): Expr | null {
        const local = this.arrayLocal(node);
        if (local) {
            const { type } = this.locals.find((l) => l.id === (local as { id: number }).id)!;
            return { e: 'read', place: local, type };
        }
        const v = this.bufOf(node);
        return v && (v.type as { elem: ArrayElem }).elem === want.elem ? { e: 'view', v, type: want } : null;
    }

    /** `new Float32Array(n)`, `new Uint8Array(xs)`, `new Uint8Array([1, 2])`. */
    private newBuf(node: ts.NewExpression): Expr {
        const type: EirType = { k: 'buf', elem: ARRAY_CTORS[(node.expression as ts.Identifier).text]! };
        const [from, more] = node.arguments ?? [];
        if (more) throw new NotInSubset(node, 'a typed array over part of an ArrayBuffer');
        if (!from) return { e: 'bop', op: 'make', args: [{ e: 'const', value: 0, type: F64 }], type };
        return this.bufFrom(from, type);
    }

    private bufFrom(from: ts.Expression, type: EirType): Expr {
        const v = this.expr(from);
        if (v.type.k === 'f64' && !v.type.nil) return { e: 'bop', op: 'make', args: [v], type };
        if (!v.type.nil && (v.type.k === 'buf' || (v.type.k === 'list' && v.type.elem.k === 'f64'))) return { e: 'bop', op: 'copy', args: [v], type };
        throw new NotInSubset(from, `a typed array made from a ${typeName(v.type)}`);
    }

    /** `b.set(xs, at)`, `b.fill(v)`, `b.slice()`, `b.subarray(i, j)`, `Float32Array.from(xs)`. */
    private bufCall(node: ts.CallExpression): Expr | null {
        const callee = node.expression;
        if (!this.names || !ts.isPropertyAccessExpression(callee)) return null;
        const name = callee.name.text;
        const args = node.arguments;
        if (ts.isIdentifier(callee.expression) && Object.hasOwn(ARRAY_CTORS, callee.expression.text) && !this.tryLookup(callee.expression.text)) {
            if (name !== 'from' || args.length !== 1) throw new NotInSubset(node, `${callee.expression.text}.${name}(...) with ${args.length} arguments`);
            const made = this.bufFrom(args[0]!, { k: 'buf', elem: ARRAY_CTORS[callee.expression.text]! });
            if ((made as { op?: string }).op !== 'copy') throw new NotInSubset(node, 'from() of something that is no array');
            return made;
        }
        const buf = this.bufOf(callee.expression);
        if (!buf) return null;
        const numbers = (from: number, lo: number, hi: number): Expr[] => {
            if (args.length < lo || args.length > hi) throw new NotInSubset(node, `${name} takes ${lo} to ${hi} arguments`);
            return args.slice(from).map((a) => this.listNumber(a, `${name}'s argument`));
        };
        switch (name) {
            case 'fill': return { e: 'bop', op: 'fill', args: [buf, ...numbers(0, 1, 3)], type: buf.type };
            case 'slice': return { e: 'bop', op: 'slice', args: [buf, ...numbers(0, 0, 2)], type: buf.type };
            case 'subarray': return { e: 'bop', op: 'subarray', args: [buf, ...numbers(0, 0, 2)], type: buf.type };
            case 'set': {
                if (args.length < 1) throw new NotInSubset(node, 'set takes 1 to 2 arguments');
                const from = this.expr(args[0]!);
                if (from.type.nil || (from.type.k !== 'buf' && !(from.type.k === 'list' && from.type.elem.k === 'f64'))) throw new NotInSubset(args[0]!, `set() of a ${typeName(from.type)}`);
                const [at] = numbers(1, 1, 2);
                return { e: 'bop', op: 'setAll', args: [buf, from, at ?? { e: 'const', value: 0, type: F64 }], type: VOID };
            }
            default: throw new NotInSubset(node, `typed array method '${name}' is not in this layer`);
        }
    }

    private listCall(node: ts.CallExpression): Expr | null {
        const callee = node.expression;
        if (!ts.isPropertyAccessExpression(callee)) return null;
        const receiver = this.listOf(callee.expression);
        if (!receiver) return null;
        const name = callee.name.text;
        const elem = (receiver.type as { elem: EirType }).elem;
        const n = node.arguments.length;
        const arity = (lo: number, hi: number): void => {
            if (n < lo || n > hi) throw new NotInSubset(node, `${name} takes ${lo} to ${hi} arguments`);
        };
        // The first `valued` arguments are elements, the rest numbers (a start, an end), each lowered in order.
        const op = (o: ListOp, type: EirType, valued: number): Expr => ({
            e: 'lop', op: o, type,
            args: [receiver, ...node.arguments.map((a, i) => (i < valued ? this.listValue(a, elem, `${name}'s argument`) : this.listNumber(a, `${name}'s argument`)))],
        });
        switch (name) {
            case 'forEach': case 'map': case 'filter': case 'some': case 'every': case 'find': case 'findIndex': case 'reduce': case 'sort':
                return this.listEach(node, receiver, name);
            case 'push': return node.arguments.some(ts.isSpreadElement) ? this.pushedAll(node, receiver as Expr & { type: { k: 'list' } }) : op('push', F64, n);
            case 'pop': arity(0, 0); return this.element(op('pop', elem, 0));
            case 'slice': arity(0, 2); return op('slice', receiver.type, 0);
            case 'indexOf': arity(1, 2); return op('indexOf', F64, 1);
            case 'includes': arity(1, 2); return op('includes', BOOL, 1);
            case 'fill': arity(1, 3); return op('fill', receiver.type, 1);
            case 'join': {
                arity(0, 1);
                const by: Expr = node.arguments[0] ? this.expr(node.arguments[0]) : { e: 'text', value: ',', type: STRING };
                if (by.type.k !== 'string' || (elem.k !== 'string' && (elem.k !== 'f64' || elem.nil))) throw new NotInSubset(node, `join of a ${typeName(receiver.type)}`);
                return this.lib(node, elem.k === 'string' ? 'join' : 'joinNumbers', [receiver, by], STRING);
            }
            case 'at': {
                arity(1, 1);
                return this.reading(receiver, (xs) => this.reading(this.listNumber(node.arguments[0]!, 'an index'), (i) => {
                    const whole: Expr = { e: 'call', target: { k: 'math', fn: 'trunc' }, args: [i], type: F64 };
                    const back: Expr = { e: 'bin', op: '+', l: whole, r: { e: 'lop', op: 'length', args: [xs], type: F64 }, type: F64 };
                    const zero: Expr = { e: 'const', value: 0, type: F64 };
                    const at: Expr = { e: 'select', cond: { e: 'bin', op: '!=', l: i, r: i, type: BOOL }, then: zero, type: F64,
                        otherwise: { e: 'select', cond: { e: 'bin', op: '<', l: whole, r: zero, type: BOOL }, then: back, otherwise: whole, type: F64 } };
                    return { e: 'lop', op: 'get', args: [xs, at], type: withNil(elem, (elem.nil ?? 0) | 1) };
                }));
            }
            case 'reverse': {
                arity(0, 0);
                if (!this.closures) break;
                const f = `%reverse ${typeName(receiver.type)}`;
                if (!this.closures.has(f)) this.closures.add(reversedFn(f, receiver.type as EirType & { k: 'list' }), this.title);
                return { e: 'call', target: { k: 'fn', name: f }, args: [receiver], type: receiver.type };
            }
            case 'splice': case 'shift': case 'unshift': {
                if (!this.closures) break;
                if (name === 'splice') arity(1, 100); else if (name === 'shift') arity(0, 0);
                const type = receiver.type as EirType & { k: 'list' };
                const f = `%splice ${typeName(type)}`;
                if (!this.closures.has(f)) this.closures.add(splicedFn(f, type), this.title);
                const num = (value: number): Expr => ({ e: 'const', value, type: F64 });
                const [start, count] = name === 'splice' ? node.arguments : [];
                return this.reading(receiver, (xs) => {
                    const cut = (from: Expr, many: Expr, items: readonly ts.Expression[]): Expr => ({
                        e: 'call', target: { k: 'fn', name: f }, type, args: [xs, from, many, items.some(ts.isSpreadElement) ? this.spreadList(items, type)
                            : { e: 'lop', op: 'make', args: items.map((x) => this.listValue(x, elem, 'an array element')), type }],
                    });
                    if (name === 'splice') return cut(this.listNumber(start!, 'a start'), count ? this.listNumber(count, 'a count') : num(Infinity), node.arguments.slice(2));
                    if (name === 'unshift') return { e: 'seq', first: cut(num(0), num(0), node.arguments), body: { e: 'lop', op: 'length', args: [xs], type: F64 }, type: F64 };
                    return { e: 'lop', op: 'get', args: [cut(num(0), num(1), []), num(0)], type: withNil(elem, (elem.nil ?? 0) | 1) };
                });
            }
            case 'concat': {
                if (!this.closures) break;
                // A new array: what this one holds, then each argument's elements, or the argument where it is no array.
                const type = receiver.type as EirType & { k: 'list' };
                const local: Local = { id: this.next++, name: `%l${this.next}`, type };
                this.locals.push(local);
                const xs: Expr = { e: 'read', place: { p: 'local', id: local.id }, type };
                const steps = node.arguments.map((a): Expr => {
                    if (ts.isSpreadElement(a)) throw new NotInSubset(a, 'concat of a spread');
                    const list = this.listOf(a);
                    if (list && !sameType(list.type, type)) throw new NotInSubset(a, `concat of a ${typeName(list.type)}`);
                    return list ? this.pour(list, 'keys', xs) : { e: 'lop', op: 'push', args: [xs, this.listValue(a, elem, 'an array element')], type: F64 };
                });
                const body = steps.reduceRight<Expr>((rest, first) => ({ e: 'seq', first, body: rest, type }), xs);
                return { e: 'bind', id: local.id, v: { e: 'lop', op: 'slice', args: [receiver], type }, body, type };
            }
            default: break;
        }
        throw new NotInSubset(node, `array method '${name}' is not in this layer`);
    }

    /** `e` if nothing it reads can change by the time it is read again, else a local holding it, set by `pre`. */
    private once(e: Expr, pre: Stmt[]): Expr {
        const plain = (x: Expr): boolean => x.e === 'const' || x.e === 'state' || (x.e === 'read' && x.place.p === 'local')
            || ((x.e === 'bin') && plain(x.l) && plain(x.r)) || (x.e === 'neg' && plain(x.v));
        if (plain(e)) return e;
        const local: Local = { id: this.next++, name: `%once${this.next}`, type: e.type };
        this.locals.push(local);
        pre.push({ s: 'let', id: local.id, value: e });
        return { e: 'read', place: { p: 'local', id: local.id }, type: e.type };
    }

    /** A value as JS's `+` and `${}` make it a string: ToString of a number or a boolean. */
    private toText(node: ts.Node, e: Expr): Expr {
        // A number or a boolean TypeScript takes to be there is still written as the nothing it may be.
        if (e.e === 'as' && e.v.type.nil && (e.v.type.k === 'f64' || e.v.type.k === 'bool') && e.v.e !== 'nil') return this.toText(node, e.v);
        if (e.type.k === 'string') return e;
        // Written out, nothing is the word for it.
        if (e.type.nil && (e.type.k === 'f64' || e.type.k === 'bool')) {
            const nil = e.type.nil;
            return this.reading(e, (v) => {
                const word = (which: 1 | 2, rest: Expr): Expr => (nil & which ? {
                    e: 'select', cond: { e: 'isnil', which, v, type: BOOL }, then: { e: 'text', value: which === 1 ? 'undefined' : 'null', type: STRING }, otherwise: rest, type: STRING,
                } : rest);
                return word(1, word(2, e.type.k === 'f64' ? { e: 'strop', op: 'fromNumber', args: [{ e: 'as', v, type: F64 }], type: STRING } : { e: 'strop', op: 'fromBool', args: [{ e: 'as', v, type: BOOL }], type: STRING }));
            });
        }
        const error = this.types?.errorMade() ?? null;
        if (error && sameType(withNil(e.type, 0), error)) return this.errorText(e);
        if (error && e.type.k === 'mix' && e.type.of.some((t) => sameType(t, error)) && e.type.of.every((t) => t.k !== 'obj' || sameType(t, error))) {
            return this.reading(e, (v) => ({ e: 'select', cond: { e: 'is', kinds: ['obj'], v, type: BOOL }, then: this.errorText({ e: 'pick', v, type: error }), otherwise: { e: 'mop', op: 'text', args: [v], type: STRING }, type: STRING }));
        }
        if (e.type.k === 'mix') {
            if (e.type.open || e.type.of.some((t) => t.k !== 'f64' && t.k !== 'bool' && t.k !== 'string')) throw new NotInSubset(node, `a ${typeName(e.type)} made a string`);
            return { e: 'mop', op: 'text', args: [e], type: STRING };
        }
        if (e.type.k === 'str') throw new NotInSubset(node, "a string field's text is not in compiled memory: only its id is");
        if (e.type.k === 'f64') return { e: 'strop', op: 'fromNumber', args: [e], type: STRING };
        if (e.type.k === 'bool') return { e: 'strop', op: 'fromBool', args: [e], type: STRING };
        throw new NotInSubset(node, `a ${typeName(e.type)} made a string`);
    }

    /** `s += x`. */
    private joined(s: Expr, x: ts.Expression): Expr {
        const v = this.expr(x);
        return plus(s, this.toText(x, v), [STRING, v.type]);
    }

    /** `+` with a string on either side joins; a comparison of two strings is by code unit. */
    private textBinary(node: ts.BinaryExpression, op: BinOp, l: Expr, r: Expr): Expr {
        if (op === '+') return plus(this.toText(node.left, l), this.toText(node.right, r), [l.type, r.type]);
        const cmp: Partial<Record<BinOp, StrOp>> = { '==': 'eq', '!=': 'ne', '<': 'lt', '<=': 'le', '>': 'gt', '>=': 'ge' };
        const which = cmp[op];
        if (!which) throw new NotInSubset(node, `operator '${op}' on a string`);
        // A string and a number compare as numbers in JS: a conversion this layer does not make.
        if (l.type.k !== 'string' || r.type.k !== 'string') throw new NotInSubset(node, 'a string compared with something that is not one');
        return { e: 'strop', op: which, args: [l, r], type: BOOL };
    }

    /** `s.slice(1)`, `String(x)`, `String.fromCharCode(...)`: a string call, or null when it is none. */
    private textCall(node: ts.CallExpression): Expr | null {
        const callee = node.expression;
        if (!ts.isPropertyAccessExpression(callee) && !ts.isIdentifier(callee)) return null;
        if (ts.isIdentifier(callee)) {
            if (callee.text !== 'String' || this.tryLookup('String') || this.fns.has('String')) return null;
            if (node.arguments.length !== 1) throw new NotInSubset(node, 'String(x) takes one value');
            return shown(this.toText(node.arguments[0]!, this.asked(node.arguments[0]!)));
        }
        if (ts.isIdentifier(callee.expression) && callee.expression.text === 'String' && !this.tryLookup('String')) {
            if (callee.name.text !== 'fromCharCode') throw new NotInSubset(node, `String.${callee.name.text} is not in this layer`);
            const args = node.arguments.map((a) => this.expr(a));
            if (args.some((a) => a.type.k !== 'f64')) throw new NotInSubset(node, 'String.fromCharCode takes numbers');
            return { e: 'strop', op: 'fromCharCode', args, type: STRING };
        }
        const receiver = this.textOf(callee.expression);
        if (!receiver) return null;
        const name = callee.name.text;
        const nums = (from: number): Expr[] => node.arguments.slice(from).map((a) => {
            const e = this.expr(a);
            if (e.type.k !== 'f64') throw new NotInSubset(a, `${name} takes a number here`);
            return e;
        });
        const search = (): Expr => {
            const a = node.arguments[0];
            const e = a ? this.expr(a) : null;
            if (!e || e.type.k !== 'string') throw new NotInSubset(node, `${name} takes a string to look for`);
            return e;
        };
        const arity = (lo: number, hi: number): void => {
            if (node.arguments.length < lo || node.arguments.length > hi) throw new NotInSubset(node, `${name} takes ${lo} to ${hi} arguments`);
        };
        switch (name) {
            case 'charCodeAt': case 'charAt': {
                arity(0, 1);
                const at = node.arguments.length === 0 ? [{ e: 'const', value: 0, type: F64 } as Expr] : nums(0);
                return { e: 'strop', op: name, args: [receiver, ...at], type: name === 'charAt' ? STRING : F64 };
            }
            case 'slice': arity(0, 2); return { e: 'strop', op: 'slice', args: [receiver, ...(node.arguments.length === 0 ? [{ e: 'const', value: 0, type: F64 } as Expr] : nums(0))], type: STRING };
            case 'substring': arity(1, 2); return { e: 'strop', op: 'substring', args: [receiver, ...nums(0)], type: STRING };
            case 'indexOf': case 'lastIndexOf':
                arity(1, 2);
                return { e: 'strop', op: name, args: [receiver, search(), ...nums(1)], type: F64 };
            case 'includes': case 'startsWith': case 'endsWith':
                arity(1, 2);
                return { e: 'strop', op: name, args: [receiver, search(), ...nums(1)], type: BOOL };
            case 'split': arity(1, 1); return this.lib(node, 'split', [receiver, search()], { k: 'list', elem: STRING });
            case 'replace': case 'replaceAll': {
                arity(2, 2);
                const what = search(), to = this.expr(node.arguments[1]!);
                if (to.type.k !== 'string') throw new NotInSubset(node, `${name} takes a string to put there`);
                return this.lib(node, name, [receiver, what, to], STRING);
            }
            case 'toUpperCase': case 'toLowerCase': arity(0, 0); return { e: 'strop', op: name, args: [receiver], type: STRING };
            // By the rules of whichever language the host is set to.
            case 'toLocaleUpperCase': case 'toLocaleLowerCase': throw new NotInSubset(node, `${name} depends on the language of whoever runs it: ${name.replace('Locale', '')} does not`);
            case 'trim': case 'trimStart': case 'trimEnd': arity(0, 0); return this.lib(node, name, [receiver], STRING);
            case 'padStart': case 'padEnd': {
                arity(1, 2);
                const n = this.listNumber(node.arguments[0]!, 'a length');
                const by: Expr = node.arguments[1] ? this.expr(node.arguments[1]) : { e: 'text', value: ' ', type: STRING };
                if (by.type.k !== 'string') throw new NotInSubset(node, `${name} takes a string to fill with`);
                return this.lib(node, name, [receiver, n, by], STRING);
            }
            case 'repeat': arity(1, 1); return this.lib(node, 'repeat', [receiver, ...nums(0)], STRING);
            case 'codePointAt': {
                arity(0, 1);
                return this.lib(node, 'pointAt', [receiver, ...(node.arguments.length === 0 ? [{ e: 'const', value: 0, type: F64 } as Expr] : nums(0))], withNil(F64, 1));
            }
            case 'at': arity(1, 1); return this.lib(node, 'charFrom', [receiver, ...nums(0)], withNil(STRING, 1));
            default:
                throw new NotInSubset(node, `string method '${name}' is not in this layer`);
        }
    }

    /** A call of the language's own library (lib.ts). */
    private lib(node: ts.Node, name: string, args: readonly Expr[], type: EirType): Expr {
        if (!this.closures) throw new NotInSubset(node, `${name} is not in this layer`);
        for (const f of libFns(name)) if (!this.closures.has(f.name)) this.closures.add(f, this.title);
        // A string there may be none of is what JS throws for, which a call would only find later.
        const given = args.map((a): Expr => (a.type.k === 'string' && this.mayLack(a) ? { e: 'needs', v: a, name, type: STRING } : a));
        return { e: 'call', target: { k: 'fn', name: `%lib.${name}` }, args: given, type };
    }

    /** `Number.isFinite(x)`, `isNaN(x)` and their like, or null. */
    private numberTest(node: ts.CallExpression): Expr | null {
        const callee = node.expression;
        const own = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'Number' && !this.tryLookup('Number') ? callee.name.text : null;
        const name = own ?? (ts.isIdentifier(callee) && (callee.text === 'isNaN' || callee.text === 'isFinite') && !this.tryLookup(callee.text) && !this.fns.has(this.fnName(callee)) ? callee.text : null);
        if (!name || !['isFinite', 'isNaN', 'isInteger', 'isSafeInteger'].includes(name) || node.arguments.length !== 1) return null;
        const e = this.nilExpr(node.arguments[0]!);
        const no: Expr = { e: 'const', value: false, type: BOOL };
        const both = (l: Expr, r: Expr): Expr => ({ e: 'logic', op: '&&', l, r, type: BOOL });
        const is = (op: BinOp, l: Expr, r: Expr): Expr => ({ e: 'bin', op, l, r, type: BOOL });
        const num = (value: number): Expr => ({ e: 'const', value, type: F64 });
        const math = (fn: 'abs' | 'trunc', v: Expr): Expr => ({ e: 'call', target: { k: 'math', fn }, args: [v], type: F64 });
        const test = (v: Expr): Expr => {
            const finite = is('<=', math('abs', v), num(Number.MAX_VALUE));
            return name === 'isNaN' ? is('!=', v, v) : name === 'isFinite' ? finite : name === 'isInteger' ? both(finite, is('==', math('trunc', v), v))
                : both(is('<=', math('abs', v), num(Number.MAX_SAFE_INTEGER)), is('==', math('trunc', v), v));
        };
        return this.reading(e, (v): Expr => {
            // The global ones take a number of whatever they are given; Number's are only true of one.
            if (!own) {
                if (v.type.k !== 'f64') throw new NotInSubset(node, `${name} of a ${typeName(v.type)}`);
                return test(v.type.nil ? { e: 'as', v, type: F64 } : v);
            }
            if (v.type.k === 'mix') return v.type.of.some((t) => t.k === 'f64') ? both({ e: 'is', kinds: ['num'], v, type: BOOL }, test({ e: 'pick', v, type: F64 })) : no;
            if (v.type.k !== 'f64') return no;
            return v.type.nil ? both({ e: 'not', v: { e: 'isnil', which: 3, v, type: BOOL }, type: BOOL }, test({ e: 'as', v, type: F64 })) : test(v);
        });
    }

    /** `Number(x)`, `+x`: a number as it is, true 1 and false 0, the number a string's text is, undefined NaN and null 0. */
    private toNumber(node: ts.Node, e: Expr): Expr {
        const num = (value: number): Expr => ({ e: 'const', value, type: F64 });
        // What TypeScript takes to be there is still read as the nothing it may be.
        if (e.e === 'as' && e.v.type.nil && e.v.e !== 'nil') return this.toNumber(node, e.v);
        if (e.type.k === 'f64') return e.e === 'const' ? e : { e: 'bin', op: '*', l: e.type.nil ? { e: 'as', v: e, type: F64 } : e, r: num(1), type: F64 };
        const plain = (v: Expr): Expr => {
            if (v.type.k === 'f64') return v;
            if (v.type.k === 'bool') return { e: 'select', cond: v, then: num(1), otherwise: num(0), type: F64 };
            if (v.type.k === 'string') return { e: 'strop', op: 'toNumber', args: [v], type: F64 };
            throw new NotInSubset(node, `a ${typeName(v.type)} made a number`);
        };
        const nil = e.type.nil ?? 0;
        if (!nil && e.type.k !== 'mix') return plain(e);
        if (e.type.k === 'mix' && e.type.open) throw new NotInSubset(node, `a ${typeName(e.type)} made a number`);
        return this.reading(e, (v) => {
            const none = (which: 1 | 2, value: number, rest: Expr): Expr => (nil & which ? { e: 'select', cond: { e: 'isnil', which, v, type: BOOL }, then: num(value), otherwise: rest, type: F64 } : rest);
            const some = v.type.k !== 'mix' ? plain({ e: 'as', v, type: withNil(v.type, 0) })
                : v.type.of.map((t) => [mixKind(t)!, plain({ e: 'pick', v, type: t })] as const)
                    .reduceRight<Expr | null>((rest, [kind, x]) => (rest ? { e: 'select', cond: { e: 'is', kinds: [kind], v, type: BOOL }, then: x, otherwise: rest, type: F64 } : x), null)!;
            return none(1, NaN, none(2, 0, some));
        });
    }

    /** A number for toFixed or toString, from `lo` to `hi`: as it is where that is known, and tested where it is not. */
    private digits(node: ts.Expression, lo: number, hi: number, body: (n: Expr) => Expr): Expr {
        const e = this.listNumber(node, 'a number of digits');
        if (e.e === 'const' && Math.trunc(e.value as number) >= lo && Math.trunc(e.value as number) <= hi) return body(e);
        const whole = (v: Expr): Expr => ({ e: 'call', target: { k: 'math', fn: 'trunc' }, args: [v], type: F64 });
        const num = (value: number): Expr => ({ e: 'const', value, type: F64 });
        return this.reading(whole(e), (n) => {
            const is = (op: BinOp, l: Expr, r: Expr): Expr => ({ e: 'bin', op, l, r, type: BOOL });
            const inside: Expr = { e: 'logic', op: '&&', l: is('>=', n, num(lo)), r: is('<=', n, num(hi)), type: BOOL };
            // NaN is 0.
            return { e: 'select', type: STRING, then: body(n), otherwise: this.lib(node, 'noDigits', [], STRING), cond: lo > 0 ? inside : { e: 'logic', op: '||', l: is('!=', n, n), r: inside, type: BOOL } };
        });
    }

    /** `Number(x)`, `parseInt(s, 16)`, `x.toFixed(2)`, `x.toString()`, `String.fromCodePoint(c)`; or null for another call. */
    private numberCall(node: ts.CallExpression): Expr | null {
        const callee = node.expression;
        const [first, second] = node.arguments;
        const n = node.arguments.length;
        const global = (x: ts.Expression, name: string): boolean => ts.isIdentifier(x) && x.text === name && !this.tryLookup(name) && !this.fns.has(this.fnName(x));
        const on = ts.isPropertyAccessExpression(callee) ? callee.expression : null;
        const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : '';
        if (global(callee, 'Number') && n <= 1) return first ? this.toNumber(node, this.asked(first)) : { e: 'const', value: 0, type: F64 };
        if ((name === 'parseFloat' || name === 'parseInt') && (on ? global(on, 'Number') : global(callee, name)) && n >= 1 && n <= (name === 'parseInt' ? 2 : 1)) {
            const text = this.expr(first!);
            if (text.type.k !== 'string') throw new NotInSubset(first!, `${name} of a ${typeName(text.type)}`);
            return { e: 'strop', op: name, args: second ? [text, this.listNumber(second, 'a radix')] : [text], type: F64 };
        }
        if (!on) return null;
        if (name === 'fromCodePoint' && global(on, 'String') && n >= 1) {
            return node.arguments.map((a) => this.lib(a, 'fromPoint', [this.listNumber(a, 'a code point')], STRING)).reduce((l, r) => concat(l, r));
        }
        if (name !== 'toFixed' && name !== 'toString') return null;
        const kind = this.types!.of(this.kindAt(on));
        if (!kind || !(kind.k === 'f64' || (name === 'toString' && n === 0 && (kind.k === 'bool' || kind.k === 'string')))) return null;
        if (n > 1) throw new NotInSubset(node, `${name} takes 1 argument`);
        // Of nothing it throws, before its argument is taken.
        let of = this.nilExpr(on);
        if (of.e === 'as' && of.v.type.nil && of.v.e !== 'nil') of = of.v;
        if (of.type.nil || (of.type.k === 'string' && this.mayLack(of))) of = { e: 'needs', v: of, name, type: withNil(of.type, 0) };
        if (!first && name === 'toString') return shown(this.toText(node, of));
        return this.reading(of, (v) => {
            if (!first) return { e: 'strop', op: 'toFixed', args: [v, { e: 'const', value: 0, type: F64 }], type: STRING };
            return this.digits(first, name === 'toFixed' ? 0 : 2, name === 'toFixed' ? 100 : 36, (d) => ({ e: 'strop', op: name === 'toFixed' ? 'toFixed' : 'toRadix', args: [v, d], type: STRING }));
        });
    }

    /** The value of the enum member `node` names (`Level.Error`), which is what stands there; null for anything else. */
    private enumMember(node: ts.Expression): Expr | null {
        if (!this.types || !(ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))) return null;
        const { checker } = this.types;
        // `xs[Level.Error]` is no member: what is asked for one is the enum itself.
        let of = checker.getSymbolAtLocation(node.expression);
        if (of && of.flags & ts.SymbolFlags.Alias) of = checker.getAliasedSymbol(of);
        const name = ts.isPropertyAccessExpression(node) ? node.name.text : ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : null;
        const decl = of && name !== null && of.flags & ts.SymbolFlags.Enum ? of.exports?.get(ts.escapeLeadingUnderscores(name))?.valueDeclaration : undefined;
        const value = decl && ts.isEnumMember(decl) ? checker.getConstantValue(decl) : undefined;
        return value === undefined ? null : typeof value === 'string' ? { e: 'text', value, type: STRING } : { e: 'const', value, type: F64 };
    }

    /** `Math.max(...xs)`, `Math.min(0, ...xs)`. */
    private extreme(node: ts.CallExpression, fn: 'min' | 'max'): Expr {
        const of = (x: ts.Expression): Expr => {
            if (!ts.isSpreadElement(x)) {
                const e = this.expr(x);
                if (e.type.k !== 'f64') throw new NotInSubset(x, `Math.${fn} takes numbers, not a ${typeName(e.type)}`);
                return e;
            }
            const list = this.listOf(x.expression);
            return this.lib(node, fn === 'max' ? 'largest' : 'least', [list && sameType(list.type, NUMBERS) ? list : this.spreadList([x], NUMBERS as EirType & { k: 'list' })], F64);
        };
        return node.arguments.map(of).reduce((l, r): Expr => ({ e: 'call', target: { k: 'math', fn }, args: [l, r], type: F64 }));
    }

    /** `n` as an array's length: as it is where that is known, else what throws where it is none. */
    private lengthGiven(node: ts.Node, n: Expr): Expr {
        const most = 4294967295;
        if (n.e === 'const' && Number.isInteger(n.value) && (n.value as number) >= 0 && (n.value as number) <= most) return n;
        const num = (value: number): Expr => ({ e: 'const', value, type: F64 });
        const is = (op: BinOp, l: Expr, r: Expr): Expr => ({ e: 'bin', op, l, r, type: BOOL });
        const both = (l: Expr, r: Expr): Expr => ({ e: 'logic', op: '&&', l, r, type: BOOL });
        return this.reading(n, (v) => ({
            e: 'select', then: v, otherwise: this.lib(node, 'noLength', [], F64), type: F64,
            cond: both(both(is('>=', v, num(0)), is('<=', v, num(most))), is('==', { e: 'call', target: { k: 'math', fn: 'trunc' }, args: [v], type: F64 }, v)),
        }));
    }

    /** `new Array(n)`, n places with nothing in them, `new Array()`, and `new Array(a, b)`, which is `[a, b]`; or null. */
    private newArray(node: ts.NewExpression | ts.CallExpression): Expr | null {
        if (!this.names || !ts.isIdentifier(node.expression) || node.expression.text !== 'Array' || this.tryLookup('Array') || this.fns.has(this.fnName(node.expression))) return null;
        const { checker } = this.types!;
        const list = (t: ts.Type | undefined): (EirType & { k: 'list' }) | null => {
            const some = t && checker.getNonNullableType(t);
            const x = some && checker.isArrayType(some) && !(checker.getTypeArguments(some as ts.TypeReference)[0]!.flags & ts.TypeFlags.Any) ? this.types!.of(some) : null;
            return x?.k === 'list' ? x : null;
        };
        // `new Array(n).fill(0)`: of what the whole is wanted as, or of what fills it.
        const p = node.parent, call = p.parent;
        const fills = ts.isPropertyAccessExpression(p) && p.name.text === 'fill' && ts.isCallExpression(call) && call.expression === p && call.arguments[0] ? call : null;
        const filler = fills && this.types!.of(checker.getBaseTypeOfLiteralType(checker.getTypeAtLocation(fills.arguments[0]!)));
        const type = list(checker.getContextualType(node)) ?? list(checker.getTypeAtLocation(node)) ?? (fills && list(checker.getContextualType(fills)))
            ?? (filler && !filler.nil && mayHold(filler) ? { k: 'list', elem: filler } as EirType & { k: 'list' } : null);
        if (!type) throw new NotInSubset(node, 'an array whose elements have no type written (`new Array<number>(n)`)');
        const given = node.arguments ?? [];
        const made: Expr = { e: 'lop', op: 'make', args: [], type };
        if (given.length === 0) return made;
        if (given.length > 1) return given.some(ts.isSpreadElement) ? this.spreadList(given, type) : { ...made, args: given.map((x) => this.listValue(x, type.elem, 'an array element')) };
        const n = this.lengthGiven(node, this.listNumber(given[0]!, 'an array\'s length'));
        const local: Local = { id: this.next++, name: `%a${this.next}`, type };
        this.locals.push(local);
        const xs: Expr = { e: 'read', place: { p: 'local', id: local.id }, type };
        return { e: 'bind', id: local.id, v: made, body: { e: 'seq', first: { e: 'lop', op: 'setLength', args: [xs, n], type: VOID }, body: xs, type }, type };
    }

    /** `args` with each tuple spread among them as what it holds. */
    private apart(args: readonly ts.Expression[], body: (xs: readonly Expr[]) => Expr, done: readonly Expr[] = []): Expr {
        const [a, ...rest] = args;
        if (!a) return body(done);
        if (!ts.isSpreadElement(a)) return this.reading(this.expr(a), (v) => this.apart(rest, body, [...done, v]));
        const tuple = this.tupleAt(a.expression);
        const of = tuple && this.objOf(a.expression);
        if (!of) throw new NotInSubset(a, 'a spread of an array of no known length');
        return this.reading(of, (o) => tuple.fields.reduceRight<(xs: readonly Expr[]) => Expr>((next, [n, type]) => (xs) => this.reading({ e: 'oop', op: 'get', args: [o], field: n, type }, (v) => next([...xs, v])),
            (xs) => this.apart(rest, body, xs))(done));
    }

    /** `o[k]` of an object of fields, `k` of a type naming some of them: whichever it is; null for any other. */
    private fieldAt(node: ts.ElementAccessExpression): Expr | null {
        if (!this.names) return null;
        const t = this.types!.of(this.kindAt(node.expression));
        const def = t?.k === 'obj' ? this.types!.structs.get(t.name)! : null;
        if (!def || def.tuple || def.fn || def.family) return null;
        const key = this.kindAt(node.argumentExpression);
        const names = (key.isUnion() ? key.types : [key]).map((k) => (k.isStringLiteral() || k.isNumberLiteral() ? k.value : null));
        const fields = names.map((n) => def.fields.find(([f]) => f === String(n))?.[1]);
        if (names.length === 0 || names.some((n) => n === null) || fields.some((f) => !f || f.k === 'struct')) return null;
        const get = (o: Expr, i: number): Expr => ({ e: 'oop', op: 'get', args: [o], field: String(names[i]), type: fields[i]! });
        if (names.length === 1) return get(this.receiver(node.expression, String(names[0])), 0);
        const all = fields.every((f) => sameType(f!, fields[0]!)) ? fields[0]! : mixOf(fields as EirType[]);
        if (!all) throw new NotInSubset(node, 'a field of any of several types this layer cannot tell apart');
        const type = withNil(all, (all.nil ?? 0) | 1);
        return this.reading(this.receiver(node.expression, node.argumentExpression.getText()), (o) => this.reading(this.expr(node.argumentExpression), (k) => {
            const some = names.reduceRight<Expr>((rest, n, i) => ({
                e: 'select', type, cond: this.equal(node, k, typeof n === 'string' ? { e: 'text', value: n, type: STRING } : { e: 'const', value: n!, type: F64 }),
                then: this.fit(node, get(o, i), type), otherwise: rest,
            }), { e: 'nil', which: 1, type });
            // One of none of the names its type says: JS has undefined there.
            return (all.nil ?? 0) & 1 || all.k === 'mix' ? { e: 'as', v: some, type: all } : { e: 'needs', v: some, name: node.argumentExpression.getText(), type: all };
        }));
    }

    /** The typed array an expression names, as a place, or null when it names none. */
    private arrayLocal(node: ts.Expression): Place | null {
        while (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) node = node.expression;
        if (!ts.isIdentifier(node)) return null;
        const l = this.tryLookup(node.text);
        const view = l && (l.type.k === 'array' ? l : this.viewOf.get(l.id));
        return view ? { p: 'local', id: view.id } : null;
    }

    private arrayIndex(node: ts.ElementAccessExpression): Expr {
        const index = this.expr(node.argumentExpression);
        if (index.type.k !== 'f64') throw new NotInSubset(node.argumentExpression, 'an array index must be a number');
        return index;
    }

    /** An element's write as a statement: where its array may be nothing, JS looks once the key and the value are taken. */
    private written(pre: Stmt[], write: Expr & { e: 'lop' | 'bop' }): Stmt[] {
        const [o, ...rest] = write.args;
        if (o!.e !== 'needs' || !o!.write) return [...pre, { s: 'do', value: write }];
        const v = this.once(o!.v, pre);
        const args = rest.map((x) => this.once(x, pre));
        return [...pre, { s: 'do', value: { ...write, args: [{ ...o!, v } as Expr, ...args] } as Expr }];
    }

    /** `a[i] = v`, `a[i] += v`, `a[i]++` — a store, or null when the target is no array element. */
    private elementWrite(node: ts.Expression): Stmt[] | null {
        const unary = (ts.isPostfixUnaryExpression(node) || ts.isPrefixUnaryExpression(node))
            && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken);
        let target: ts.Expression | null = unary ? (node as ts.PrefixUnaryExpression).operand
            : ts.isBinaryExpression(node) ? node.left : null;
        // `a[i]! += v`: under noUncheckedIndexedAccess the target is written with a `!`.
        while (target && (ts.isParenthesizedExpression(target) || ts.isNonNullExpression(target))) target = target.expression;
        const entry = target && this.entryWrite(node, target, unary);
        if (entry) return entry;
        if (target && ts.isPropertyAccessExpression(target)) {
            const any = this.names && !unary && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken ? this.virtual(target, 'set') : null;
            if (any) return [{ s: 'do', value: this.callFn(node, any.name, [(node as ts.BinaryExpression).right], any.receiver, true) }];
            const setter = this.names?.setter(target.name);
            if (setter || this.names?.entry(target.name)?.kind === 'get') {
                if (!setter) throw new NotInSubset(node, `'${target.name.text}' has no setter`);
                if (unary || !ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) {
                    throw new NotInSubset(node, `'${target.name.text}' is read and written through accessors in one operation`);
                }
                return [{ s: 'do', value: this.callFn(node, this.use(target, setter), [node.right], [this.receiver(target.expression, target.name.text)], true) }];
            }
            const o = this.objOf(target.expression);
            if (o) return this.fieldWrite(node, target, o, unary, target.name.text);
        }
        const variable = target && this.moduleVar(target);
        if (variable) return this.fieldWrite(node, target!, variable.of, unary, variable.name);
        if (target && ts.isPropertyAccessExpression(target) && target.name.text === 'length') return this.lengthWrite(node, target, unary);
        if (!target || !ts.isElementAccessExpression(target)) return null;
        const pre: Stmt[] = [];
        const reads = unary || (ts.isBinaryExpression(node) && node.operatorToken.kind !== ts.SyntaxKind.EqualsToken);
        const tuple = this.tupleAt(target.expression);
        if (tuple) {
            const at = this.indexAt(target.argumentExpression);
            if (at === null || at >= tuple.fields.length) throw new NotInSubset(target, 'an element of a tuple is written at an index known here');
            return this.fieldWrite(node, target, this.objOf(target.expression)!, unary, String(at));
        }
        const arr = this.arrayLocal(target.expression);
        if (!arr) {
            const buf = this.bufOf(target.expression);
            if (buf) {
                const b = reads ? this.once(buf, pre) : buf;
                const at = this.listNumber(target.argumentExpression, 'an array key');
                const i = reads ? this.once(at, pre) : at;
                const value = this.writtenValue(node, unary, { e: 'bop', op: 'get', args: [b, i], type: F64 }, 'an array element');
                return this.written(pre, { e: 'bop', op: 'set', args: [b, i, value], type: VOID });
            }
            const list = this.listOf(target.expression);
            if (!list) return null;
            // The array and the key, each taken once, as JS takes them, though read and written.
            const xs = reads ? this.once(list, pre) : list;
            const key = this.listNumber(target.argumentExpression, 'an array key');
            const k = reads ? this.once(key, pre) : key;
            const elem = (list.type as { elem: EirType }).elem;
            let value: Expr;
            if (reads && (elem.nil || elem.k === 'mix')) {
                value = this.fit(node, this.stepped(node, unary, this.narrowed(target, { e: 'lop', op: 'get', args: [xs, k], type: withNil(elem, (elem.nil ?? 0) | 1) }), 'an array element'), elem);
            } else if (elem.k === 'f64' && !elem.nil) {
                value = this.writtenValue(node, unary, { e: 'lop', op: 'get', args: [xs, k], type: F64 }, 'an array element');
            } else if (elem.k === 'string' && !unary && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken) {
                // The element read (undefined, if not there, joins as "undefined"), then joined.
                value = this.joined({ e: 'lop', op: 'get', args: [xs, k], type: STRING }, node.right);
            } else {
                if (reads || !ts.isBinaryExpression(node)) throw new NotInSubset(node, `an element that is a ${typeName(elem)} is only assigned`);
                value = this.listValue(node.right, elem, 'an array element');
            }
            return this.written(pre, { e: 'lop', op: 'set', args: [xs, k, value], type: VOID });
        }
        const index = reads ? this.once(this.arrayIndex(target), pre) : this.arrayIndex(target);
        // Read back from the array, not from the value written: a store converts,
        // so `a[i] += 1` on a Uint8Array at 255 reads 255 and stores 0.
        const current: Expr = { e: 'index', arr, index, type: F64 };
        return [...pre, { s: 'store', arr, index, value: this.writtenValue(node, unary, current, 'an array element') }];
    }

    /** What `x = v`, `x += v` or `x++` writes, given what `x` reads now. */
    private writtenValue(node: ts.Expression, unary: boolean, current: Expr, what: string): Expr {
        if (unary) {
            const op = (node as ts.PrefixUnaryExpression).operator === ts.SyntaxKind.PlusPlusToken ? '+' : '-';
            return { e: 'bin', op, l: current, r: { e: 'const', value: 1, type: F64 }, type: F64 };
        }
        const bin = node as ts.BinaryExpression;
        const compound = COMPOUND.get(bin.operatorToken.kind);
        const right = this.expr(bin.right);
        if (right.type.k !== 'f64') throw new NotInSubset(bin.right, `${what} is assigned a number`);
        if (compound) return { e: 'bin', op: compound, l: current, r: right, type: F64 };
        if (bin.operatorToken.kind === ts.SyntaxKind.EqualsToken) return right;
        throw new NotInSubset(node, `'${tokenText(bin.operatorToken.kind)}' is not an assignment this subset lowers`);
    }

    /** `xs.length = n`, `xs.length -= 1`: an array's length set, or null when it is no array of numbers. */
    private lengthWrite(node: ts.Expression, target: ts.PropertyAccessExpression, unary: boolean): Stmt[] | null {
        const list = this.listOf(target.expression);
        if (!list) {
            if (this.arrayLocal(target.expression)) throw new NotInSubset(node, 'a typed array\'s length is fixed');
            return null;
        }
        const pre: Stmt[] = [];
        const reads = unary || (ts.isBinaryExpression(node) && node.operatorToken.kind !== ts.SyntaxKind.EqualsToken);
        const xs = reads ? this.once(list, pre) : list;
        const value = this.writtenValue(node, unary, { e: 'lop', op: 'length', args: [xs], type: F64 }, 'a length');
        return [...pre, { s: 'do', value: { e: 'lop', op: 'setLength', args: [xs, this.closures ? this.lengthGiven(node, value) : value], type: VOID } }];
    }

    /** What `x += v` or `x++` writes, `current` what `x` is now: joined where it is a string. */
    private stepped(node: ts.Expression, unary: boolean, current: Expr, what: string): Expr {
        if (current.type.k === 'string' && !unary && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken) return this.joined(current, node.right);
        if (current.type.k !== 'f64') throw new NotInSubset(node, `${what} is a ${typeName(current.type)}, only assigned`);
        return this.writtenValue(node, unary, current, what);
    }

    private plainAssignment(node: ts.BinaryExpression): Stmt {
        const compound = COMPOUND.get(node.operatorToken.kind);
        const target = this.place(node.left);
        this.refuseBareResourceWrite(node.left, target);
        if (compound) {
            const type = this.placeType(node.left);
            if (type.k === 'str') {
                throw new NotInSubset(node, `'${tokenText(node.operatorToken.kind)}' on a string needs a heap; `
                    + 'compiled code only assigns a string literal', 'permanent');
            }
            if (type.k === 'string') {
                if (compound !== '+') throw new NotInSubset(node, `'${tokenText(node.operatorToken.kind)}' on a string`);
                const read = this.narrowed(node.left, { e: 'read', place: target, type });
                return { s: 'assign', target, value: this.fit(node, this.joined(read, node.right), type) };
            }
            const read = this.narrowed(node.left, { e: 'read', place: target, type });
            if (type.k === 'mix') return { s: 'assign', target, value: this.fit(node, this.stepped(node, false, read, 'it'), type) };
            const r = this.expr(node.right);
            const value: Expr = { e: 'bin', op: compound, l: read, r, type: withNil(type, 0) };
            return { s: 'assign', target, value: this.fit(node, value, type) };
        }
        if (node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) {
            throw new NotInSubset(node, `'${tokenText(node.operatorToken.kind)}' is not an assignment this subset lowers`);
        }
        // Resolved for its REFUSALS: a plain `=` needs no read, so a field no
        // declared shape has reached the IR verifier rather than being refused
        // here, which coverage.test.ts calls a frontend bug.
        const targetType = this.placeType(node.left);
        if (targetType.k === 'struct' || targetType.k === 'array') {
            throw new NotInSubset(node, `${targetType.k === 'struct' ? 'an object' : 'an array'} is not replaced whole; assign its fields`);
        }
        const written = this.nilExprFor(node.right, targetType, target.p === 'local');
        const value = targetType.k === 'str' ? fieldString(written) : this.types && !sameType(written.type, targetType) && (targetType.k === 'mix' || this.fnOf(targetType) !== null) || this.types && !sameType(written.type, targetType) && sameType(withNil(written.type, 0), withNil(targetType, 0)) || written.e === 'nil'
            ? this.fit(node.right, written, targetType) : written;
        if (targetType.k === 'str' && target.p === 'field' && !isLiteralString(value)) {
            throw new NotInSubset(node, 'a string field is assigned something other than a literal; '
                + 'compiled code never copies a string, so the engine can drop one no field holds', 'permanent');
        }
        return { s: 'assign', target, value };
    }

    /**
     * `transform.position = { x: a, y: b, z: c }` — a composite field written whole, as one store per member.
     *
     * Every member must be given: a member the literal leaves out is `undefined` in the interpreter, which no
     * store can reproduce. The values are all read before any is stored, in the literal's order, as JS evaluates
     * the object before the assignment: `p = { x: p.y, y: p.x }` swaps.
     */
    private compositeAssign(node: ts.BinaryExpression, literal: ts.ObjectLiteralExpression): Stmt[] {
        const target = this.place(node.left);
        if (target.p !== 'field') {
            throw new NotInSubset(node, 'only a field can be assigned an object literal here', 'permanent');
        }
        this.refuseBareResourceWrite(node.left, target);
        const base = this.locals.find((l) => l.id === (target.base as { p: 'local'; id: number }).id)!;
        const key = target.path.join('.');
        const shape = base.type.k === 'comp' || base.type.k === 'res' ? this.comps.get(base.type.name) : undefined;
        const members = shape
            ? [...shape.fields.keys()].filter((f) => f.startsWith(`${key}.`)).map((f) => f.slice(key.length + 1))
            : [];
        // Not a composite: whatever placeType says about the field is the honest refusal.
        if (members.length === 0 || members.some((m) => m.includes('.'))) {
            this.placeType(node.left);
            throw new NotInSubset(node, `'${base.name}.${key}' is not a composite field an object literal can fill`);
        }
        const given = new Map<string, ts.Expression>();
        for (const prop of literal.properties) {
            let name: string, value: ts.Expression;
            if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) [name, value] = [prop.name.text, prop.initializer];
            else if (ts.isShorthandPropertyAssignment(prop)) [name, value] = [prop.name.text, prop.name];
            else throw new NotInSubset(prop, 'a member must be `name: value`');
            if (!members.includes(name)) throw new NotInSubset(prop, `'${base.name}.${key}' has no member '${name}'`);
            given.set(name, value);
        }
        const missing = members.filter((m) => !given.has(m));
        if (missing.length > 0) {
            throw new NotInSubset(node, `'${base.name}.${key}' is written whole but '${missing.join("', '")}' is not given:`
                + ' the interpreter would store undefined there', 'permanent');
        }
        const out: Stmt[] = [];
        const temps = new Map<string, number>();
        for (const [member, value] of given) {
            const want = this.placeTypeOf(node.left, base, `${key}.${member}`);
            const v = want.k === 'str' ? fieldString(this.expr(value)) : this.expr(value);
            if (v.type.k !== want.k) throw new NotInSubset(value, `'${key}.${member}' takes a ${want.k}, not a ${v.type.k}`);
            const temp = this.define(`_${member}${this.next}`, v.type);
            out.push({ s: 'let', id: temp.id, value: v });
            temps.set(member, temp.id);
        }
        for (const member of members) {
            const id = temps.get(member)!;
            const type = this.locals.find((l) => l.id === id)!.type;
            out.push({ s: 'assign', target: { ...target, path: [...target.path, member] }, value: { e: 'read', place: { p: 'local', id }, type } });
        }
        return out;
    }

    /** A leaf's type by its path on a component or resource local, with placeType's refusals. */
    private placeTypeOf(node: ts.Node, base: Local, key: string): EirType {
        if (this.openComps.has((base.type as { name: string }).name)) return F64;
        const shape = this.comps.get((base.type as { name: string }).name);
        const f = shape?.fields.get(key);
        if (!f) throw new NotInSubset(node, `'${(base.type as { name: string }).name}' has no field '${key}'`);
        return this.leafType(node, `${(base.type as { name: string }).name}.${key}`, f);
    }

    /**
     * A write straight into a resource, outside `modify`, is refused.
     *
     * One line, two meanings: this side lowers a write, and the interpreter sets
     * a field on the ResMut WRAPPER that no reader of the world sees.
     */
    private refuseBareResourceWrite(node: ts.Expression, target: Place): void {
        if (this.inModify > 0) return;
        let root: ts.Expression = node;
        while (ts.isPropertyAccessExpression(root)) root = root.expression;
        if (ts.isIdentifier(root)) { const bound = this.tryLookup(root.text); if (bound && this.views.has(bound)) return; }
        if (this.resourceGet(root)) return;
        let base = target;
        while (base.p === 'field') base = base.base;
        const local = this.locals.find((l) => l.id === base.id);
        if (local?.type.k !== 'res' || [...this.moduleLocals.values()].includes(local)) return;
        throw new NotInSubset(node, `'${local.name}' is a resource, and a bare write to one is a `
            + 'no-op in the interpreter — write it as '
            + `${local.name}.modify((v) => { ... }), which both roads lower the same`);
    }

    /** A place is a local, or a dotted path from one. Nothing else is addressable. */
    private place(node: ts.Expression): Place {
        if (ts.isIdentifier(node)) {
            if (this.consts.has(node.text) && !this.inScope(node.text)) {
                throw new NotInSubset(node, `'${node.text}' is a constant and cannot be assigned`);
            }
            const shared = this.moduleField(node);
            if (shared) return shared;
            const table = this.tableLocal(node);
            if (table) return { p: 'local', id: table.id };
            return { p: 'local', id: this.lookup(node, node.text).id };
        }
        if (!ts.isPropertyAccessExpression(node)) {
            throw new NotInSubset(node, 'only a name or a dotted path can be read or assigned here');
        }
        const path: string[] = [];
        let cur: ts.Expression = node;
        while (ts.isPropertyAccessExpression(cur)) {
            path.unshift(cur.name.text);
            cur = cur.expression;
        }
        // `time.get().scale`: the resource object itself, as `const t = time.get()` binds it.
        const viewed = this.resourceGet(cur);
        if (viewed) return { p: 'field', base: { p: 'local', id: viewed.id }, path };
        if (!ts.isIdentifier(cur)) throw new NotInSubset(node, 'a dotted path must start at a declared name');
        // `session.paused`: a member of a module object, one field of its module's resource.
        if (this.isShared(cur)) {
            let first: ts.Expression = node;
            while (ts.isPropertyAccessExpression(first) && first.expression !== cur) first = first.expression;
            const shared = ts.isPropertyAccessExpression(first) && ts.isIdentifier(first.name) ? this.moduleField(cur, first.name) : null;
            if (shared) {
                if (path.length > 1) throw new NotInSubset(node, `'${cur.text}.${path[0]}' is a number or a boolean, with no fields`);
                return shared;
            }
        }
        if (this.consts.has(cur.text) && !this.inScope(cur.text)) {
            throw new NotInSubset(node, `'${cur.text}' is a constant and cannot be assigned`);
        }
        return { p: 'field', base: { p: 'local', id: this.lookup(cur, cur.text).id }, path };
    }

    /**
     * The type a place reads as. A component or resource field must exist in the
     * declared shape — this is where a typo stops being a runtime undefined.
     */
    private placeType(node: ts.Expression): EirType {
        const place = this.place(node);
        if (place.p === 'local') {
            return this.locals.find((l) => l.id === place.id)!.type;
        }
        const base = this.locals.find((l) => l.id === (place.base as { p: 'local'; id: number }).id)!;
        const key = place.path.join('.');
        if (base.type.k === 'comp') {
            if (this.openComps.has(base.type.name)) return F64;
            const shape = this.comps.get(base.type.name);
            if (!shape) throw new NotInSubset(node, `no declared shape for component '${base.type.name}'`);
            const f = shape.fields.get(key);
            if (!f) throw new NotInSubset(node, `'${base.type.name}' has no field '${key}'`);
            return this.leafType(node, `${base.type.name}.${key}`, f);
        }
        if (base.type.k === 'res') {
            const shape = this.comps.get(base.type.name);
            const f = shape?.fields.get(key);
            if (!f && shape?.declared?.includes(place.path[0]!)) {
                throw new NotInSubset(node, `resource '${base.type.name}' keeps '${place.path[0]}' on the host: `
                    + 'only its number, boolean and string fields are in the block compiled code reads');
            }
            if (!f) throw new NotInSubset(node, `resource '${base.type.name}' has no field '${key}'`);
            return this.leafType(node, `${base.type.name}.${key}`, f);
        }
        if (base.type.k === 'struct' && this.types) {
            let t: EirType = base.type;
            for (const key of place.path) {
                const def: StructDef | undefined = t.k === 'struct' ? this.types.structs.get(t.name) : undefined;
                const field: readonly [string, EirType] | undefined = def?.fields.find(([n]) => n === key);
                if (!field) throw new NotInSubset(node, `'${base.name}' has no field '${place.path.join('.')}'`);
                t = field[1];
            }
            return t;
        }
        throw new NotInSubset(node, `'${base.name}' has no fields to read`);
    }

    /**
     * The EIR type a stored leaf reads as, or a refusal naming its encoding. An
     * integer leaf is `pending`: what is missing is an EIR integer type, without
     * which the two sides could not agree — C narrowing an out-of-range double
     * is undefined where JS wraps.
     */
    private leafType(node: ts.Node, where: string, f: FieldSpec): EirType {
        void node; void where;
        // An integer leaf reads as the double it is, exactly; what may be written to one is checked once the whole
        // body is lowered (`checkIntegerWrites`).
        return f.type;
    }

    /** The leaf a field place names, or null for a local or a place no declared shape has. */
    private leafOf(place: Place): FieldSpec | null {
        if (place.p !== 'field' || place.base.p !== 'local') return null;
        const id = place.base.id;
        const base = this.locals.find((l) => l.id === id);
        if (base?.type.k !== 'comp' && base?.type.k !== 'res') return null;
        return this.comps.get(base.type.name)?.fields.get(place.path.join('.')) ?? null;
    }

    /**
     * Every write to an integer leaf (u8, u32, i32) is of a whole number the body shows is in the leaf's range: an
     * integer leaf's own value, a literal, or a local holding only those, through `?:`. Each road converts any
     * other number its own way (a typed array's wrap, a binding's check), so the compiled code writes none of them.
     */
    private checkIntegerWrites(body: readonly Stmt[], fn: ts.Node): void {
        const writes = new Map<number, (Expr | null)[]>();
        const stores: { s: Stmt & { s: 'assign' }; leaf: FieldSpec }[] = [];
        const walk = (list: readonly Stmt[]): void => {
            for (const s of list) {
                switch (s.s) {
                    case 'let': writes.set(s.id, [...(writes.get(s.id) ?? []), s.value]); break;
                    case 'random': writes.set(s.id, [...(writes.get(s.id) ?? []), null]); break;
                    case 'assign': {
                        if (s.target.p === 'local') { writes.set(s.target.id, [...(writes.get(s.target.id) ?? []), s.value]); break; }
                        const leaf = this.leafOf(s.target);
                        if (leaf && INT_RANGE[leaf.enc]) stores.push({ s, leaf });
                        break;
                    }
                    case 'if': walk(s.then); walk(s.otherwise); break;
                    case 'while': case 'rowLoop': walk(s.body); break;
                    default: break;
                }
            }
        };
        walk(body);
        if (stores.length === 0) return;
        // Bottom (no write seen yet) is absent; null is "not shown to be a whole number in any range".
        const span = new Map<number, Span | null>();
        const of = (e: Expr): Span | null | undefined => {
            switch (e.e) {
                case 'const': return typeof e.value === 'number' && Number.isInteger(e.value) && !Object.is(e.value, -0) ? [e.value, e.value] : null;
                case 'read': {
                    if (e.place.p === 'local') return span.has(e.place.id) ? span.get(e.place.id) : writes.has(e.place.id) ? undefined : null;
                    const leaf = this.leafOf(e.place);
                    return (leaf && INT_RANGE[leaf.enc]) ?? null;
                }
                case 'select': return joinSpan(of(e.then), of(e.otherwise));
                default: return null;
            }
        };
        for (let changed = true; changed;) {
            changed = false;
            for (const [id, values] of writes) {
                let now: Span | null | undefined;
                for (const v of values) now = joinSpan(now, v === null ? null : of(v));
                if (now === undefined) continue;
                const had = span.has(id);
                const old = span.get(id);
                const merged = had ? joinSpan(old, now)! : now;
                if (!had || (merged === null) !== (old === null) || (merged && old && (merged[0] !== old[0] || merged[1] !== old[1]))) {
                    span.set(id, merged);
                    changed = true;
                }
            }
        }
        for (const { s, leaf } of stores) {
            const [lo, hi] = INT_RANGE[leaf.enc]!;
            const r = of(s.value);
            if (r && r[0] >= lo && r[1] <= hi) continue;
            throw new NotInSubset(this.origins.get(s) ?? fn, `'${s.target.p === 'field' ? s.target.path.join('.') : ''}' is stored as `
                + `${leaf.enc}, and compiled code writes one only a whole number in [${lo}, ${hi}] it can show: an integer `
                + 'field\'s value, a literal, or a local holding only those — each road converts any other its own way');
        }
    }

    /**
     * `Math.abs(x)` and friends. Only the operations ECMAScript specifies to the
     * bit: sin/cos/tan/exp/log/pow are implementation-defined, so a native
     * backend and the interpreter would be free to disagree — and a pixel gate
     * would go red on trig rather than on a bug.
     */
    /** The module's name for the function `id` names. */
    private fnName(id: ts.Identifier): string {
        if (!this.names) return id.text;
        const entry = this.names.entry(id);
        return entry?.kind === 'fn' ? this.use(id, entry) : `(${id.text})`;
    }

    /** The function `entry` is compiled as where `node` names it: of a generic one, for the types it is used with there. */
    private use(node: ts.Node, entry: Entry): string {
        if (!this.uses) return entry.name;
        return this.uses.name(node, entry) ?? `${UNBOUND}'${entry.name}' is generic, and used here with a type this layer does not hold, or one made of the type it is used with already`;
    }

    /** `o.m` as a class's method and what it is called on, or a static one; null when `callee` is neither. */
    private memberCall(callee: ts.Expression): { name: string; receiver: Expr[] } | null {
        if (!this.names || !ts.isPropertyAccessExpression(callee)) return null;
        const any = this.virtual(callee, 'method');
        if (any) return any;
        const entry = this.names.entry(callee.name);
        if (!entry || !entry.cls) return null;
        if (entry.kind === 'static') return { name: this.use(callee, entry), receiver: [] };
        if (entry.kind !== 'method') return null;
        return { name: this.use(callee, entry), receiver: [this.receiver(callee.expression, callee.name.text)] };
    }

    /** Member `at` names of an instance of a class of a tree: `super.m`, the one there is, or whichever the instance's class has; null for any other. */
    private virtual(at: ts.PropertyAccessExpression, kind: 'method' | 'get' | 'set'): { name: string; receiver: Expr[] } | null {
        const names = this.names!;
        const declared = names.memberNamed(at.name, kind);
        if (!declared || !names.treeOf(declared)) return null;
        const { checker } = this.types!;
        if (at.expression.kind === ts.SyntaxKind.SuperKeyword) {
            const entry = kind === 'set' ? names.setter(at.name) : names.entry(at.name);
            if (!entry) throw new NotInSubset(at, `super.${at.name.text} has no body`);
            let holder: ts.Node = at;
            while (!ts.isClassDeclaration(holder)) holder = holder.parent;
            return { name: this.uses!.nameOn(checker.getTypeAtLocation(holder), entry) ?? entry.name, receiver: [this.thisOf(at)] };
        }
        const on = checker.getNonNullableType(checker.getTypeAtLocation(at.expression));
        const self = (on as { readonly isThisType?: boolean }).isThisType ? checker.getBaseConstraintOfType(on) ?? on : on;
        const cls = names.classOf(self)?.decl ?? declared;
        const receiver = [this.receiver(at.expression, at.name.text)];
        const named = [...names.kindsOf(cls, at.name.text, kind)].map(([e, kinds]) => ({
            name: this.uses!.nameOn(self, e) ?? this.uses!.nameOn(checker.getTypeAtLocation(e.cls!), e) ?? e.name, kinds,
        }));
        if (named.length === 0) throw new NotInSubset(at, `'${at.name.text}' of ${cls.name!.text}, which no class of the module gives a body`);
        if (named.length === 1) return { name: named[0]!.name, receiver };
        const name = `%any ${kind} ${at.name.text} ${named.map((n) => `${n.name}:${n.kinds.join('.')}`).join(' ')}`;
        if (!this.closures!.has(name)) this.closures!.add(this.dispatch(at, name, named), this.title);
        this.dispatched.set(name, this.closures!.of(name));
        return { name, receiver };
    }

    /** What picks a member by the object's class, by name: called as the module's functions are. */
    private readonly dispatched = new Map<string, EirFn>();

    /** `this`, where `node` stands. */
    private thisOf(node: ts.Node): Expr {
        const said = ts.factory.createThis();
        (said as { parent: ts.Node }).parent = ts.factory.createParenthesizedExpression(said);
        (said.parent as { parent: ts.Node }).parent = node;
        return this.expr(said);
    }

    /** The one of `all` the object's class has, called with what it is given. */
    private dispatch(node: ts.Node, name: string, all: readonly { readonly name: string; readonly kinds: readonly number[] }[]): EirFn {
        const fns = all.map(({ name: n }) => {
            const f = this.fns.get(n);
            if (!f) throw new NotInSubset(node, `'${n}' cannot be lowered: ${this.fnFailures.get(n) ?? 'not lowered'}`);
            return f;
        });
        const most = fns.reduce((a, f) => (f.params.length > a.params.length ? f : a));
        const params = most.params.map((p, i): Local => {
            // One that takes fewer may be given fewer.
            const nil = fns.reduce((n, f) => n | (f.params[i] ? f.params[i]!.type.nil ?? 0 : 1), 0);
            return { id: i, name: i === 0 ? 'this' : `p${i}`, type: p.type.k === 'array' ? p.type : withNil(p.type, nil) };
        });
        const rets = fns.map((f) => f.ret);
        const ret = rets.some((t) => t.k === 'void') ? VOID
            : rets.reduce<EirType | null>((a, t) => (a && sameType(withNil(a, 0), withNil(t, 0)) ? withNil(a, (a.nil ?? 0) | (t.nil ?? 0)) : null), rets[0]!);
        if (!ret) throw new NotInSubset(node, 'a method that answers another type in a class that extends its own');
        const kind: Local = { id: params.length, name: 'kind', type: F64 };
        const locals = [kind];
        const read = (l: Local): Expr => ({ e: 'read', place: { p: 'local', id: l.id }, type: l.type });
        const run = (f: EirFn): Stmt[] => {
            const args = f.params.map((p, i): Expr => {
                const v = read(params[i]!);
                if (sameType(v.type, p.type)) return v;
                if (!sameType(withNil(v.type, 0), withNil(p.type, 0))) throw new NotInSubset(node, 'a method that takes another type in a class that extends its own');
                return isRef(p.type) && !p.type.nil ? { e: 'needs', v, name: 'an argument', type: p.type } : { e: 'as', v, type: p.type };
            });
            const call: Expr = { e: 'call', target: { k: 'fn', name: f.name }, args, type: f.ret };
            if (ret.k !== 'void') return [{ s: 'return', value: this.fit(node, call, ret, 'what a method answers') }];
            if (f.ret.k === 'void') return [{ s: 'do', value: call }, { s: 'return', value: null }];
            const l: Local = { id: params.length + locals.length, name: `drop${locals.length}`, type: f.ret };
            locals.push(l);
            return [{ s: 'let', id: l.id, value: call }, { s: 'return', value: null }];
        };
        // The commonest last: what is left when it is of none of the others.
        const order = [...all.keys()].sort((a, b) => all[a]!.kinds.length - all[b]!.kinds.length);
        const is = (kinds: readonly number[]): Expr => kinds.map((k): Expr => ({ e: 'bin', op: '==', l: read(kind), r: { e: 'const', value: k, type: F64 }, type: BOOL }))
            .reduce((l, r) => ({ e: 'logic', op: '||', l, r, type: BOOL }));
        const body = order.reduceRight<Stmt[]>((rest, k) => (rest.length === 0 ? run(fns[k]!) : [{ s: 'if', cond: is(all[k]!.kinds), then: run(fns[k]!), otherwise: rest }]), []);
        return { name, params, locals, body: [{ s: 'let', id: kind.id, value: { e: 'oop', op: 'get', args: [read(params[0]!)], field: KIND, type: F64 } }, ...body], ret };
    }

    /** What a member named `name` of a class is read of: where it is nothing, JS throws before anything else runs. */
    private receiver(node: ts.Expression, name: string): Expr {
        const e = this.nilExpr(node);
        if (e.type.k !== 'obj') throw new NotInSubset(node, `'${name}' of a ${typeName(e.type)}`);
        return e.e === 'read' && e.place.p === 'local' && e.place.id === this.self?.id ? e : { e: 'needs', v: e, name, type: withNil(e.type, 0) };
    }

    /** A call of the module's function `name`, `lead` its arguments before those `given`. */
    private callFn(node: ts.Node, name: string, given: readonly ts.Expression[], lead: readonly Expr[], fresh: boolean): Expr {
        const target = this.dispatched.get(name) ?? this.fns.get(name);
        if (!target) {
            const why = this.fnFailures.get(name);
            if (name.startsWith(UNBOUND)) throw new NotInSubset(node, name.slice(UNBOUND.length));
            throw new NotInSubset(node, why ? `'${name}' cannot be lowered: ${why}` : `'${name}' is not a function this subset lowers`);
        }
        // The module resources it reaches come last, and the caller passes its own.
        const declared = target.params.slice(lead.length).filter((p) => p.type.k !== 'res');
        const least = declared.length - [...declared].reverse().findIndex((p) => !((p.type.nil ?? 0) & 1));
        const needed = declared.every((p) => (p.type.nil ?? 0) & 1) ? 0 : least;
        if (given.length > declared.length || given.length < needed) {
            throw new NotInSubset(node,
                `${target.name} takes ${declared.length} argument(s), not ${given.length}`);
        }
        const args = [
            ...lead,
            ...given.map((a, i) => { const want = declared[i]!.type; if (want.k === 'array') { const handed = this.elementsFor(a, want); if (handed) return handed; } const e = this.nilExprFor(a, want); return this.types ? this.fit(a, e, want, `${target.name}'s argument`) : e; }),
            // Left out, a parameter is undefined.
            ...declared.slice(given.length).map((p): Expr => ({ e: 'nil', which: 1, type: p.type })),
            ...target.params.slice(lead.length + declared.length).map((p): Expr => {
                const resource = (p.type as { readonly name: string }).name;
                return { e: 'read', place: { p: 'local', id: this.sharedLocal(node, resource).id }, type: p.type };
            }),
        ];
        args.forEach((a, i) => {
            const want = target.params[i]!.type;
            if (!sameType(a.type, want)) {
                throw new NotInSubset(given[i - lead.length] ?? node,
                    `${target.name} takes a ${typeName(want)} here, not a ${typeName(a.type)}`);
            }
        });
        if (target.ret.k === 'void' && !fresh) {
            throw new NotInSubset(node, `${target.name} returns nothing, so it is called as a statement`);
        }
        if (target.ret.k === 'struct' && !fresh) {
            throw new NotInSubset(node, `${target.name} makes an object, which stands only as a const's value or a return value`);
        }
        return { e: 'call', target: { k: 'fn', name: target.name }, args, type: target.ret };
    }

    private mathCall(node: ts.CallExpression, fresh = false): Expr {
        const callee = node.expression;
        const error = this.errorClass(callee);
        if (error) return this.newError(node, error);
        const array = this.arrayTest(node) ?? this.objectCall(node) ?? (this.names ? this.numberTest(node) ?? this.numberCall(node) ?? this.newArray(node) : null);
        if (array) return array;
        const text = this.types ? this.textCall(node) : null;
        if (text) return text;
        const list = this.types ? this.listCall(node) : null;
        if (list) return list;
        const buf = this.types ? this.bufCall(node) : null;
        if (buf) {
            if (buf.type.k === 'void') throw new NotInSubset(node, 'set() is called as a statement: it answers undefined');
            return buf;
        }
        const coll = this.types ? this.collCall(node) : null;
        if (coll) {
            if (coll.type.k === 'void') {
                throw new NotInSubset(node, `${(node.expression as ts.PropertyAccessExpression).name.text}() is called as a statement: `
                    + 'JS answers the collection, which this layer does not hand back');
            }
            return coll;
        }
        const member = this.memberCall(callee);
        if (member) return this.callFn(node, member.name, node.arguments, member.receiver, fresh);
        const value = this.valueCall(node);
        if (value) {
            if (value.type.k === 'void' && !fresh) throw new NotInSubset(node, 'a call that answers nothing is a statement of its own');
            return value;
        }
        // A module-level pure function, called by name.
        if (ts.isIdentifier(callee)) return this.callFn(node, this.fnName(callee), node.arguments, [], fresh);
        const receiver = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
            ? callee.expression.text : null;
        if (receiver !== 'Math' && receiver !== 'exact') {
            // A method on a RESOURCE is pending: a service is meant to be read
            // as memory, so `input.isKeyDown('KeyW')` is a bit at a known offset.
            // On anything else it needs an object model, which there is none of.
            const recv = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
                ? this.tryLookup(callee.expression.text)
                : null;
            if (recv && recv.type.k === 'res') {
                const method = (callee as ts.PropertyAccessExpression).name.text;
                const key = literalKey(node.arguments[0]);
                // A service question the shape declares: the host mirrors the
                // answer into a bit, so this is a load and a mask. The KEY has
                // to be a literal — a bit index is chosen at compile time.
                if (node.arguments.length === 1 && key !== null
                    && engine().resources.methodBit(recv.type.name, method, key)) {
                    return { e: 'svc', base: { p: 'local', id: recv.id }, method, key, type: BOOL };
                }
                throw new NotInSubset(node, engine().resources.methodBit(recv.type.name, method, '') !== null
                    ? `${recv.name}.${method}(…) needs a literal key the shape declares`
                    : `${recv.name}.${method}(…) is a resource method`
                        + ' — the contract wants it read as memory, and nothing lowers it yet');
            }
            throw new NotInSubset(node, `CallExpression is not an expression this subset lowers (${calleeName(callee)})`, 'permanent');
        }
        const fn = (callee as ts.PropertyAccessExpression).name.text as MathFn;
        if (receiver === 'Math' && (fn as string) === 'random' && node.arguments.length === 0) return this.randomDraw(node);
        const specified = EXACT_FNS.includes(fn);
        const asked = receiver === 'Math' && besideJs && !(specified && engine().exact.replacesMath) ? (JS_MATH as Record<string, number | undefined>)[fn] : undefined;
        if (asked !== undefined) return this.askedOf(node, fn as keyof typeof JS_MATH, asked);
        const arity = (MATH_FNS as Record<string, number | undefined>)[fn];
        // The two namespaces divide by who specifies the answer, and the message
        // has to say so: refusing `Math.sin` without naming `exact.sin` reads as
        // "trigonometry cannot be compiled", which is no longer true.
        if (receiver === 'Math' && specified && !engine().exact.replacesMath) {
            throw new NotInSubset(node,
                `Math.${fn} is implementation-defined, so a compiled build may disagree with the `
                + `interpreter — call exact.${fn} instead, which the engine specifies`);
        }
        if (receiver === 'exact' && !specified) {
            throw new NotInSubset(node, `exact.${fn} is not one the engine specifies`
                + (arity === undefined ? '' : ` — Math.${fn} is exact already`));
        }
        if (arity === undefined) {
            throw new NotInSubset(node,
                `Math.${fn} is not exactly specified by ECMAScript, so a compiled build would be free to disagree with the interpreter`,
                'permanent');
        }
        const variadic = fn === 'min' || fn === 'max';
        if (variadic && this.names && node.arguments.some(ts.isSpreadElement)) return this.extreme(node, fn);
        if (node.arguments.length !== arity && !(variadic && node.arguments.length >= 1)) {
            throw new NotInSubset(node, `Math.${fn} takes ${arity} argument(s), not ${node.arguments.length}`);
        }
        const args = node.arguments.map((a) => this.expr(a));
        for (const a of args) {
            if (a.type.k !== 'f64') throw new NotInSubset(node, `Math.${fn} takes numbers, not a ${a.type.k}`);
        }
        // Math.min(a, b, c) is min(min(a, b), c): NaN still wins, and -0 still
        // beats +0, whichever pair meets first. One argument is itself.
        if (variadic) {
            return args.slice(1).reduce<Expr>((l, r) => ({ e: 'call', target: { k: 'math', fn }, args: [l, r], type: F64 }), args[0]!);
        }
        return { e: 'call', target: { k: 'math', fn }, args, type: F64 };
    }

    /** `Math.cos(x)` and the rest of JS_MATH, asked of the JS beside what is compiled; one takes `takes` numbers, or any. */
    private askedOf(node: ts.CallExpression, fn: keyof typeof JS_MATH, takes: number): Expr {
        if (takes === -1 && node.arguments.some(ts.isSpreadElement)) {
            return this.apart(node.arguments, (args) => {
                if (args.some((a) => a.type.k !== 'f64' || a.type.nil)) throw new NotInSubset(node, `Math.${fn} takes numbers`);
                return { e: 'call', target: { k: 'math', fn: `js.${fn}` }, args, type: F64 };
            });
        }
        if (takes !== -1 && node.arguments.length !== takes) throw new NotInSubset(node, `Math.${fn} takes ${takes} argument(s), not ${node.arguments.length}`);
        const args = node.arguments.map((a) => this.expr(a));
        for (const a of args) if (a.type.k !== 'f64') throw new NotInSubset(node, `Math.${fn} takes numbers, not a ${a.type.k}`);
        return { e: 'call', target: { k: 'math', fn: `js.${fn}` }, args, type: F64 };
    }

    /** A read of a module-level constant becomes the value, not a load. */
    private foldConst(node: ts.Expression): Expr | null {
        const path: string[] = [];
        let cur: ts.Expression = node;
        while (ts.isPropertyAccessExpression(cur)) {
            path.unshift(cur.name.text);
            cur = cur.expression;
        }
        if (!ts.isIdentifier(cur)) return null;
        // A local of the same name shadows the module constant, as it does in TS.
        if (this.inScope(cur.text)) return null;
        // `Math.PI` is a value the spec pins exactly, so it folds like any other
        // literal — the same double on both sides, unlike `Math.sin`.
        if (cur.text === 'Math' && path.length === 1 && MATH_CONSTS.includes(path[0]!)) {
            return { e: 'const', value: (Math as unknown as Record<string, number>)[path[0]!]!, type: F64 };
        }
        // `UIDisplay.None`: a member of an enum the engine's module exports, by the name it was imported under.
        const imported = this.engineImports.get(cur.text);
        const member = imported !== undefined && path.length === 1 ? engine().enums?.[imported]?.[path[0]!] : undefined;
        if (member !== undefined) return { e: 'const', value: member, type: F64 };
        const v = this.constAt(cur.text, path);
        if (v === null || typeof v === 'object') return null;
        if (typeof v === 'string') return this.types ? { e: 'text', value: v, type: STRING } : stringLiteral(node, v);
        return typeof v === 'boolean'
            ? { e: 'const', value: v, type: BOOL }
            : { e: 'const', value: v, type: F64 };
    }

    /** `e`, an element read, as this function reads one (`precise`). */
    private element(e: Expr): Expr {
        const { type } = e;
        if (type.k === 'obj' || type.k === 'string' || (type.k === 'f64' && !type.nil && !this.precise)) return e;
        return { ...e, type: withNil(type, (type.nil ?? 0) | 1) } as Expr;
    }

    private expr(node: ts.Expression): Expr {
        const stands = this.standing.get(node);
        if (stands) return stands;
        if (this.types) {
            const q = this.question(node);
            if (q) return this.narrowed(node, this.chain(node, q));
        }
        return this.narrowed(node, this.lowered(node));
    }

    private lowered(node: ts.Expression): Expr {
        const asked = this.hostExpr(node);
        if (asked) return asked;
        if (ts.isParenthesizedExpression(node)) return this.expr(node.expression);
        // Of no kind yet: the place it is given to says which (`fit`).
        if (this.types && node.kind === ts.SyntaxKind.NullKeyword) return { e: 'nil', which: 2, type: { ...F64, nil: 2 } };
        if (this.types && ts.isIdentifier(node) && node.text === 'undefined' && !this.tryLookup('undefined')) return { e: 'nil', which: 1, type: { ...F64, nil: 1 } };
        // Types only, gone at run time: `x!`, `x satisfies T`, and `x as T` when
        // T is what x already lowers to — an `as` that changes it would be a lie
        // C cannot tell.
        if (ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) return this.expr(node.expression);
        if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
            // `[a, b] as const`: its own type, which the literal finds.
            if (ts.isTypeReferenceNode(node.type) && ts.isIdentifier(node.type.typeName) && node.type.typeName.text === 'const') return this.expr(node.expression);
            const known = this.types?.of(this.types.checker.getTypeFromTypeNode(node.type)) ?? null;
            if (known && this.names) { const taken = this.saidToBe(node, known); if (taken) return taken; }
            // Said to be possibly nothing: a value of that type from here on, whatever it is known to be.
            if (known?.nil || known?.k === 'mix') return this.valueFor(node.expression, known, 'it');
            const inner = this.expr(node.expression);
            // `(e as Error).message` of what was caught: where it is no Error, that throws.
            if (known && this.names && inner.type.k === 'mix' && sameType(known, this.types!.errorType()) && inner.type.of.some((t) => sameType(t, known))) return this.trusted(node, { e: 'pick', v: inner, type: known });
            const said = known ?? annotatedType(node.type);
            if (!said || said.k !== inner.type.k || (said.k === 'array' && inner.type.k === 'array' && said.elem !== inner.type.elem)) {
                throw new NotInSubset(node, `'as' turns a ${typeName(inner.type)} into something else`);
            }
            // One of several object types said to be one of them, with no test that it is: JS would read what is there.
            if (known?.k === 'obj' && this.types!.structs.get(known.name)?.family) {
                const { checker } = this.types!;
                if (!checker.isTypeAssignableTo(checker.getTypeAtLocation(node.expression), checker.getTypeFromTypeNode(node.type))) throw new NotInSubset(node, "'as' names one of several types without a test that it is that one");
            }
            return inner;
        }
        if (ts.isNumericLiteral(node)) return { e: 'const', value: Number(node.text), type: F64 };
        const member = this.enumMember(node);
        if (member) return member;
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
            return this.types ? { e: 'text', value: node.text, type: STRING } : stringLiteral(node, node.text);
        }
        // `${a} and ${b}`: the text and each value as a string, joined in order.
        if (ts.isTemplateExpression(node) && this.types) {
            let out: Expr = { e: 'text', value: node.head.text, type: STRING };
            for (const span of node.templateSpans) {
                out = concat(out, this.toText(span.expression, this.asked(span.expression)));
                if (span.literal.text !== '') out = concat(out, { e: 'text', value: span.literal.text, type: STRING });
            }
            return out;
        }
        if (node.kind === ts.SyntaxKind.TrueKeyword) return { e: 'const', value: true, type: BOOL };
        if (node.kind === ts.SyntaxKind.FalseKeyword) return { e: 'const', value: false, type: BOOL };
        if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) {
            const v = this.expr(node.operand);
            return { e: 'neg', v, type: v.type };
        }
        if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.TildeToken) {
            const v = this.expr(node.operand);
            if (v.type.k !== 'f64') throw new NotInSubset(node, `'~' applied to a ${v.type.k}`);
            return { e: 'bin', op: '^', l: v, r: { e: 'const', value: -1, type: F64 }, type: F64 };
        }
        if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.PlusToken) {
            if (this.names) return this.toNumber(node, this.asked(node.operand));
            const v = this.expr(node.operand);
            if (v.type.k !== 'f64') throw new NotInSubset(node, `unary '+' applied to a ${v.type.k}`);
            return v;
        }
        if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
            return { e: 'not', v: this.cond(node.operand), type: BOOL };
        }
        if (this.names && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken) return this.filled(node);
        if (this.types && isAssigning(node)) return this.assigned(node);
        if (this.names && ts.isDeleteExpression(node)) return this.deleted(node);
        if (this.names && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AsteriskAsteriskToken) return this.power(node);
        if (ts.isElementAccessExpression(node) || (ts.isPropertyAccessExpression(node) && this.names)) {
            const at = this.entryAt(node);
            if (at) return this.entryRead(at.t, at.key);
        }
        if (this.names && ts.isTypeOfExpression(node)) return this.typeWord(node);
        if (this.names && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.InKeyword) return this.hasField(node);
        if (this.names && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword) return this.instanceTest(node);
        if (ts.isBinaryExpression(node)) {
            if (this.types && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) return this.coalesce(node);
            const logic = LOGIC_OPS.get(node.operatorToken.kind);
            if (logic) {
                const l = this.types ? this.nilExpr(node.left) : this.expr(node.left);
                const r = this.expr(node.right);
                if (!this.types || (l.type.k === 'bool' && !l.type.nil && r.type.k === 'bool' && !r.type.nil)) return { e: 'logic', op: logic, l, r, type: BOOL };
                // Of values: the left one where it decides, taken once.
                return this.choose(node, l, r, (v) => this.truth(v), logic === '&&' ? 3 : 0, logic === '||');
            }
            // `==` is `===` where both sides are of one kind, and of null and undefined, which it takes for one.
            const op = BIN_OPS.get(node.operatorToken.kind)
                ?? (this.types && this.loose(node) ? (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ? '==' : '!=') : undefined);
            if (!op) throw new NotInSubset(node, `operator '${tokenText(node.operatorToken.kind)}' is not in this subset`);
            const eq = op === '==' || op === '!=';
            const no = (e: Expr): Expr => (op === '==' ? e : { e: 'not', v: e, type: BOOL });
            // `x === undefined`, `x == null` (either): whether it is nothing, of what may be; a plain type's is asked too,
            // and refused where it may be one after all (ranges.ts mistakenPlain).
            const nothing = (n: ts.Expression): number => {
                while (ts.isParenthesizedExpression(n)) n = n.expression;
                return n.kind === ts.SyntaxKind.NullKeyword ? 2 : ts.isIdentifier(n) && n.text === 'undefined' && !this.tryLookup('undefined') ? 1 : 0;
            };
            if (eq && this.types && (nothing(node.left) || nothing(node.right))) {
                const which = nothing(node.right) || nothing(node.left);
                const x = this.nilExpr(nothing(node.right) ? node.left : node.right);
                if (x.e === 'nil') return { e: 'const', value: (this.loose(node) || x.which === which) === (op === '=='), type: BOOL };
                return no({ e: 'isnil', which: (this.loose(node) ? 3 : which) as Nil, v: x, type: BOOL });
            }
            const asked = eq && this.names ? this.typeTest(node) : null;
            if (asked) return no(asked);
            const side = (n: ts.Expression): Expr => (eq && this.precise ? this.nilExpr(n) : this.expr(n));
            let l = side(node.left);
            let r = side(node.right);
            if (this.types && (l.type.nil || r.type.nil) && (l.type.k === 'f64' || l.type.k === 'bool') && l.type.k === r.type.k) {
                if (eq && !this.loose(node)) return no({ e: 'nileq', l, r, type: BOOL });
                throw new NotInSubset(node, `operator '${tokenText(node.operatorToken.kind)}' on a value that may be undefined or null`);
            }
            if (this.names && eq && !this.loose(node) && (l.type.k === 'mix' || r.type.k === 'mix' || (l.type.k === 'bool' && r.type.k === 'bool'))) return no(this.equal(node, l, r));
            // A field's string against a literal: the literal's id.
            if (l.type.k === 'str' || r.type.k === 'str') { l = fieldString(l); r = fieldString(r); }
            if (l.type.k === 'string' || r.type.k === 'string') return this.textBinary(node, op, l, r);
            if (l.type.k === 'obj' || r.type.k === 'obj') {
                if (eq && isHostType(withNil(l.type, 0)) && isHostType(withNil(r.type, 0))) return no({ e: 'oop', op: 'same', args: [l, r], field: '', type: BOOL });
                // === asks whether two names hold one object.
                if ((op === '==' || op === '!=') && sameType(l.type, r.type)) {
                    const same: Expr = { e: 'oop', op: 'same', args: [l, r], field: '', type: BOOL };
                    return op === '==' ? same : { e: 'not', v: same, type: BOOL };
                }
                throw new NotInSubset(node, `operator '${tokenText(node.operatorToken.kind)}' on an object`);
            }
            if (l.type.k === 'set' || l.type.k === 'map' || r.type.k === 'set' || r.type.k === 'map') {
                throw new NotInSubset(node, `operator '${tokenText(node.operatorToken.kind)}' on a Set or a Map`);
            }
            if (l.type.k === 'buf' || r.type.k === 'buf') {
                if (eq && l.type.k === r.type.k) return no({ e: 'bop', op: 'same', args: [l, r], type: BOOL });
                throw new NotInSubset(node, `operator '${tokenText(node.operatorToken.kind)}' on a typed array`);
            }
            if (l.type.k === 'list' || r.type.k === 'list') {
                // One array is one object here as in JS: === asks whether two names hold the same one.
                if ((op === '==' || op === '!=') && sameType(l.type, r.type)) {
                    const same: Expr = { e: 'lop', op: 'same', args: [l, r], type: BOOL };
                    return op === '==' ? same : { e: 'not', v: same, type: BOOL };
                }
                throw new NotInSubset(node, `operator '${tokenText(node.operatorToken.kind)}' on an array (JS would make it a string or a number first)`);
            }
            if (l.type.k === 'str' || r.type.k === 'str') stringComparison(node, op, l, r);
            for (const x of [l, r]) {
                if (x.type.k === 'struct' || x.type.k === 'array') {
                    throw new NotInSubset(node, `operator '${op}' applied to ${x.type.k === 'struct' ? 'an object' : 'an array'}`);
                }
            }
            const type = op === '<' || op === '<=' || op === '>' || op === '>=' || op === '==' || op === '!='
                ? BOOL : F64;
            return { e: 'bin', op, l, r, type };
        }
        if (ts.isConditionalExpression(node)) {
            const cond = this.cond(node.condition);
            if (cond.type.k !== 'bool') throw new NotInSubset(node.condition, 'a ternary condition must be a boolean');
            let then = this.asked(node.whenTrue);
            let otherwise = this.asked(node.whenFalse);
            // One arm may be nothing where the other is not: either is then of the type that may.
            if (this.types && !(then.e === 'nil' && otherwise.e === 'nil') && !sameType(then.type, otherwise.type)) {
                const some = then.e === 'nil' ? otherwise : then;
                const nil = (e: Expr): number => (e.e === 'nil' ? e.which : e.type.nil ?? 0);
                if (then.e === 'nil' || otherwise.e === 'nil' || sameType(withNil(then.type, 0), withNil(otherwise.type, 0))) {
                    const type = withNil(some.type, nil(then) | nil(otherwise));
                    then = this.fit(node.whenTrue, then, type);
                    otherwise = this.fit(node.whenFalse, otherwise, type);
                }
            }
            const asked = this.names && !sameType(then.type, otherwise.type) ? this.types!.checker.getContextualType(node) : undefined;
            const free = asked && this.types!.held(asked);
            const both = sameType(then.type, otherwise.type) || !this.types ? null : mixOf([then.type, otherwise.type]) ?? (free?.k === 'mix' && free.open ? withNil(OPEN, (then.type.nil ?? 0) | (otherwise.type.nil ?? 0)) : null);
            if (both) { then = this.fit(node.whenTrue, then, both); otherwise = this.fit(node.whenFalse, otherwise, both); }
            if (!sameType(then.type, otherwise.type)) {
                throw new NotInSubset(node, 'the two arms of a ternary must have the same type');
            }
            if (then.type.k === 'struct' || then.type.k === 'array') {
                throw new NotInSubset(node, `a ternary choosing between two ${then.type.k === 'struct' ? 'objects' : 'arrays'}`);
            }
            return { e: 'select', cond, then, otherwise, type: then.type };
        }
        if (ts.isCallExpression(node)) return this.mathCall(node);
        if (ts.isObjectLiteralExpression(node) && this.types) {
            // An object held by reference may be made anywhere: it is counted, and lives as long as something holds it.
            if (this.tableWanted(node) || this.literalType(node)?.k === 'obj') return this.objectLiteral(node);
            throw new NotInSubset(node, 'a new object stands only as a const\'s value, a return value or a field of another new object');
        }
        if (ts.isElementAccessExpression(node)) {
            if (this.names && this.types?.of(this.kindAt(node.expression))?.k === 'mix') {
                const x = this.expr(node.expression);
                const each = this.reading(this.listNumber(node.argumentExpression, 'an array key'), (i) => this.ofEach(x, (v) => this.elementAt(v, i)) ?? x);
                if (each.type.k !== 'mix') return each;
            }
            const tuple = this.tupleAt(node.expression);
            if (tuple) return this.tupleElement(node, tuple);
            const arr = this.arrayLocal(node.expression);
            if (arr) return this.element({ e: 'index', arr, index: this.arrayIndex(node), type: F64 });
            const buf = this.bufOf(node.expression);
            if (buf) return this.element({ e: 'bop', op: 'get', args: [buf, this.listNumber(node.argumentExpression, 'an array key')], type: F64 });
            const list = this.listOf(node.expression);
            if (list) return this.element({ e: 'lop', op: 'get', args: [list, this.listNumber(node.argumentExpression, 'an array key')], type: (list.type as { elem: EirType }).elem });
        }
        if (this.types && ts.isArrayLiteralExpression(node)) {
            const tuple = this.tupleWanted(node);
            if (tuple) return this.tupleLiteral(node, tuple);
            // Of the type its context asks for (`const ps: P[] = []`), else its own; `[]` alone is of numbers.
            const checker = this.types.checker;
            const asked = checker.getContextualType(node);
            const some = asked && checker.getNonNullableType(asked);
            const ctx = some?.isUnion() ? some.types.find((x) => checker.isArrayType(x)) : some;
            const said = (ctx && checker.isArrayType(ctx) ? this.types.of(ctx) : null) ?? this.types.of(checker.getTypeAtLocation(node));
            const type = (said && said.k === 'list' ? said : NUMBERS) as EirType & { k: 'list' };
            if (node.elements.some(ts.isSpreadElement)) return this.spreadList(node.elements, type);
            const elems = node.elements.map((x) => {
                if (ts.isOmittedExpression(x)) throw new NotInSubset(x, 'a hole written in an array literal');
                return this.listValue(x, type.elem, 'an array element');
            });
            return { e: 'lop', op: 'make', args: elems, type };
        }
        if (ts.isPropertyAccessExpression(node) && node.name.text === 'size') {
            const coll = this.collOf(node.expression);
            if (coll) return { e: 'cop', op: 'size', args: [coll], type: F64 };
        }
        if (this.types && ts.isNewExpression(node) && ts.isIdentifier(node.expression)
            && (node.expression.text === 'Set' || node.expression.text === 'Map' || (this.names && (node.expression.text === 'WeakSet' || node.expression.text === 'WeakMap'))) && !this.tryLookup(node.expression.text)) {
            return this.newCollection(node);
        }
        if (ts.isPropertyAccessExpression(node) && node.name.text === 'length') {
            if (this.names && this.types?.of(this.kindAt(node.expression))?.k === 'mix') {
                const each = this.ofEach(this.expr(node.expression), (v) => this.lengthOf(v));
                if (each) return each;
            }
            const tuple = this.tupleAt(node.expression);
            if (tuple) return { e: 'seq', first: this.receiver(node.expression, 'length'), body: { e: 'const', value: tuple.fields.length, type: F64 }, type: F64 };
            const arr = this.arrayLocal(node.expression);
            if (arr) return { e: 'len', arr, type: F64 };
            const buf = this.bufOf(node.expression);
            if (buf) return { e: 'bop', op: 'length', args: [buf], type: F64 };
            const list = this.listOf(node.expression);
            if (list) return { e: 'lop', op: 'length', args: [list], type: F64 };
            const text = this.textOf(node.expression);
            if (text) return { e: 'strop', op: 'length', args: [text], type: F64 };
        }
        if (ts.isElementAccessExpression(node)) {
            const text = this.names ? this.textOf(node.expression) : null;
            if (text) return { e: 'strop', op: 'at', args: [text, this.listNumber(node.argumentExpression, 'an index')], type: withNil(STRING, 1) };
            const field = this.fieldAt(node);
            if (field) return field;
        }
        if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Number' && this.names && !this.tryLookup('Number')) {
            const value = ({ MAX_SAFE_INTEGER: Number.MAX_SAFE_INTEGER, MIN_SAFE_INTEGER: Number.MIN_SAFE_INTEGER, MAX_VALUE: Number.MAX_VALUE, MIN_VALUE: Number.MIN_VALUE,
                EPSILON: Number.EPSILON, POSITIVE_INFINITY: Infinity, NEGATIVE_INFINITY: -Infinity, NaN } as Record<string, number>)[node.name.text];
            if (value !== undefined) return { e: 'const', value, type: F64 };
        }
        if (ts.isElementAccessExpression(node) && this.textOf(node.expression)) {
            throw new NotInSubset(node, 's[i] is undefined past the end, which no string is: use s.charAt(i)');
        }
        // The global NaN and Infinity, unless a name of the program's own hides them.
        if (ts.isIdentifier(node) && (node.text === 'NaN' || node.text === 'Infinity') && !this.tryLookup(node.text)
            && !this.consts.has(node.text) && !this.isShared(node)) {
            return { e: 'const', value: node.text === 'NaN' ? NaN : Infinity, type: F64 };
        }
        if (node.kind === ts.SyntaxKind.ThisKeyword && this.names) {
            if (!this.self && this.parent && this.env) {
                const { self } = this.parent.around(node);
                if (self) this.self = this.fromEnv('this', { e: 'read', place: { p: 'local', id: self.id }, type: self.type });
            }
            // As a whole, or for a field with no value, it is not to be read while it is being made.
            if (this.ungiven.size > 0) {
                const p = node.parent;
                const field = ts.isPropertyAccessExpression(p) && !this.names.memberNamed(p.name, 'method') && !this.names.memberNamed(p.name, 'get') ? p : null;
                const given = field && ts.isBinaryExpression(field.parent) && field.parent.left === field && field.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
                if (!field || (this.ungiven.has(field.name.text) && !given)) throw new NotInSubset(node, `uses its object before '${[...this.ungiven][0]!}' has a value`);
            }
            if (!this.self) throw new NotInSubset(node, this.building ? 'uses this before every field has its value' : 'this outside a class');
            return { e: 'read', place: { p: 'local', id: this.self.id }, type: this.self.type };
        }
        if (this.names && (ts.isArrowFunction(node) || ts.isFunctionExpression(node))) return this.closure(node).value;
        if (this.names && ts.isIdentifier(node) && !this.tryLookup(node.text)) {
            const entry = this.names.entry(node);
            if (entry?.kind === 'fn') {
                const at = this.closures?.named(entry) ?? 'a function as a value';
                if (typeof at === 'string') throw new NotInSubset(node, `'${node.text}' is ${at}`);
                return { e: 'oop', op: 'get', args: [MODULE], field: at.name, type: at.type };
            }
        }
        if (this.names && ts.isNewExpression(node) && ts.isIdentifier(node.expression) && Object.hasOwn(ARRAY_CTORS, node.expression.text) && !this.tryLookup(node.expression.text)) return this.newBuf(node);
        if (this.names && ts.isNewExpression(node)) {
            const array = this.newArray(node);
            if (array) return array;
            const cls = this.errorClass(node.expression);
            if (cls) return this.newError(node, cls);
            const made = this.names.maker(node.expression);
            if (made) return this.callFn(node, this.use(node, made), node.arguments ?? [], [], true);
        }
        if (ts.isPropertyAccessExpression(node) && this.types) {
            if (this.building && node.expression.kind === ts.SyntaxKind.ThisKeyword) {
                const held = this.building.get(node.name.text);
                if (!held) throw new NotInSubset(node, `reads this.${node.name.text} before every field has its value`);
                return { e: 'read', place: { p: 'local', id: held.id }, type: held.type };
            }
            const got = this.names ? this.virtual(node, 'get') : null;
            if (got) return this.callFn(node, got.name, [], got.receiver, true);
            const entry = this.names?.entry(node.name);
            if (entry?.kind === 'get') return this.callFn(node, this.use(node, entry), [], [this.receiver(node.expression, node.name.text)], true);
            if (entry && entry.kind !== 'fn') throw new NotInSubset(node, `'${entry.name}' is taken without being called`);
            const o = this.objOf(node.expression);
            if (o) {
                const { name, type } = this.objField(node, o, node.name.text);
                const family = this.types!.structs.get((o.type as { name: string }).name)!.family;
                const { common } = this.types!.structs.get((o.type as { name: string }).name)!;
                if (type.nil || (common ? common.includes(name) : !family || family.every((m) => keptIn(m, name) !== null))) return { e: 'oop', op: 'get', args: [o], field: name, type };
                // Only some of its types have it.
                return this.trusted(node, { e: 'oop', op: 'get', args: [o], field: name, lacks: true, type });
            }
        }
        const variable = this.moduleVar(node);
        if (variable) return { e: 'oop', op: 'get', args: [variable.of], field: variable.name, type: variable.type };
        if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
            const folded = this.foldConst(node);
            if (folded) return folded;
            return { e: 'read', place: this.place(node), type: this.placeType(node) };
        }
        // String, array, object, new, await: each needs a heap, and the contract
        // has no allocation.
        throw new NotInSubset(node, `${ts.SyntaxKind[node.kind]} is not an expression this subset lowers`, 'permanent');
    }
}

/**
 * A string as a string field holds it, the engine's id, where the compiler knows its text: a literal, or a choice
 * between literals. The one place heap text meets a field's id; anything else is left as it is, for the caller's
 * refusal to name.
 */
function fieldString(e: Expr): Expr {
    if (e.e === 'text') return { e: 'str', value: e.value, type: STR };
    if (e.e === 'select' && e.type.k === 'string') {
        const then = fieldString(e.then);
        const otherwise = fieldString(e.otherwise);
        if (then.type.k === 'str' && otherwise.type.k === 'str') return { ...e, then, otherwise, type: STR };
    }
    return e;
}

/**
 * A string literal, where the engine can store one. Without that a component
 * with a string field never got a shape, so there is nothing to compare it to.
 */
function stringLiteral(node: ts.Node, value: string): Expr {
    if (!engine().strings) {
        throw new NotInSubset(node, 'a string needs an engine whose script storage holds string fields', 'permanent');
    }
    return { e: 'str', value, type: STR };
}

/** A literal, or a choice between literals: what may be stored in a string field. */
function isLiteralString(e: Expr): boolean {
    if (e.e === 'str') return true;
    return e.e === 'select' && isLiteralString(e.then) && isLiteralString(e.otherwise);
}

/**
 * What compiled code may do with a string: compare it with a LITERAL. Two
 * fields compared would agree on ids for two equal strings only while both are
 * strings — a field can hold anything JS writes into it, and the engine keeps
 * what is not a string out of the id column. A literal is always a string.
 */
function stringComparison(node: ts.BinaryExpression, op: BinOp, l: Expr, r: Expr): void {
    if (op !== '==' && op !== '!=') {
        throw new NotInSubset(node, `'${tokenText(node.operatorToken.kind)}' on a string needs a heap; `
            + 'compiled code only compares a string with a literal', 'permanent');
    }
    if (l.type.k !== r.type.k) throw new NotInSubset(node, 'a string compared with something that is not one');
    if (l.e !== 'str' && r.e !== 'str') {
        throw new NotInSubset(node, 'two strings compared where neither is a literal; '
            + 'compiled code only compares a string with a literal', 'permanent');
    }
}

/**
  * `defineComponent('Mover', { speed: 100 })` or `defineTag('Player')` -> a
  * shape, or null when a default is not a literal scalar. A TAG is a shape with
  * no fields, which is a thing a query can filter on and nothing can read.
  */
function componentShape(call: ts.CallExpression, tag: boolean): CompShape | null {
    const [nameArg, defaults] = call.arguments;
    if (!nameArg || !ts.isStringLiteral(nameArg)) return null;
    if (tag) return { name: nameArg.text, storage: 'host', fields: new Map() };
    if (!defaults || !ts.isObjectLiteralExpression(defaults)) return null;
    const fields = new Map<string, FieldSpec>();
    for (const prop of defaults.properties) {
        if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) return null;
        // `-50` parses as a prefix expression, not a numeric literal. A default
        // of a negative number is ordinary, and refusing it took FixtureClamp
        // out of the corpus for no reason anyone would guess from the message.
        const init = ts.isPrefixUnaryExpression(prop.initializer)
            && prop.initializer.operator === ts.SyntaxKind.MinusToken
            ? prop.initializer.operand
            : prop.initializer;
        if (ts.isNumericLiteral(init)) fields.set(prop.name.text, { type: F64, enc: HOST_ENC, offset: null });
        else if ((ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init))
            && init === prop.initializer && engine().strings) {
            // The engine's id for it, in the same f64 slot a number takes.
            fields.set(prop.name.text, { type: STR, enc: HOST_ENC, offset: null });
        } else if (init.kind === ts.SyntaxKind.TrueKeyword || init.kind === ts.SyntaxKind.FalseKeyword) {
            fields.set(prop.name.text, { type: BOOL, enc: HOST_ENC, offset: null });
        } else return null;
    }
    // defineComponent lands in ScriptStorage — a Map of JS objects — so its
    // numbers are f64, unlike an engine component's f32 pool.
    return { name: nameArg.text, storage: 'host', fields };
}

/**
 * The second argument's leaves, dotted, in declaration order — the same walk
 * `eventFieldsOf` makes at run time. Null where it is absent or is not a literal
 * of scalars, which is the only shape both sides can agree about.
 */
function declaredPayload(call: ts.CallExpression): string[] | null {
    const literal = call.arguments[1];
    if (!literal || !ts.isObjectLiteralExpression(literal)) return null;
    const out: string[] = [];
    const walk = (node: ts.ObjectLiteralExpression, prefix: string): boolean => {
        for (const prop of node.properties) {
            if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) return false;
            const path = prefix ? `${prefix}.${prop.name.text}` : prop.name.text;
            if (ts.isObjectLiteralExpression(prop.initializer)) {
                if (!walk(prop.initializer, path)) return false;
            } else out.push(path);
        }
        return true;
    };
    return walk(literal, '') ? out : null;
}

/**
 * `defineEvent<{ target: Entity; amount: number }>('DamageDealt')` -> a shape.
 *
 * A payload's fields live only in the TYPE argument, read as syntax rather than
 * asked of the checker. A named type resolves against the program's own
 * interfaces; nesting flattens to dotted paths, as a component's does.
 */
function eventShape(
    call: ts.CallExpression, interfaces: ReadonlyMap<string, ts.InterfaceDeclaration>,
): CompShape | null {
    const nameArg = call.arguments[0];
    const arg = call.typeArguments?.[0];
    if (!nameArg || !ts.isStringLiteral(nameArg) || !arg) return null;

    const fields = new Map<string, FieldSpec>();
    const members = (t: ts.TypeNode): readonly ts.TypeElement[] | null => {
        if (ts.isTypeLiteralNode(t)) return t.members;
        if (ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName)) {
            return interfaces.get(t.typeName.text)?.members ?? null;
        }
        return null;
    };
    const walk = (t: ts.TypeNode, prefix: string): boolean => {
        const ms = members(t);
        if (!ms) return false;
        for (const m of ms) {
            if (!ts.isPropertySignature(m) || !ts.isIdentifier(m.name) || !m.type) return false;
            const path = prefix ? `${prefix}.${m.name.text}` : m.name.text;
            const leaf = eventLeaf(m.type);
            if (leaf) { fields.set(path, leaf); continue; }
            if (!walk(m.type, path)) return false;
        }
        return true;
    };
    if (!walk(arg, '') || fields.size === 0) return null;
    // A host record like a `defineComponent` shape: f64 per leaf, laid out by
    // the ABI rather than by any C++ struct.
    return { name: nameArg.text, storage: 'host', fields };
}

/** A payload leaf: the three types an event field may be. */
function eventLeaf(t: ts.TypeNode): FieldSpec | null {
    if (t.kind === ts.SyntaxKind.NumberKeyword) return { type: F64, enc: HOST_ENC, offset: null };
    if (t.kind === ts.SyntaxKind.BooleanKeyword) return { type: BOOL, enc: HOST_ENC, offset: null };
    // `Entity` is a branded number, and the ABI carries it as one.
    if (ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName) && t.typeName.text === 'Entity') {
        return { type: ENTITY, enc: HOST_ENC, offset: null };
    }
    return null;
}

/**
 * `defineResource<T>({ value: 0 }, 'Score')` -> a shape: each field whose default is a literal number, boolean or
 * string, one f64 in the block the host mirrors. Any other field (an object, a computed value) stays on the
 * host, named only in `declared`: the host copies a block by field name, so it is never touched, and a system that names it is
 * refused there.
 */
function resourceShapeOf(call: ts.CallExpression, name: string): CompShape | null {
    const defaults = call.arguments[0];
    if (!defaults || !ts.isObjectLiteralExpression(defaults)) return null;
    const fields = new Map<string, FieldSpec>();
    const declared: string[] = [];
    for (const prop of defaults.properties) {
        if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) return null;
        const init = ts.isPrefixUnaryExpression(prop.initializer)
            && prop.initializer.operator === ts.SyntaxKind.MinusToken
            ? prop.initializer.operand : prop.initializer;
        declared.push(prop.name.text);
        if (ts.isNumericLiteral(init)) fields.set(prop.name.text, { type: F64, enc: HOST_ENC, offset: null });
        else if ((ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init))
            && init === prop.initializer && engine().strings) {
            // The engine's id for it, as a component's string field holds it: the host turns it into one and back.
            fields.set(prop.name.text, { type: STR, enc: HOST_ENC, offset: null });
        } else if (init.kind === ts.SyntaxKind.TrueKeyword || init.kind === ts.SyntaxKind.FalseKeyword) {
            fields.set(prop.name.text, { type: BOOL, enc: HOST_ENC, offset: null });
        }
    }
    if (fields.size === 0) return null;
    return fields.size === declared.length ? { name, storage: 'host', fields } : { name, storage: 'host', fields, declared };
}

/** Two declarations of one name are the same component only if every field matches. */
function sameShape(a: CompShape, b: CompShape): boolean {
    if (a.fields.size !== b.fields.size) return false;
    for (const [k, f] of a.fields) {
        const other = b.fields.get(k);
        if (other?.type.k !== f.type.k || other.enc !== f.enc || other.offset !== f.offset) return false;
    }
    return true;
}

function normalizePath(p: string): string {
    return p.split(sep).join('/').toLowerCase();
}

/**
 * The source file is passed in rather than taken from the node: `getSourceFile()`
 * walks parent pointers, which only exist once the program has bound — a side
 * effect of calling getTypeChecker(), and not something to depend on.
 */
function lineOf(sf: ts.SourceFile, node: ts.Node): number {
    return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

/**
 * Lower every `defineSystem` in `files`. Builtin component and resource shapes
 * come in from the caller — EHT is their authority, and inventing a second copy
 * here is exactly the drift the ABI hash exists to prevent.
 *
 * `files` is ONE PROGRAM — one game project, the unit pipeline/ cooks. A
 * component's identity is its declared name WITHIN that program; declaring one
 * name twice with different fields is a diagnostic, never an overwrite.
 */
export function lowerProgram(
    files: readonly string[],
    builtins: ReadonlyMap<string, CompShape>,
    /** `root` names module-state resources by their path from it: a build passes
     *  the project root, so the accessors it appends name the same resource. */
    opts: {
        readonly root?: string;
        /** Go on past each refusal and report them all (`LowerResult.refusals`): a
         *  measurement, so a system refused anywhere still does not compile. */
        readonly collect?: boolean;
    } = {},
): LowerResult {
    const program = ts.createProgram([...files], {
        target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
        strict: true, noEmit: true, skipLibCheck: true, allowJs: false,
    });
    const comps = new Map<string, CompShape>(builtins);
    // A component's declared name and the const it is bound to are two different
    // things; move.ts happens to use one word for both, which is why this was
    // missing until a fixture used two.
    const bindings = new Map<string, string>();
    /** Event payloads, by declared name — a second namespace from components. */
    const events = new Map<string, CompShape>();
    const eventBindings = new Map<string, string>();
    /** Events declared with no payload value, which compiled code may not use. */
    const unpayloaded = new Set<string>();
    /** Resources the PROJECT declared, whose layout travels in the manifest. */
    const userResources = new Set<string>();
    const consts = new Map<string, ConstValue>();
    const fns = new Map<string, EirFn>();
    // Why a function could not be lowered, reported at the CALL SITE rather than
    // where it was declared: a helper nothing calls has blocked nothing, and a
    // diagnostic for it is noise that buries the list of real blockers.
    const fnFailures = new Map<string, string>();
    const systems: EirSystem[] = [];
    const diagnostics: Diagnostic[] = [];
    const seen: string[] = [];
    const systemBindings = new Map<string, string>();
    const required: string[] = [];
    const refusals: Diagnostic[] = [];
    /** Every resource the program names, a shape or not: what a call may pass as one. */
    const namedResources = new Set<string>();
    const callRegistry = { sites: new Map<string, CallSite>(), next: 0, resources: namedResources };

    // ts normalises fileName to forward slashes; a caller on Windows will not
    // have. Comparing them raw lowers nothing and reports no error at all.
    const wanted = new Set(files.map(normalizePath));
    const sources = program.getSourceFiles()
        .filter((sf) => wanted.has(normalizePath(sf.fileName)) && !sf.isDeclarationFile);

    // The engine's script-defined resources are mirrored as a project's are:
    // the manifest carries their field order for the runtime to lay them out.
    for (const name of Object.keys(engine().scriptResources ?? {})) if (comps.has(name)) userResources.add(name);
    const random = engine().random;
    if (random) {
        // The engine's, but a host record the manifest lays out: one field.
        comps.set(random.resource, {
            name: random.resource, storage: 'host',
            fields: new Map([['state', { type: F64, enc: HOST_ENC, offset: null }]]),
        });
        userResources.add(random.resource);
    }
    const root = opts.root ?? commonDirectory(files);
    const moduleStates = new Map<ts.SourceFile, ModuleState>();
    for (const sf of sources) {
        const state = moduleStateOf(sf, normalizePath(sf.fileName), root);
        if (!state) continue;
        moduleStates.set(sf, state);
        // A project resource like any `defineResource`: f64 per binding, laid
        // out by the ABI, its field order carried in the manifest.
        comps.set(state.resource, {
            name: state.resource, storage: 'host',
            fields: new Map(state.fields.map(([field, kind]) =>
                [field, { type: kind === 'boolean' ? BOOL : F64, enc: HOST_ENC, offset: null }])),
        });
        userResources.add(state.resource);
    }

    // Both scans carry the enclosing `const` name down instead of reading
    // node.parent: parent pointers exist only once the program has bound, which
    // is a side effect of getTypeChecker() and not a thing to depend on.
    /** `marked` is the `@compiled` tag from the enclosing statement, carried down
     *  to the `defineSystem` call the same way `binding` is. */
    type Visit = (node: ts.Node, binding: string | null, marked: boolean) => void;
    const walkTop = (sf: ts.SourceFile, visit: Visit): void => {
        const go = (node: ts.Node, binding: string | null, marked: boolean): void => {
            const here = marked || marksCompiled(node);
            visit(node, binding, here);
            if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
                go(node.initializer, node.name.text, here);
                return;
            }
            ts.forEachChild(node, (c) => go(c, null, here));
        };
        ts.forEachChild(sf, (c) => go(c, null, false));
    };

    // Constants and components first: a system in one file names both from another.
    // Only top-level `const`: a module `let` is state another system writes, folding it compiles a stale value.
    // A name two files declare folds only when both give the same value: a system names it unqualified.
    const touched = touchedObjects(sources);
    for (const [name, v] of moduleConsts(sources, touched)) consts.set(name, v);
    // Interfaces first: an event's payload may name one declared in another file.
    const interfaces = new Map<string, ts.InterfaceDeclaration>();
    for (const sf of sources) {
        ts.forEachChild(sf, (node) => {
            if (ts.isInterfaceDeclaration(node)) interfaces.set(node.name.text, node);
        });
    }
    for (const sf of sources) {
        walkTop(sf, (node, binding) => {
            if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return;
            if (node.expression.text === 'defineResource') {
                // A project's own resource is a shape like any other: its
                // DEFAULTS are a literal, so nothing here has to be taught
                // about it the way an engine service does.
                const named = node.arguments[1];
                if (!named || !ts.isStringLiteral(named)) return;
                // The name it answers to whatever its shape: a deferred call
                // names its receiver this way, and a service has no shape.
                if (binding) bindings.set(binding, named.text);
                namedResources.add(named.text);
                const shape = resourceShapeOf(node, named.text);
                if (!shape) {
                    diagnostics.push({
                        file: sf.fileName, line: lineOf(sf, node), kind: 'permanent', severity: 'note',
                        message: `defineResource('${named.text}') has no field whose default is a literal `
                            + 'number or boolean, or defaults that are not an object literal of plain names',
                    });
                    return;
                }
                comps.set(shape.name, shape);
                userResources.add(shape.name);
                if (binding) bindings.set(binding, shape.name);
                return;
            }
            if (node.expression.text === 'defineEvent') {
                const shape = eventShape(node, interfaces);
                if (!shape) {
                    diagnostics.push({
                        file: sf.fileName, line: lineOf(sf, node), kind: 'pending', severity: 'note',
                        message: 'defineEvent needs a payload whose fields are all number, boolean or Entity',
                    });
                    return;
                }
                const clash = comps.get(shape.name);
                if (clash && !sameShape(clash, shape)) {
                    diagnostics.push({
                        file: sf.fileName, line: lineOf(sf, node), kind: 'permanent', severity: 'note',
                        message: `'${shape.name}' is declared both as an event and as something else`
                            + ' — one program cannot hold two',
                    });
                    return;
                }
                // The payload as a VALUE, held against it as a type: the layout
                // comes from the type and the runtime can read only the value,
                // so a disagreement is two halves over different fields.
                const declared = declaredPayload(node);
                if (declared === null) unpayloaded.add(shape.name);
                else if (declared.join(',') !== [...shape.fields.keys()].join(',')) {
                    unpayloaded.add(shape.name);
                    diagnostics.push({
                        file: sf.fileName, line: lineOf(sf, node), kind: 'permanent', severity: 'note',
                        message: `'${shape.name}' declares the payload [${declared.join(', ')}] and its`
                            + ` type says [${[...shape.fields.keys()].join(', ')}] — one of the two moved`,
                    });
                }
                events.set(shape.name, shape);
                // ONE shape table downstream: a payload's fields are read the
                // same way a component's are, so every later pass finds them
                // without asking which kind of thing this name is.
                comps.set(shape.name, shape);
                if (binding) eventBindings.set(binding, shape.name);
                return;
            }
            const tag = node.expression.text === 'defineTag';
            if (!tag && node.expression.text !== 'defineComponent') return;
            const shape = componentShape(node, tag);
            if (!shape) {
                // Which is nearly always a FIELD, not the call: a default that
                // is an object, an array or a computed value has no fixed width,
                // and the pool that would hold the rows admits the same set.
                diagnostics.push({
                    file: sf.fileName, line: lineOf(sf, node),
                    kind: 'permanent', severity: 'note',
                    message: `defineComponent('${ts.isStringLiteral(node.arguments[0] ?? node) ? (node.arguments[0] as ts.StringLiteral).text : '…'}') `
                        + 'has a default that is not a literal number or boolean',
                });
                return;
            }
            const existing = comps.get(shape.name);
            if (existing && !sameShape(existing, shape)) {
                diagnostics.push({
                    file: sf.fileName, line: lineOf(sf, node), kind: 'permanent', severity: 'note',
                    message: `component '${shape.name}' is already declared with a different shape`
                        + ` — one program cannot hold two`,
                });
                return;
            }
            comps.set(shape.name, shape);
            if (binding) bindings.set(binding, shape.name);
        });
    }

    // The helpers, before the systems that call them: every signature first, then every body against all of them,
    // so a helper may call one written after it, itself, or one that calls it back. A call needs only its callee's
    // signature, and a helper's return is a number or a boolean, which the checker says before any body is lowered.
    const checker = program.getTypeChecker();
    const types = moduleTypes(new BoundChecker(checker));
    const helpers: { readonly name: string; readonly decl: ts.SignatureDeclaration; readonly body: ts.ConciseBody }[] = [];
    for (const sf of sources) {
        walkTop(sf, (node, binding) => {
            let name: string | null = null;
            let decl: ts.SignatureDeclaration | null = null;
            let body: ts.ConciseBody | undefined;
            if (ts.isFunctionDeclaration(node) && node.name && node.body) { name = node.name.text; decl = node; body = node.body; }
            else if (binding && ts.isArrowFunction(node)) { name = binding; decl = node; body = node.body; }
            if (!name || !decl || !body) return;
            // The shapes the helpers keep in arrays, as lowerModule notes them: each is an object held by reference.
            types.scan(decl);
            if (!helpers.some((h) => h.name === name)) helpers.push({ name, decl, body });
        });
    }
    // And the shapes system bodies and module constant arrays hold, before anything is lowered: whether a shape is
    // held by reference is decided over all of them at once.
    for (const sf of sources) {
        walkTop(sf, (node) => {
            if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'defineSystem'
                && node.arguments[1] && ts.isArrowFunction(node.arguments[1])) types.scan(node.arguments[1]);
        });
        for (const st of sf.statements) {
            if (ts.isVariableStatement(st) && (st.declarationList.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const) {
                for (const d of st.declarationList.declarations) if (d.initializer && ts.isArrayLiteralExpression(d.initializer)) types.scan(d.initializer);
            }
        }
    }
    // Module state by declaration: a name resolves, through the import it came by, to the binding it names.
    const sharedDecls = new Map<ts.Node, SharedBinding>();
    for (const [sf, state] of moduleStates) {
        for (const st of sf.statements) {
            if (!ts.isVariableStatement(st)) continue;
            for (const d of st.declarationList.declarations) {
                if (!ts.isIdentifier(d.name)) continue;
                const name = d.name.text;
                if (state.objects.includes(name)) sharedDecls.set(d, { state, name, object: true });
                else if (state.fields.some(([f]) => f === name)) sharedDecls.set(d, { state, name, object: false });
            }
        }
    }
    // What a name is declared as, through the import it came by.
    const declOf = (id: ts.Identifier): ts.Declaration | undefined => {
        let symbol = checker.getSymbolAtLocation(id);
        if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
        return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
    };
    const shared: SharedResolver = (id) => {
        const decl = declOf(id);
        return decl ? sharedDecls.get(decl) ?? null : null;
    };
    // Module constant tables: a top-level `const` array of literals nothing writes or hands on, of a type the
    // language layer has.
    const tableDecls = new Map<ts.Node, { name: string; init: ts.ArrayLiteralExpression }>();
    for (const sf of sources) {
        for (const st of sf.statements) {
            if (!ts.isVariableStatement(st) || (st.declarationList.flags & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const) continue;
            for (const d of st.declarationList.declarations) {
                if (!ts.isIdentifier(d.name) || !d.initializer) continue;
                let init: ts.Expression = d.initializer;
                while (ts.isParenthesizedExpression(init)) init = init.expression;
                if (!ts.isArrayLiteralExpression(init) || touched.has(d.name.text) || touched.has(EVERY_OBJECT)) continue;
                if (init.elements.some((e) => constValue(e, (n) => consts.get(n) ?? null) === null)) continue;
                if (types.of(checker.getTypeAtLocation(init))?.k !== 'list') continue;
                tableDecls.set(d, { name: d.name.text, init });
            }
        }
    }
    const tables: TableResolver = (id) => {
        const decl = declOf(id);
        return decl ? tableDecls.get(decl) ?? null : null;
    };
    // What each helper reaches of module state, what it calls included: its callers pass those resources in.
    const helperNames = new Set(helpers.map((h) => h.name));
    const reaches = new Map<string, Set<string>>();
    const calls = new Map<string, Set<string>>();
    for (const h of helpers) {
        const mine = new Set<string>();
        const callees = new Set<string>();
        const visit = (n: ts.Node): void => {
            if (ts.isIdentifier(n)) {
                const hit = shared(n);
                if (hit) mine.add(hit.state.resource);
            }
            if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && helperNames.has(n.expression.text)) {
                callees.add(n.expression.text);
            }
            ts.forEachChild(n, visit);
        };
        visit(h.body);
        reaches.set(h.name, mine);
        calls.set(h.name, callees);
    }
    for (let changed = true; changed;) {
        changed = false;
        for (const [name, mine] of reaches) {
            for (const callee of calls.get(name)!) {
                for (const r of reaches.get(callee) ?? []) if (!mine.has(r)) { mine.add(r); changed = true; }
            }
        }
    }
    const signatures = new Map<string, EirFn>();
    const make = (helper?: string): SystemLowerer => {
        const lowerer = new SystemLowerer(comps, bindings, consts, signatures, fnFailures, events, eventBindings, unpayloaded, shared);
        lowerer.tables = tables;
        if (helper) lowerer.sharedParams = [...reaches.get(helper) ?? []].sort();
        return lowerer;
    };
    for (const h of helpers) {
        // What a module function may return, a helper may: a system body holds the same values.
        const sig = checker.getSignatureFromDeclaration(h.decl);
        const rt = sig ? checker.getReturnTypeOfSignature(sig) : null;
        const ret = !rt ? null : rt.flags & ts.TypeFlags.Void ? VOID : types.of(rt);
        if (!ret) {
            fnFailures.set(h.name, 'a helper returns a value the language layer has no type for');
            continue;
        }
        try {
            const signature = make(h.name);
            signature.types = types;
            signatures.set(h.name, { name: h.name, params: signature.signatureParams(h.decl), locals: [], body: [], ret });
        } catch (e) {
            if (!(e instanceof NotInSubset)) throw e;
            fnFailures.set(h.name, e.message);
        }
    }
    for (const h of helpers) {
        const signature = signatures.get(h.name);
        if (!signature) continue;
        try {
            fns.set(h.name, lowerHelper(h.name, h.decl, h.body, signature.ret, make, types));
        } catch (e) {
            if (!(e instanceof NotInSubset)) throw e;
            fnFailures.set(h.name, e.message);
        }
    }
    // A body that did not lower leaves its callers calling nothing.
    refuseCallersOfMissing(fns, fnFailures);

    // Where undefined and NaN part ways in a helper compiled whole, it is left out, as a module function is.
    refuseUndefinedInHelpers(fns, fnFailures);

    for (const sf of sources) {
        walkTop(sf, (node, binding, marked) => {
            if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return;
            if (node.expression.text !== 'defineSystem') return;
            const name = systemName(node, binding);
            seen.push(name);
            if (binding) systemBindings.set(binding, name);
            if (marked) required.push(name);
            try {
                const [params, fn] = node.arguments;
                if (!params || !fn || !ts.isArrowFunction(fn)) {
                    throw new NotInSubset(node, 'defineSystem takes a parameter array and an arrow function');
                }
                const lowerer = new SystemLowerer(comps, bindings, consts, fns, fnFailures, events,
                    eventBindings, unpayloaded, shared);
                if (opts.collect) lowerer.collected = [];
                lowerer.callRegistry = callRegistry;
                lowerer.engineImports = engineImportsOf(sf);
                // One language for a system body and a helper: the heap the helpers have, a system has.
                lowerer.types = types;
                lowerer.tables = tables;
                const sys = lowerer.lower(name, params, fn);
                const collected = lowerer.collected ?? [];
                if (collected.length === 0) systems.push(sys);
                for (const [i, c] of collected.entries()) {
                    const d: Diagnostic = {
                        file: sf.fileName, line: lineOf(sf, c.node), message: c.message, kind: c.kind,
                        severity: marked ? 'error' : 'note', system: name,
                    };
                    refusals.push(d);
                    if (i === 0) diagnostics.push(d);
                }
            } catch (e) {
                if (!(e instanceof NotInSubset)) throw e;
                if (opts.collect) refusals.push({
                    file: sf.fileName, line: lineOf(sf, e.node), message: e.message, kind: e.kind,
                    severity: marked ? 'error' : 'note', system: name,
                });
                diagnostics.push({
                    file: sf.fileName, line: lineOf(sf, e.node), message: e.message, kind: e.kind,
                    // The marker does not change WHY a system was refused, only
                    // whether anybody has to act on it.
                    severity: marked ? 'error' : 'note',
                    system: name,
                });
            }
        });
    }

    return {
        module: { systems, comps, fns, events, userResources, calls: callRegistry.sites, structs: types.structs }, diagnostics, seen, systemBindings, required,
        moduleStates: [...moduleStates.values()],
        ...(opts.collect ? { refusals } : {}),
    };
}

/** The deepest directory every file is in. */
/** What `lowerModule` made of a program's functions. */
export interface ModuleLowering {
    /** Every function that lowered, exported or not: an export may call any of them. */
    readonly fns: ReadonlyMap<string, EirFn>;
    /** The exported functions that lowered, in source order: the module's entry points. */
    readonly exports: readonly string[];
    /** One per exported function that did not lower, saying why. */
    readonly diagnostics: readonly Diagnostic[];
    /** The exported functions that did not lower, and why: what a wrapper leaves to JS. */
    readonly refused: readonly { readonly name: string; readonly why: string }[];
    /** The functions that throw where JS would put undefined in a place typed to hold none (`guarded`). */
    readonly guarded: ReadonlySet<string>;
    /** The functions that ask something of JS, by themselves or by what they call. */
    readonly hosted: ReadonlySet<string>;
    /** The object shapes the functions use, by name. */
    readonly structs: ReadonlyMap<string, StructDef>;
    /** The module's variables the functions hold (`STATE`'s fields). */
    readonly variables: readonly {
        readonly name: string;
        /** Whether it may differ from its first value: else one held here and one JS holds are alike. */
        readonly changes: boolean;
        /** Whether code outside the module reads it, or may. */
        readonly exported: boolean;
        /** Every entry of the module that may reach it, and whether outside code may call that. */
        readonly reach: ReadonlyMap<string, boolean>;
    }[];
}

/** The module functions `fn` calls. */
function calleesOf(fn: EirFn): Set<string> {
    const out = new Set<string>();
    JSON.stringify(fn.body, (_k, v: unknown) => {
        const c = v as { e?: string; target?: { k: string; name?: string } } | null;
        if (c && c.e === 'call' && c.target?.k === 'fn') out.add(c.target.name!);
        return v;
    });
    return out;
}

/**
 * A helper a system calls, its signature declared (`ret` a number or a boolean). One `return` of an expression is
 * substituted by the inliner; any other body is compiled whole, a C function of its own the systems call, as a
 * module function is, taking numbers and booleans. What it holds may throw (a field of an array's missing
 * object): the system stops there, hands over what it wrote, and its host throws the same TypeError.
 */
function lowerHelper(
    name: string, decl: ts.SignatureDeclaration, body: ts.ConciseBody, ret: EirType,
    make: (helper: string) => SystemLowerer, types: ReturnType<typeof moduleTypes>,
): EirFn {
    let one: EirFn | null = null;
    try {
        one = make(name).lowerFn(name, decl.parameters, body);
    } catch (e) {
        if (!(e instanceof NotInSubset)) throw e;
    }
    if (one) {
        if (!sameType(one.ret, ret)) throw new NotInSubset(decl, `returns a ${typeName(one.ret)} where its signature says ${typeName(ret)}`);
        return one;
    }
    const lowerer = make(name);
    lowerer.types = types;
    lowerer.helper = true;
    return lowerer.lowerBody(name, decl.parameters, body, ret);
}

/**
 * refuseUndefinedComparisons for the helpers a system's program compiled whole (statements, not one return), and
 * what they call: the one-return helpers the inliner substitutes are expressions of a system, checked as it is.
 * A helper calling one the SSA does not take (an engine's string) is left out too, as it cannot be checked.
 */
function refuseUndefinedInHelpers(fns: Map<string, EirFn>, failures: Map<string, string>): void {
    const whole = [...fns.values()].filter((f) => f.body.length > 1 || f.body[0]?.s !== 'return').map((f) => f.name);
    if (whole.length === 0) return;
    const reach = new Map<string, EirFn>();
    const visit = (name: string): void => {
        const f = fns.get(name);
        if (!f || reach.has(name)) return;
        reach.set(name, f);
        for (const c of calleesOf(f)) visit(c);
    };
    whole.forEach(visit);
    const checked = new Map(reach);
    try {
        refuseUndefinedComparisons(checked, failures);
    } catch (e) {
        if (!(e instanceof Error) || !e.message.startsWith('ssa: ')) throw e;
        for (const name of whole) {
            failures.set(name, 'it calls a helper holding an engine\'s string, which the analysis compiling it whole does not take');
            checked.delete(name);
        }
    }
    for (const name of reach.keys()) if (!checked.has(name)) fns.delete(name);
}

/**
 * Leave out each function comparing two values that may both be a read from
 * outside an array (undefined equals itself, NaN does not), and its callers.
 * The whole module at once: a parameter is one when some call passes one.
 */
function refuseUndefinedComparisons(
    fns: Map<string, EirFn>, failures: Map<string, string>,
    /**
     * The function lowered so that an element that is not there is undefined itself (`precise`), and where that is not
     * enough so that one put where undefined cannot be throws (`guarded`), or null when it cannot be.
     */
    precisely: (name: string, guarded: boolean) => EirFn | null = () => null,
    needs: (f: EirFn) => readonly string[] = () => [],
    remake: () => void = () => {},
    /** The function whose lowering made `name`: one refused is lowered again with it. */
    whole: (name: string) => string = (name) => name,
): void {
    const tried = new Map<string, number>();
    const eased = new Set<string>();
    for (;;) {
        const ssa = new Map([...fns].map(([n, f]) => [n, buildSsa(f)]));
        const ranges = analyzeModule(ssa);
        const why = (n: string, f: SsaFn): string | null => {
            if (undefinedComparison(f, ranges.get(n)!) !== null) {
                return 'compares two values that may both be a read from outside an array: '
                    + 'JS has undefined === undefined, and the compiled NaN equals nothing';
            }
            if (undefinedText(f, ranges.get(n)!) !== null) {
                return 'gives a string operation a value that may be a read from outside an array: '
                    + 'JS writes undefined as "undefined" and takes it as no end, where the compiled NaN is "NaN" and 0';
            }
            if (undefinedPlus(f, ranges.get(n)!) !== null) {
                return 'adds a string that may be undefined (an array\'s element that is not there) to something that may not be a string: '
                    + 'JS then adds them as numbers, where the compiled code joins them';
            }
            const list = undefinedList(f, ranges.get(n)!);
            if (list) return `${list}: undefined and NaN are one value here`;
            const mistaken = mistakenPlain(f, ranges.get(n)!);
            return mistaken ? `${mistaken}: undefined and NaN are one value here` : null;
        };
        const refused = [...ssa].flatMap(([n, f]) => { const w = why(n, f); return w ? [[n, w] as const] : []; });
        if (refused.length === 0) return;
        const redone = new Set<string>(), waiting = new Set<string>();
        /** The functions that hand `name` a number or a string that may not be there, of their own reading, through whatever hands it on. */
        const givers = (name: string): Set<string> => {
            const out = new Set<string>();
            // Which parameter of which function: beside one that may not be there, another says nothing.
            const to = (ssa.get(name)?.params ?? []).flatMap((id, k) => (['f64', 'string'].includes(ssa.get(name)!.values[id]!.type.k) ? [[name, k] as const] : []));
            const seen = new Set(to.map(String));
            for (const [at, k] of to) {
                for (const [g, f] of ssa) {
                    const r = ranges.get(g)!;
                    for (const i of f.values) {
                        const a = i.op === 'call' && i.fn === at && r.reachable.has(i.block) ? i.args[k] : undefined;
                        const v = a === undefined ? null : f.values[a]!;
                        if (!v || v.type.nil || !(r.of(a!).undef || r.of(a!).nul)) continue;
                        if (v.op !== 'param') out.add(whole(g));
                        else if (!seen.has(String([g, v.index]))) { seen.add(String([g, v.index])); to.push([g, v.index]); }
                    }
                }
            }
            return out;
        };
        for (const [n, w] of refused) {
            // One of the layer's own helpers is many functions': each that hands it what may not be there is the one to answer,
            // or, where that is what a function it was given answers, each that calls it.
            if (n.startsWith('%') && !n.startsWith(CALL)) {
                const handed = givers(n);
                const from = [...(handed.size > 0 ? handed : [...ssa].flatMap(([g, f]) => (f.values.some((i) => i.op === 'call' && i.fn === n) ? [whole(g)] : [])))].filter((g) => !redone.has(g) && fns.has(g));
                for (const g of from) {
                    const f = (tried.get(g) ?? 0) > 1 ? null : precisely(g, true);
                    tried.set(g, 2);
                    if (f) { fns.set(g, f); redone.add(g); } else { failures.set(g, w); fns.delete(g); }
                }
                if (from.length > 0 || redone.size > 0) continue;
            }
            // Once more, telling the two apart: slower where it reads arrays, so only where it matters.
            const of = whole(n);
            if (waiting.has(of)) continue;
            if (redone.has(of)) { if (of !== n) fns.delete(n); continue; }
            const times = tried.get(of) ?? 0;
            // Handed what may not be there by another, that one throws in place of handing it on.
            if (times === 1 && !eased.has(of)) {
                eased.add(of);
                let any = false;
                for (const g of givers(n)) {
                    if (g === of || (tried.get(g) ?? 0) > 1) continue;
                    const f = precisely(g, true);
                    tried.set(g, 2);
                    if (!f) continue;
                    fns.set(g, f);
                    redone.add(g);
                    any = true;
                }
                // It may stand as it is now, with what it was made with.
                if (any) { waiting.add(of); continue; }
            }
            const again = times > 1 ? null : precisely(of, times === 1);
            tried.set(of, times + 1);
            if (again) {
                redone.add(of);
                fns.set(of, again);
                if (of !== n) fns.delete(n);
                continue;
            }
            failures.set(n, w);
            fns.delete(n);
        }
        refuseCallersOfMissing(fns, failures, needs, remake);
    }
}

/**
 * Leave out each function that says a value of any type is a `T` where some function puts one there that JS would let
 * it read as one and that is held here as something else: another shape a `T`'s fields may be read of, a table, an array
 * of other elements. What is left is a `T`, or no such thing at all, which throws.
 */
function refuseUnsureCasts(fns: Map<string, EirFn>, failures: Map<string, string>, types: ModuleTypes, whole: (name: string) => string): void {
    const put = new Map<string, EirType>();
    const said: { readonly by: string; readonly t: EirType }[] = [];
    for (const [name, f] of fns) {
        eachIn(f.body, (e) => {
            if (e.e === 'mix' && e.type.k === 'mix' && e.type.open) {
                for (const t of e.v.type.k === 'mix' ? e.v.type.of : [withNil(e.v.type, 0)]) if (isRef(t) && t.k !== 'string') put.set(typeName(t), t);
            }
            if (e.e === 'pick' && e.v.type.k === 'mix' && e.v.type.open && isRef(e.type) && e.type.k !== 'string') said.push({ by: name, t: withNil(e.type, 0) });
        });
    }
    for (const { by, t } of said) {
        const other = [...put.values()].find((x) => !sameType(x, t) && types.mayRead(x, t));
        if (!other) continue;
        for (const n of new Set([by, whole(by)])) {
            failures.set(n, `says an unknown is a ${typeName(t)}, where one may be a ${typeName(other)}`);
            fns.delete(n);
        }
    }
}

/** The functions of `fns` that ask something of JS, by themselves or by what they call. */
function hostedIn(fns: ReadonlyMap<string, EirFn>): Set<string> {
    const out = new Set([...fns.values()].filter((f) => f.host).map((f) => f.name));
    if (out.size === 0) return out;
    const calls = new Map([...fns].map(([n, f]) => [n, calleesOf(f)]));
    for (let more = true; more;) {
        more = false;
        for (const [n, of] of calls) if (!out.has(n) && [...of].some((c) => out.has(c))) { out.add(n); more = true; }
    }
    return out;
}

/** An Error of the module's holds what JS threw, where it is made of that: the one JS is given back. */
function keepThrown(fns: Map<string, EirFn>, structs: Map<string, StructDef>, error: string): void {
    const def = structs.get(error)!;
    if (def.fields.some(([n]) => n === HOST_ERROR)) return;
    const type = withNil(HOST, 1);
    (def.fields as [string, EirType][]).push([HOST_ERROR, type]);
    for (const f of fns.values()) {
        eachIn(f.body, (e) => {
            if (e.e === 'object' && e.type.k === 'obj' && e.type.name === error && !e.fields.some(([n]) => n === HOST_ERROR)) (e.fields as [string, Expr][]).push([HOST_ERROR, { e: 'nil', which: 1, type }]);
        });
    }
}

/** Every expression in `body`, at any depth. */
function eachIn(body: unknown, visit: (e: Expr) => void): void {
    if (typeof body !== 'object' || body === null) return;
    if (typeof (body as { e?: unknown }).e === 'string') visit(body as Expr);
    for (const v of Array.isArray(body) ? body : Object.values(body)) eachIn(v, visit);
}

/** Leave out each function calling one that is not in `fns`, and their callers in turn: none can be compiled. */
function refuseCallersOfMissing(fns: Map<string, EirFn>, failures: Map<string, string>, needs: (f: EirFn) => readonly string[] = () => [],
    /** Makes again what depends on which functions are left. */
    again: () => void = () => {}): void {
    for (let gone = true; gone;) {
        gone = false;
        again();
        for (const [n, f] of fns) {
            // A call of whichever function a value holds is made again without the ones that are gone.
            if (n.startsWith(CALL)) continue;
            const missing = [...calleesOf(f), ...needs(f)].find((c) => !fns.has(c));
            if (missing) {
                const why = failures.get(missing);
                failures.set(n, missing.startsWith(START) && why ? why : `'${missing}' cannot be lowered: ${failures.get(missing) ?? 'not lowered'}`);
                fns.delete(n);
                gone = true;
            }
        }
    }
}

/**
 * Types through the checker: numbers, booleans, and objects whose fields are
 * those or such objects. Shapes are structural, as TypeScript's are: one
 * StructDef per distinct set of fields, named after the first type seen with it.
 */
/** A string, or a union of them: `c ? 'a' : 'b'` has the type `'a' | 'b'`. */
function stringLike(t: ts.Type): boolean {
    if (t.flags & ts.TypeFlags.StringLike) return true;
    return t.isUnion() && t.types.every((u) => (u.flags & ts.TypeFlags.StringLike) !== 0);
}

/** Whether `n` is an assignment, or `++` or `--`. */
function isAssigning(n: ts.Expression): boolean {
    if (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) return n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken;
    return ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
}

/** Whether the name `name` is written in `n`. */
function uses(n: ts.Node, name: string): boolean {
    return (ts.isIdentifier(n) && n.text === name) || (ts.forEachChild(n, (c) => uses(c, name)) ?? false);
}

const ERRORS = ERROR_CLASSES;

/** `super(...)`, a statement of its own, or null. */
function superCall(st: ts.Statement): ts.CallExpression | null {
    return ts.isExpressionStatement(st) && ts.isCallExpression(st.expression) && st.expression.expression.kind === ts.SyntaxKind.SuperKeyword ? st.expression : null;
}

/** Whether `n` gives `this` its field `name`, functions inside it aside. */
function givesField(n: ts.Node, name: string): boolean {
    if (ts.isFunctionLike(n)) return false;
    return (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(n.left) && n.left.expression.kind === ts.SyntaxKind.ThisKeyword && n.left.name.text === name)
        || (ts.forEachChild(n, (c) => givesField(c, name)) ?? false);
}

function usesThis(n: ts.Node): boolean {
    return n.kind === ts.SyntaxKind.ThisKeyword || (ts.forEachChild(n, usesThis) ?? false);
}

/** Whether `n` returns, functions inside it aside. */
function returnsIn(n: ts.Node): boolean {
    return ts.isReturnStatement(n) || (!ts.isFunctionLike(n) && (ts.forEachChild(n, returnsIn) ?? false));
}

/** A number, or a union of them: `1 | 2 | 4`. */
function numberLike(t: ts.Type): boolean {
    if (t.flags & ts.TypeFlags.NumberLike) return true;
    return t.isUnion() && t.types.every((u) => (u.flags & ts.TypeFlags.NumberLike) !== 0);
}

/** Whether `n` holds a `break` that leaves the switch it is in, `top` one of the switch's own statements. */
function breaksSwitch(n: ts.Node, top = false): boolean {
    if (ts.isBreakStatement(n)) return !top && !n.label;
    if (ts.isIterationStatement(n, false) || ts.isSwitchStatement(n) || ts.isFunctionLike(n)) return false;
    // A block that is all of a case's statements is the case.
    if (top && ts.isBlock(n)) return n.statements.some((s) => breaksSwitch(s, true));
    return ts.forEachChild(n, (c) => breaksSwitch(c)) ?? false;
}

/** Whether nothing runs after `n`: it returns, throws or goes on with a loop, on every path. */
function leaves(n: ts.Statement): boolean {
    if (ts.isReturnStatement(n) || ts.isThrowStatement(n) || ts.isContinueStatement(n)) return true;
    if (ts.isBlock(n)) { const last = n.statements[n.statements.length - 1]; return last !== undefined && leaves(last); }
    return ts.isIfStatement(n) && n.elseStatement !== undefined && leaves(n.thenStatement) && leaves(n.elseStatement);
}

function moduleTypes(bound: BoundChecker, names: ModuleNames | null = null): ModuleTypes {
    const { checker } = bound;
    const structs = new Map<string, StructDef>();
    const byKey = new Map<string, string>();
    /**
     * The shapes held by reference (`obj`), by key: one an array holds, one that holds an array, one
     * a field of such a shape is, and one holding a field of such a shape (a copy of it would split
     * what JS keeps one).
     */
    const boxed = new Set<string>();
    /** A class's instance: nominal, its fields those it declares; null for any other type, `why` for one not compiled. */
    const instanceOf = (t: ts.Type): { readonly key: string; readonly fields: readonly ts.Symbol[]; readonly why: string | null } | null => {
        const cls = names?.classOf(t);
        if (!cls) return null;
        const tree = cls.why ? null : names!.treeOf(cls.decl);
        if (tree) return treeInstance(t, cls.decl, tree);
        // A generic class is one for each set of types.
        const params = cls.decl.typeParameters?.length ?? 0;
        const args = params > 0 ? checker.getTypeArguments(t as ts.TypeReference).slice(0, params) : [];
        const of = args.map((a) => (a === t ? 'itself' : keyOf(a)));
        const at = `${symbolId(cls.symbol)}<${of.map((k) => k ?? '?').join()}>`;
        const why = of.some((k) => !k) ? `class ${cls.symbol.name} is generic, of a type this layer does not hold` : cls.why;
        let known = classes.get(at);
        if (!known) {
            const fields = checker.getPropertiesOfType(t).filter((p) => p.declarations?.some((d) => ts.isPropertyDeclaration(d) || ts.isParameter(d)));
            known = { key: `{class ${classes.size}}`, fields, why };
            classes.set(at, known);
        }
        return known;
    };
    /** The class at the root of the tree `t`, an instance of one of its classes, is of: a generic one, as `t` is one of it. */
    const rootOf = (t: ts.Type, decl: ts.ClassDeclaration): ts.Type => {
        let at = t;
        for (let c = names!.parentOf(decl); c; c = names!.parentOf(c)) at = checker.getBaseTypes(at as ts.InterfaceType)[0] ?? at;
        return at;
    };
    const treeKey = (t: ts.Type, decl: ts.ClassDeclaration, tree: Tree): string | null => {
        const root = tree.root as ts.ClassDeclaration;
        const id = symbolId(checker.getSymbolAtLocation(root.name!)!);
        const params = root.typeParameters?.length ?? 0;
        if (params === 0) return String(id);
        const keys = checker.getTypeArguments(rootOf(t, decl) as ts.TypeReference).slice(0, params).map((a) => keyOf(a));
        return keys.some((k) => !k) ? null : `${id}<${keys.join()}>`;
    };
    interface TreeInstance { readonly key: string; readonly fields: readonly ts.Symbol[]; readonly why: string | null; readonly common: readonly string[] }
    /** Instances of a tree of classes are of one shape, with the fields of all of them. */
    const treeInstance = (t: ts.Type, decl: ts.ClassDeclaration, tree: Tree): TreeInstance => {
        const key = tree.root === 'Error' ? 'Error' : treeKey(t, decl, tree);
        if (!key) return { key: '{class ?}', fields: [], why: `class ${decl.name!.text} is generic, of a type this layer does not hold`, common: [] };
        const known = classes.get(`tree ${key}`) as TreeInstance | undefined;
        if (known) return known;
        const fieldsIn = (x: ts.Type): ts.Symbol[] => checker.getPropertiesOfType(x).filter((p) => p.declarations?.some((d) => ts.isPropertyDeclaration(d) || ts.isParameter(d)));
        const all: ts.Type[] = tree.root === 'Error' ? [] : [rootOf(t, decl)];
        for (const c of tree.classes) {
            if (c === tree.root) continue;
            const own = checker.getTypeAtLocation(c);
            if (tree.root === 'Error' || bound.within(null, () => treeKey(own, c, tree)) === key) all.push(own);
        }
        const made: TreeInstance = { key: `{class ${classes.size}}`, fields: [...new Set(all.flatMap(fieldsIn))], why: null, common: tree.root === 'Error' ? [] : fieldsIn(all[0]!).map(nameOf) };
        classes.set(`tree ${key}`, made);
        return made;
    };
    const symbolIds = new Map<ts.Symbol, number>();
    const symbolId = (s: ts.Symbol): number => { let n = symbolIds.get(s); if (n === undefined) symbolIds.set(s, n = symbolIds.size); return n; };
    const classes = new Map<string, { readonly key: string; readonly fields: readonly ts.Symbol[]; readonly why: string | null }>();
    /** A field's name as written: a private one's symbol has another. */
    const nameOf = (p: ts.Symbol): string => {
        const d = p.declarations?.[0] as (ts.Declaration & { readonly name?: ts.Node }) | undefined;
        return d?.name && ts.isPrivateIdentifier(d.name) ? d.name.text : p.name;
    };
    /** What a function type takes and answers, when it is one signature this layer may call; null for any other type. */
    const signatureOf = (t: ts.Type): { readonly params: readonly { readonly t: ts.Type; readonly optional: boolean }[]; readonly ret: ts.Type } | null => {
        if (!names || !(t.flags & ts.TypeFlags.Object)) return null;
        const [sig, more] = checker.getSignaturesOfType(t, ts.SignatureKind.Call);
        if (!sig || more || sig.typeParameters || checker.getPropertiesOfType(t).length > 0 || checker.getSignaturesOfType(t, ts.SignatureKind.Construct).length > 0) return null;
        const params = sig.parameters.map((p) => {
            const d = p.valueDeclaration;
            const said = d && ts.isParameter(d) ? d : null;
            return said?.dotDotDotToken ? null : { t: checker.getTypeOfSymbol(p), optional: (p.flags & ts.SymbolFlags.Optional) !== 0 || (said ? checker.isOptionalParameter(said) : false) };
        });
        return params.some((p) => !p) ? null : { params: params as { t: ts.Type; optional: boolean }[], ret: checker.getReturnTypeOfSignature(sig) };
    };
    /** Whether `t` is the library's Error, or one of its classes. */
    const errorLike = (t: ts.Type): boolean => names !== null && (ofErrors(t) || libError(t));
    /** Whether `t` is an instance of a class of the module that extends the library's Error. */
    const ofErrors = (t: ts.Type): boolean => { const c = names!.classOf(t); return c !== null && !c.why && names!.treeOf(c.decl)?.root === 'Error'; };
    const libError = (t: ts.Type): boolean => ERRORS.has(t.getSymbol()?.name ?? '')
        && t.getSymbol()!.declarations!.some((d) => /[\\/]lib\.[^\\/]+\.d\.ts$/.test(d.getSourceFile().fileName));
    const fieldsOf = (t: ts.Type): readonly ts.Symbol[] | null => {
        if (errorLike(t)) return null;
        const cls = instanceOf(t);
        if (cls) return cls.why ? null : cls.fields;
        if (tableOf(t)) return null;
        if (checker.isTupleType(t)) {
            // Each element is there: an optional or a rest one is an array of some other length.
            const { elementFlags } = (t as ts.TupleTypeReference).target;
            if (elementFlags.length === 0 || elementFlags.some((x) => x !== ts.ElementFlags.Required)) return null;
            return elementFlags.map((_, i) => t.getProperty(String(i))!);
        }
        // `A & B` of two objects is an object with the fields of both.
        const both = names !== null && t.isIntersection() && t.types.every((u) => (u.flags & ts.TypeFlags.Object) !== 0);
        if ((!(t.flags & ts.TypeFlags.Object) && !both) || checker.isArrayType(t)) return null;
        if (checker.getSignaturesOfType(t, ts.SignatureKind.Call).length > 0) return null;
        const props = checker.getPropertiesOfType(t);
        return props.length === 0 ? null : props;
    };
    /** Whether `t` says nothing of what its values are: `{}`, `object`, `unknown` but for its nothings, an interface with no members. */
    const anything = (t: ts.Type): boolean => names !== null && ((t.flags & (ts.TypeFlags.NonPrimitive | ts.TypeFlags.Unknown)) !== 0
        || ((t.flags & ts.TypeFlags.Object) !== 0 && !instanceOf(t) && !checker.isArrayType(t) && !checker.isTupleType(t) && checker.getPropertiesOfType(t).length === 0 && checker.getIndexInfosOfType(t).length === 0
            && checker.getSignaturesOfType(t, ts.SignatureKind.Call).length === 0 && checker.getSignaturesOfType(t, ts.SignatureKind.Construct).length === 0));
    /** `t` without undefined and null, and which of them it had (1, 2; an optional field's type has undefined). */
    const split = (t: ts.Type): { t: ts.Type; nil: number } => {
        // `this`, in a class, is an instance of it.
        if (t.flags & ts.TypeFlags.TypeParameter && (t as { readonly isThisType?: boolean }).isThisType) t = checker.getBaseConstraintOfType(t) ?? t;
        t = bound.resolve(t);
        const nil = bound.nilOf(t);
        const only = bound.only(t);
        return { t: only ?? (nil ? checker.getNonNullableType(t) : t), nil };
    };
    const elemOf = (t: ts.Type): ts.Type | null => (checker.isArrayType(t) ? checker.getTypeArguments(t as ts.TypeReference)[0] ?? null : null);
    /** The standard library's `Set<K>` or `Map<K, V>`, with its type arguments, or null. */
    /** What a plain object used as a table is keyed by and holds (`{ [name: string]: number }`), or null. */
    const tableOf = (t: ts.Type): { kind: 'table'; args: readonly ts.Type[] } | null => {
        if (!names || !(t.flags & ts.TypeFlags.Object) || checker.isArrayType(t) || checker.isTupleType(t) || t.isClass()) return null;
        const infos = checker.getIndexInfosOfType(t);
        const by = infos.find((i) => i.keyType.flags & ts.TypeFlags.String) ?? infos.find((i) => i.keyType.flags & ts.TypeFlags.Number);
        if (!by || infos.length > 2 || checker.getSignaturesOfType(t, ts.SignatureKind.Call).length > 0) return null;
        // An array's or the library's own object, which is more than its entries.
        const symbol = t.getSymbol();
        if (symbol && !symbol.name.startsWith('__') && symbol.declarations?.some((d) => /[\\/]lib\.[^\\/]+\.d\.ts$/.test(d.getSourceFile().fileName))) return null;
        return { kind: 'table', args: [by.keyType, by.type] };
    };
    const collOf = (t: ts.Type): { kind: 'set' | 'map' | 'table'; args: readonly ts.Type[]; weak?: true } | null => {
        const table = tableOf(t);
        if (table) return table;
        const symbol = t.getSymbol();
        // Read only is TypeScript's word: it is one Set or Map whoever may write it.
        const said = symbol?.name.replace(/^Readonly/, '');
        const weak = names !== null && (said === 'WeakMap' || said === 'WeakSet');
        const name = weak ? said!.slice(4) : said;
        if ((name !== 'Set' && name !== 'Map') || !(t.flags & ts.TypeFlags.Object)) return null;
        // The standard library's, not a project's own class of the name.
        if (!symbol!.declarations?.some((d) => /[\\/]typescript[\\/]lib[\\/]lib\.[^\\/]+\.d\.ts$/.test(d.getSourceFile().fileName))) return null;
        const args = checker.getTypeArguments(t as ts.TypeReference);
        return args.length === (name === 'Set' ? 1 : 2) ? { kind: name === 'Set' ? 'set' : 'map', args, ...(weak ? { weak: true } : {}) } : null;
    };
    /** The element type of the standard library's typed array `t` is, or null. */
    const typedArrayOf = (t: ts.Type): ArrayElem | null => {
        const symbol = names && t.flags & ts.TypeFlags.Object ? t.getSymbol() : undefined;
        const elem = symbol && Object.hasOwn(ARRAY_CTORS, symbol.name) ? ARRAY_CTORS[symbol.name]! : null;
        return elem && symbol!.declarations?.some((d) => /[\\/]lib\.[^\\/]+\.d\.ts$/.test(d.getSourceFile().fileName)) ? elem : null;
    };
    /** A number branded with a tag (`Entity`): a number at run time. */
    const branded = (t: ts.Type): boolean => t.isIntersection() && t.types.some((x) => (x.flags & ts.TypeFlags.NumberLike) !== 0);
    /**
     * A shape's key, by its structure: each field's name and what it is, a shape inside written out. Null
     * for what no shape holds (a string, a function), and for a shape that holds itself, which has no
     * key written out.
     */
    /**
     * The object types some union names together, as sets of their keys: each set is one shape (`StructDef.family`).
     * One already given its shape takes no other: what was compiled with it would not have the new fields.
     */
    const parents = new Map<string, string>();
    const find = (key: string): string => { let k = key; for (let p = parents.get(k); p !== undefined; p = parents.get(k)) k = p; return k; };
    /** A type, with what the code it was met in was bound to. */
    interface Met { readonly t: ts.Type; readonly in: Binding | null }
    const familyTypes = new Map<string, Met[]>();
    const shaped = new Set<string>();
    const isShape = (t: ts.Type): boolean => fieldsOf(t) !== null && !instanceOf(t) && !checker.isTupleType(t) && !collOf(t) && !typedArrayOf(t) && !branded(t);
    /** One family made of `objs`, each a shape with a key, or false where one has its shape already. */
    const link = (objs: readonly ts.Type[], stack: ts.Type[]): boolean => {
        const keys = objs.map((u) => keyOf(u, stack)!);
        const fresh = objs.filter((u, i) => {
            const list = familyTypes.get(keys[i]!) ?? [];
            if (!list.some((m) => m.t === u && m.in === bound.now)) list.push({ t: u, in: bound.now });
            familyTypes.set(keys[i]!, list);
            const a = find(keys[0]!), b = find(keys[i]!);
            if (a === b) return i === 0;
            if (shaped.has(a) || shaped.has(b)) return true;
            parents.set(b, a);
            return true;
        });
        if (keys.some((k) => find(k) !== find(keys[0]!))) return false;
        if (fresh.length < 2) return true;
        // A field two of them have is one place: the objects they each hold there are of one family too.
        const names = new Map<string, ts.Type[]>();
        for (const u of objs) for (const p of fieldsOf(u)!) names.set(nameOf(p), [...(names.get(nameOf(p)) ?? []), checker.getTypeOfSymbol(p)]);
        for (const list of names.values()) if (list.length > 1) together(list, stack);
        return true;
    };
    /** The objects each of `list` is, or holds as its elements or values, made families. */
    const together = (list: readonly ts.Type[], stack: ts.Type[]): void => {
        const all = list.flatMap((t) => { const at = split(t).t; return at.isUnion() ? at.types : [at]; });
        const objs = all.filter(isShape).filter((u) => keyOf(u, stack) !== null);
        if (objs.length > 1) link(objs, stack);
        const elems = all.flatMap((t) => { const e = elemOf(t); return e ? [e] : []; });
        if (elems.length > 1) together(elems, stack);
        const values = all.flatMap((t) => { const c = collOf(t); return c && c.kind !== 'set' ? [c.args[1]!] : []; });
        if (values.length > 1) together(values, stack);
    };
    const unionKey = (t: ts.UnionType, stack: ts.Type[]): string | null => {
        const objs = t.types.filter(isShape);
        const others = t.types.filter((u) => !isShape(u));
        const keys = objs.map((u) => keyOf(u, stack));
        const rest = others.map((u) => keyOf(u, stack));
        if (keys.some((k) => !k) || rest.some((k) => !k)) return null;
        if (!link(objs, stack)) return null;
        const named = [...new Set([...keys, ...rest] as string[])].sort().join('|');
        if (others.length > 0) return `<${named}>`;
        const key = `{any ${named}}`;
        if (find(key) !== find(keys[0]!)) {
            if (shaped.has(find(keys[0]!))) return null;
            parents.set(find(key), find(keys[0]!));
        }
        return key;
    };
    /** Every object type of the family `key` is in, each kind of it once: by its fields and what its tags are. */
    const familyOf = (key: string): Met[] => {
        const root = find(key);
        const all = [...familyTypes].filter(([k]) => find(k) === root).flatMap(([, ts_]) => ts_);
        const seenKinds = new Set<string>();
        return all.filter((met) => {
            const m = memberInfo(met);
            const said = JSON.stringify([m.fields, m.optional, m.tags, bound.within(met.in, () => fieldsOf(met.t)!.map((p) => keyOf(checker.getTypeOfSymbol(p))))]);
            return !seenKinds.has(said) && seenKinds.add(said);
        });
    };
    const memberInfo = ({ t, in: binding }: Met): FamilyMember => bound.within(binding, () => {
        const tags: Record<string, string | number | boolean> = {};
        const props = fieldsOf(t)!;
        for (const p of props) {
            const pt = checker.getTypeOfSymbol(p);
            if (pt.isStringLiteral() || pt.isNumberLiteral()) tags[nameOf(p)] = pt.value;
            else if (pt.flags & ts.TypeFlags.BooleanLiteral) tags[nameOf(p)] = checker.typeToString(pt) === 'true';
        }
        return { fields: props.map(nameOf), optional: props.filter((p) => p.flags & ts.SymbolFlags.Optional).map(nameOf), tags };
    });
    /** Each family's types by its shape's name, in the order KIND counts them. */
    const kindsOf = new Map<string, readonly Met[]>();
    const memberOf = (name: string, t: ts.Type): number => {
        const all = kindsOf.get(name)!;
        const exact = all.findIndex((m) => checker.isTypeAssignableTo(t, m.t));
        if (exact >= 0) return exact;
        // A literal whose tags TypeScript widened: by the fields it has.
        const has = new Set(checker.getPropertiesOfType(t).map(nameOf));
        const like = all.findIndex((m) => { const i = memberInfo(m); return i.fields.every((n) => has.has(n) || i.optional.includes(n)) && [...has].every((n) => i.fields.includes(n)); });
        return Math.max(0, like);
    };

    /** The types that hold themselves, through whatever they hold: each its own shape, by name rather than by its fields. */
    const recursive = { has: (t: ts.Type): boolean => scope(t).recursive.has(t), get: (t: ts.Type): string | undefined => scope(t).recursive.get(t), name: (t: ts.Type): void => {
        // One of a generic type is known by it and by what it is of, however it is written.
        const symbol = t.aliasSymbol ?? t.getSymbol();
        const mine = symbol?.declarations?.some((d) => !d.getSourceFile().isDeclarationFile) ?? false;
        const of = !mine || naming.has(t) ? undefined : t.aliasSymbol ? t.aliasTypeArguments : (t as ts.TypeReference).target ? checker.getTypeArguments(t as ts.TypeReference) : undefined;
        naming.add(t);
        const args = of?.map((a) => (a === t ? 'itself' : keyOf(a)));
        naming.delete(t);
        const said = symbol && args && args.length > 0 && args.every((k) => k) ? `{own ${symbolId(symbol)}<${args.join()}>}` : `{own ${owns++}}`;
        scope(t).recursive.set(t, said);
    } };
    let owns = 0;
    /** Those being named: one its own arguments lead back to is named by its place. */
    const naming = new Set<ts.Type>();
    /** What is known of each type, as the code being looked at is bound: one that mentions a type parameter is another where that is. */
    interface Scope { readonly recursive: Map<ts.Type, string>; readonly keys: Map<ts.Type, string | null>; readonly walked: Set<ts.Type>; readonly heldNoted: Set<ts.Type> }
    const scopes = new Map<string, Scope>();
    const frees = new Map<ts.Type, boolean>();
    /** Whether `t` mentions no type parameter, as far as where it is written shows: it is then one type under every binding. */
    const free = (t: ts.Type): boolean => {
        const was = frees.get(t);
        if (was !== undefined) return was;
        const before = frees.size;
        frees.set(t, true);
        const is = ((): boolean => {
            if (t.flags & (ts.TypeFlags.Instantiable)) return false;
            if (t.isUnionOrIntersection()) return t.types.every(free);
            const target = (t as ts.TypeReference).target as ts.Type | undefined;
            const args = [...(t.aliasTypeArguments ?? []), ...(target ? bound.plain.getTypeArguments(t as ts.TypeReference) : [])];
            if (!args.every((a) => (a as { readonly isThisType?: boolean }).isThisType || free(a))) return false;
            return (t.getSymbol()?.declarations ?? []).every((d) => {
                for (let at: ts.Node = args.length > 0 ? d.parent : d; at && !ts.isSourceFile(at); at = at.parent) {
                    if (((at as { readonly typeParameters?: readonly unknown[] }).typeParameters?.length ?? 0) > 0) return false;
                }
                return true;
            });
        })();
        // Those found free only as this one was taken to be, on the way round, are to be asked again.
        if (!is) for (const x of [...frees.keys()].slice(before)) if (frees.get(x)) frees.delete(x);
        frees.set(t, is);
        return is;
    };
    const scope = (t: ts.Type): Scope => {
        const id = bound.now && !free(t) ? bound.now.id : '';
        let s = scopes.get(id);
        if (!s) scopes.set(id, s = { recursive: new Map(), keys: new Map(), walked: new Set(), heldNoted: new Set() });
        return s;
    };
    const keyOf = (whole: ts.Type, stack: ts.Type[] = []): string | null => {
        const { t, nil } = split(whole);
        // Only ever nothing (`labels: undefined`).
        if (nil && names && t.flags & ts.TypeFlags.Never) return `?${nil}f64`;
        if (nil) { const k = keyOf(t, stack); return k ? `?${nil}${k}` : null; }
        if (anything(t)) return 'any';
        if (numberLike(t)) return 'f64';
        if (t.flags & ts.TypeFlags.BooleanLike) return 'bool';
        if (stringLike(t)) return 'string';
        const typed = typedArrayOf(t);
        if (typed) return `buf:${typed}`;
        if (names && nil === 0 && t.isUnion()) {
            // One that holds itself with no object between (`type Json = string | Json[]`) has no key written out.
            for (let i = stack.length - 1; i >= 0 && stack[i]!.isUnion(); i--) if (stack[i] === t) return null;
            return unionKey(t, [...stack, t]);
        }
        const elem = elemOf(t);
        if (elem) {
            const e = keyOf(elem, stack);
            return e ? `${e}[]` : null;
        }
        if (stack.length > (names ? 60 : 8)) return null;
        const at = stack.indexOf(t);
        if (at >= 0) {
            // A system's heap is the engine's, which nothing looks through for a cycle.
            if (!names) return null;
            for (const x of stack.slice(at)) if (!x.isUnion() && !recursive.has(x)) recursive.name(x);
            return instanceOf(t)?.key ?? recursive.get(t)!;
        }
        const known = scope(t).keys.get(t);
        if (known !== undefined) return known;
        const key = shapeKey(t, stack);
        scope(t).keys.set(t, key);
        return key;
    };
    const shapeKey = (t: ts.Type, stack: ts.Type[]): string | null => {
        if (errorLike(t)) return 'error';
        if (branded(t)) return 'f64';
        const sig = signatureOf(t);
        if (sig) {
            const inside = [...stack, t];
            const parts = [...sig.params.map((p) => keyOf(p.t, inside)), sig.ret.flags & ts.TypeFlags.Void ? 'void' : keyOf(sig.ret, inside)];
            return parts.every((p) => p) ? `{fn ${parts.join(',')}}` : null;
        }
        const coll = collOf(t);
        if (coll) {
            const parts = coll.args.map((a) => keyOf(a, [...stack, t]));
            return parts.every((p) => p) ? `${coll.weak ? 'weak ' : ''}${coll.kind}<${parts.join(',')}>` : null;
        }
        const props = fieldsOf(t);
        if (!props) return null;
        const parts: string[] = [];
        for (const p of props) {
            const k = keyOf(checker.getTypeOfSymbol(p), [...stack, t]);
            if (!k) return null;
            parts.push(`${p.name}:${k}`);
        }
        const cls = instanceOf(t);
        if (cls) return cls.key;
        const itself = recursive.get(t);
        if (itself) return itself;
        return `{${checker.isTupleType(t) ? 'tuple ' : ''}${parts.sort().join(';')}}`;
    };
    /** Each shape seen, by key: what its fields are (a number, an array, a shape) and the shapes they hold. */
    const seen = new Map<string, { arrays: boolean; inside: string[] }>();
    const inArrays = new Set<string>();
    /** A type a collection holds: what it is, or its elements are, is held by reference. */
    const noteHeld = (t: ts.Type): void => {
        if (scope(t).heldNoted.has(t)) return;
        scope(t).heldNoted.add(t);
        for (let at: ts.Type | null = t; at;) {
            const base: ts.Type = split(at).t;
            const k = note(base);
            if (k?.startsWith('{')) inArrays.add(k);
            const inner = collOf(base);
            if (inner) { inner.args.forEach(noteHeld); return; }
            at = elemOf(base);
        }
    };
    const note = (whole: ts.Type): string | null => {
        const { t, nil } = split(whole);
        const key = keyOf(t);
        // What an error of the module's own holds is held by it, whichever way one is met.
        if (key === 'error' && !seen.has(key)) {
            seen.set(key, { arrays: true, inside: [] });
            for (const p of errorFields()) { const ft = checker.getTypeOfSymbol(p); note(ft); noteHeld(ft); }
        }
        if (names && t.isUnion() && key && !stringLike(t) && !numberLike(t)) {
            // One of several is held by reference, whichever it is, and so is each of them everywhere.
            if (seen.has(key)) return key;
            seen.set(key, { arrays: true, inside: [] });
            for (const u of t.types) { const k = note(u); if (k?.startsWith('{')) inArrays.add(k); }
            return key;
        }
        // What a function held as a value takes and answers goes through a call that knows only its type.
        const sig = signatureOf(t);
        if (sig && key && !seen.has(key)) {
            seen.set(key, { arrays: true, inside: [] });
            for (const p of [...sig.params.map((x) => x.t), sig.ret]) { const k = note(p); if (k?.startsWith('{')) inArrays.add(k); }
        }
        // One that may be nothing is an address or none: held by reference.
        if (nil && key?.startsWith('{')) inArrays.add(key);
        if (!key || !key.startsWith('{') || seen.has(key)) return key;
        // A key of fields read off something with none of its own (an intersection, a mapped type): nothing to note.
        const props = fieldsOf(t);
        if (!props) return key;
        // An instance is one object however it is held, and a tuple one array.
        const info = { arrays: instanceOf(t) !== null || checker.isTupleType(t) || recursive.has(t), inside: [] as string[] };
        seen.set(key, info);
        for (const p of props) {
            const ft = split(checker.getTypeOfSymbol(p)).t;
            // A string is counted, as an array is: a shape holding one is held by reference. So is a Set or a Map,
            // and the shapes a Map holds are held by reference too.
            if (stringLike(ft) || typedArrayOf(ft) || signatureOf(ft) || (names && ft.isUnion() && !numberLike(ft) && !(ft.flags & ts.TypeFlags.BooleanLike))) info.arrays = true;
            const coll = collOf(ft);
            if (coll) {
                info.arrays = true;
                coll.args.forEach(noteHeld);
                continue;
            }
            if (elemOf(ft)) {
                info.arrays = true;
                noteHeld(ft);
                continue;
            }
            const k = note(ft);
            note(checker.getTypeOfSymbol(p));
            if (k?.startsWith('{')) info.inside.push(k);
        }
        return key;
    };
    const settle = (): void => {
        for (const k of inArrays) boxed.add(k);
        for (const [k, info] of seen) if (info.arrays) boxed.add(k);
        for (let grew = true; grew;) {
            grew = false;
            for (const [k, info] of seen) {
                const add = (x: string): void => { if (!boxed.has(x)) { boxed.add(x); grew = true; } };
                // A shape held by reference holds its shapes by reference; one holding such a shape is one.
                if (boxed.has(k)) info.inside.forEach(add);
                if (info.inside.some((x) => boxed.has(x))) add(k);
            }
        }
    };
    /** The shapes made so far, in turn, and the keys of those refused. */
    const made: { readonly key: string; readonly name: string }[] = [];
    const refusedKeys = new Set<string>();
    /** The field a refused family's types have of types that cannot be told apart. */
    const clashes = new Map<string, string>();
    /** Whether TypeScript takes an `x` for a `y`: a literal's own type too, which it holds to its fields and no more where it is written. */
    const fitsAs = (x: ts.Type, y: ts.Type): boolean => {
        if (!((x as ts.ObjectType).objectFlags & ts.ObjectFlags.FreshLiteral) || !(x.flags & ts.TypeFlags.Object)) return checker.isTypeAssignableTo(x, y);
        return checker.getPropertiesOfType(y).every((p) => {
            const own = x.getProperty(p.name);
            return own ? fitsAs(checker.getTypeOfSymbol(own), checker.getTypeOfSymbol(p)) : (p.flags & ts.SymbolFlags.Optional) !== 0;
        });
    };
    /** The types each shape was made for. */
    const madeOf = new Map<string, readonly Met[]>();
    const mayRead = (from: EirType, to: EirType): boolean => {
        const array = (t: EirType): boolean => t.k === 'list' || (t.k === 'obj' && structs.get(t.name)!.tuple === true);
        if (array(from) || array(to)) return array(from) && array(to);
        if (isHostType(from) || isHostType(to)) return true;
        const plain = (t: EirType): boolean => t.k === 'map' && t.table === true;
        if (from.k === 'obj' && to.k === 'obj') {
            const a = structs.get(from.name)!, b = structs.get(to.name)!;
            if (a.fn || b.fn || a.own || b.own) return !!(a.fn ?? a.own) && !!(b.fn ?? b.own);
            const as = madeOf.get(from.name), bs = madeOf.get(to.name);
            if (!as || !bs) return b.fields.every(([n]) => n === ERROR_CLASS || a.fields.some(([m]) => m === n));
            return as.some((x) => bs.some((y) => bound.within(x.in, () => bound.mentioned(x.t).size > 0) || bound.within(y.in, () => bound.mentioned(y.t).size > 0) || fitsAs(x.t, y.t)));
        }
        // A table's entries read as fields; its methods, or its class, it has not.
        const fielded = (t: EirType): boolean => plain(t) || (t.k === 'obj' && ((d) => !d.cls && !d.error && !d.fn && !d.own)(structs.get(t.name)!));
        if (plain(from) || plain(to)) return fielded(from) && fielded(to);
        if ((from.k === 'set' || from.k === 'map') && (to.k === 'set' || to.k === 'map')) return true;
        return from.k === 'buf' && to.k === 'buf';
    };
    if (names) structs.set(HOST_SHAPE, { name: HOST_SHAPE, fields: [['id', F64]], boxed: true, own: true, host: true });
    const inHost = (t: ts.Type): boolean => {
        const object = (x: ts.Type): boolean => (x.flags & (ts.TypeFlags.Object | ts.TypeFlags.ESSymbolLike)) !== 0 || (x.isIntersection() && x.types.every(object));
        return names !== null && (t.isUnion() ? t.types.every(object) : object(t)) && of(t) === null;
    };
    /** What `of` is asked now, each inside the one before. */
    const asking: ts.Type[] = [];
    /** Whether the last asked holds itself with no object between: a table of itself, an array of arrays of itself. */
    const endless = (): boolean => {
        const t = asking[asking.length - 1]!;
        for (let i = asking.length - 2; i >= 0; i--) {
            const x = asking[i]!;
            if (x === t) return true;
            if (x.isUnion() ? x.types.some(isShape) : fieldsOf(x) !== null) return false;
        }
        return false;
    };
    const of = (whole: ts.Type, depth = 0): EirType | null => {
        asking.push(split(whole).t);
        try {
            return ofType(whole, depth);
        } finally {
            asking.pop();
        }
    };
    const ofType = (whole: ts.Type, depth: number): EirType | null => {
        if (noted) { noted = false; settle(); }
        const { t, nil } = split(whole);
        if (nil && names && t.flags & ts.TypeFlags.Never) return withNil(F64, nil);
        if (nil) {
            const plain = t.flags & ts.TypeFlags.Never ? null : ofType(t, depth);
            return plain && plain.k !== 'struct' && plain.k !== 'array' ? withNil(plain, nil) : null;
        }
        if (anything(t)) return OPEN;
        if (numberLike(t) || branded(t)) return F64;
        if (errorLike(t)) return errorType();
        const coll = collOf(t);
        if (coll && endless()) return null;
        if (coll) {
            const key = of(coll.args[0]!, depth + 1);
            if (!key || !mayHold(key) || (coll.kind === 'table' && (key.nil || (key.k !== 'f64' && key.k !== 'string')))) return null;
            // Held by nothing but what else holds it: an object, which says when it is let go of.
            if (coll.weak && (key.k !== 'obj' || key.nil)) return null;
            const weak = coll.weak ? { weak: true as const } : {};
            if (coll.kind === 'set') return { k: 'set', key, ...weak };
            const value = of(coll.args[1]!, depth + 1);
            if (!value || !mayHold(value)) return null;
            return { k: 'map', key, value, ...(coll.kind === 'table' ? { table: true } : {}), ...weak };
        }
        if (t.flags & ts.TypeFlags.BooleanLike) return BOOL;
        if (stringLike(t)) return STRING;
        const typed = typedArrayOf(t);
        if (typed) return { k: 'buf', elem: typed };
        if (names && t.isUnion()) {
            if ((!t.types.some(isShape) && endless()) || !keyOf(t)) return null;
            const objs = t.types.filter(isShape);
            const each = t.types.filter((u) => !isShape(u)).map((u) => of(u, depth + 1));
            if (objs.length > 0) each.push(familyShape(objs[0]!, depth));
            return each.some((x) => !x) ? null : mixOf(each as EirType[]);
        }
        const elem = elemOf(t);
        if (elem) {
            // number[] or an array of objects held by reference: at the top, or as a field of such an object.
            if (numberLike(elem)) return NUMBERS;
            if (endless()) return null;
            const e = of(elem, depth + 1);
            return e && mayHold(e) ? { k: 'list', elem: e } : null;
        }
        if (depth > (names ? 60 : 8)) return null;
        const sig = signatureOf(t);
        if (sig) {
            if (!keyOf(t)) return null;
            const params = sig.params.map((p) => { const x = of(p.t, depth + 1); return x && p.optional ? withNil(x, (x.nil ?? 0) | 1) : x; });
            const ret = sig.ret.flags & ts.TypeFlags.Void ? VOID : of(sig.ret, depth + 1);
            return !ret || params.some((p) => !p || p.k === 'struct') || ret.k === 'struct' ? null : fnType(params as EirType[], ret);
        }
        const known = fieldsOf(t) ? keyOf(t) : null;
        if (known && names && familyOf(known).length > 1) return familyShape(t, depth);
        const props = fieldsOf(t);
        const key = props ? keyOf(t) : null;
        if (!props || !key) return null;
        shaped.add(find(key));
        const held = boxed.has(key) || (names !== null && besideJs);
        const was = byKey.get(key);
        if (was) return held ? { k: 'obj', name: was } : { k: 'struct', name: was };
        if (refusedKeys.has(key)) return null;
        const fields: (readonly [string, EirType])[] = [];
        const said = (t.aliasSymbol ?? t.getSymbol())?.name;
        const base = said && /^[A-Za-z_][A-Za-z0-9_]*$/.test(said) ? said : checker.isTupleType(t) ? 'Tuple' : 'Object';
        let name = base === STATE ? `${STATE}_` : base;
        for (let n = 2; structs.has(name); n++) name = `${base}_${n}`;
        // Named before its fields are known, as one may be of this very type; and with it go those made of it, if it is refused.
        const from = made.length;
        made.push({ key, name });
        byKey.set(key, name);
        madeOf.set(name, [{ t, in: bound.now }]);
        const optional = props.filter((p) => p.flags & ts.SymbolFlags.Optional).map(nameOf);
        structs.set(name, { name, fields, boxed: held, ...(instanceOf(t) ? { cls: true } : {}), ...(checker.isTupleType(t) ? { tuple: true } : {}), ...(optional.length > 0 ? { optional } : {}) });
        const refuse = (): null => {
            for (const m of made.splice(from)) { byKey.delete(m.key); structs.delete(m.name); }
            refusedKeys.add(key);
            return null;
        };
        const common = (instanceOf(t) as { readonly common?: readonly string[] } | null)?.common;
        if (common) {
            fields.push([KIND, F64]);
            structs.set(name, { ...structs.get(name)!, common });
            const several = fieldTypes(props, depth);
            for (const [n, ft] of several) { if (!ft) return refuse(); fields.push([n, ft]); }
        }
        for (const p of common ? [] : props) {
            const ft = of(checker.getTypeOfSymbol(p), depth + 1);
            if (!ft) return refuse();
            // A shape held by value holds numbers, booleans and shapes held by value; one held by reference, any of these.
            if (held ? ft.k === 'struct' : ft.k === 'obj' || ft.k === 'list' || ft.k === 'string' || ft.k === 'set' || ft.k === 'map' || ft.k === 'buf') return refuse();
            fields.push([nameOf(p), ft]);
        }
        return held ? { k: 'obj', name } : { k: 'struct', name };
    };
    /** What one place holds that may be any of `list`, or null where they cannot be told apart. */
    const placeOf = (list: readonly EirType[]): EirType | null => {
        const nil = list.reduce((a, x) => a | (x.nil ?? 0), 0);
        if (list.every((x) => sameType(withNil(x, 0), withNil(list[0]!, 0)))) return withNil(list[0]!, nil);
        // Only ever nothing in one of them, it is what it is in the others, or nothing.
        return mixOf(list.filter((x) => !(x.k === 'f64' && x.nil) || list.every((y) => y.k === 'f64')));
    };
    /** What each field of `props` is held as, those of one name in one place; null where none can be. */
    const fieldTypes = (props: readonly ts.Symbol[], depth: number): Map<string, EirType | null> => {
        const all = new Map<string, (EirType | null)[]>();
        for (const p of props) all.set(nameOf(p), [...(all.get(nameOf(p)) ?? []), of(checker.getTypeOfSymbol(p), depth + 1)]);
        return new Map([...all].map(([n, list]): [string, EirType | null] => {
            const known = list.filter((x): x is EirType => x !== null && x.k !== 'struct');
            const ft = known.length === list.length ? placeOf(known) : null;
            return [n, ft && withNil(ft, known.reduce((a, x) => a | (x.nil ?? 0), 0))];
        }));
    };
    /** The one shape of every type in `t`'s family: all their fields, one of several types where theirs differ. */
    const familyShape = (t: ts.Type, depth: number): EirType | null => {
        const key = keyOf(t);
        if (!key) return null;
        const all = familyOf(key);
        if (all.length < 2) return of(t, depth);
        const root = find(key);
        const was = byKey.get(root);
        if (was) return { k: 'obj', name: was };
        if (refusedKeys.has(root)) return null;
        shaped.add(root);
        const said = (all[0]!.t.aliasSymbol ?? all[0]!.t.getSymbol())?.name;
        let name = said && /^[A-Za-z_][A-Za-z0-9_]*$/.test(said) && said !== STATE ? `${said}_any` : 'Any';
        for (let n = 2; structs.has(name); n++) name = `Any_${n}`;
        const from = made.length;
        made.push({ key: root, name });
        byKey.set(root, name);
        const fields: (readonly [string, EirType])[] = [[KIND, F64]];
        structs.set(name, { name, fields, boxed: true, family: all.map(memberInfo) });
        kindsOf.set(name, all);
        madeOf.set(name, all);
        const refuse = (): null => {
            for (const m of made.splice(from)) { byKey.delete(m.key); structs.delete(m.name); }
            refusedKeys.add(root);
            return null;
        };
        /** Each field's types, kept apart where no one place holds them all, and which each member has. */
        const types = new Map<string, EirType[]>();
        const kept = new Map<string, { readonly slot: string; readonly said: ts.Type[]; readonly of: EirType[] }[]>();
        const names = new Set(all.flatMap((m) => memberInfo(m).fields));
        const slots: Record<string, string>[] = all.map(() => ({}));
        for (const [i, m] of all.entries()) {
            const held = bound.within(m.in, () => fieldsOf(m.t)!.map((p) => { const t = checker.getTypeOfSymbol(p); return [nameOf(p), of(t, depth + 1), checker.getNonNullableType(t)] as const; }));
            for (const [n, ft, t] of held) {
                if (!ft || ft.k === 'struct') return refuse();
                const places = kept.get(n) ?? [];
                kept.set(n, places);
                let to = places.find((p) => placeOf([...p.of, ft]));
                // An object of one of the types may be taken for one of another where TypeScript lets it: only what it never
                // does is kept apart.
                if (places.some((p) => p !== to && p.said.some((x) => fitsAs(x, t) || fitsAs(t, x) || bound.within(m.in, () => bound.mentioned(t).size > 0)))) { clashes.set(root, n); return refuse(); }
                if (!to) {
                    let slot = n;
                    for (let k = 2; places.some((p) => p.slot === slot) || (slot !== n && names.has(slot.replace('%', '_'))); k++) slot = `${n}%${k}`;
                    places.push(to = { slot, said: [], of: [] });
                }
                to.said.push(t);
                to.of.push(ft);
                if (to.slot !== n) slots[i]![n] = to.slot;
                const list = types.get(to.slot);
                if (list) list.push(ft); else types.set(to.slot, [ft]);
            }
        }
        for (const [n, list] of types) {
            fields.push([n, withNil(placeOf(list)!, list.reduce((a, x) => a | (x.nil ?? 0), 0))]);
        }
        const family = structs.get(name)!.family!.map((m, i): FamilyMember => {
            const own = m.fields.flatMap((n): [string, EirType][] => {
                const shared = fields.find(([f]) => f === (slots[i]![n] ?? n))![1];
                const t = shared.k === 'mix' ? bound.within(all[i]!.in, () => of(checker.getTypeOfSymbol(fieldsOf(all[i]!.t)!.find((p) => nameOf(p) === n)!), depth + 1)) : null;
                return t && !sameType(withNil(t, 0), withNil(shared, 0)) ? [[n, t]] : [];
            });
            return { ...m, ...(own.length > 0 ? { types: Object.fromEntries(own) } : {}), ...(Object.keys(slots[i]!).length > 0 ? { slots: slots[i]! } : {}) };
        });
        structs.set(name, { ...structs.get(name)!, family });
        return { k: 'obj', name };
    };
    /** A shape of the module's own making, under a name after `base`. */
    const shape = (base: string, def: Omit<StructDef, 'name'>): string => {
        let name = base;
        for (let n = 2; structs.has(name); n++) name = `${base}_${n}`;
        structs.set(name, { name, ...def });
        return name;
    };
    const own = new Map<string, string>();
    const fnType = (params: readonly EirType[], ret: EirType): EirType & { k: 'obj' } => {
        const key = `fn (${params.map(typeName).join(', ')}) => ${typeName(ret)}`;
        let name = own.get(key);
        if (!name) own.set(key, name = shape('Fn', { fields: [['id', F64]], boxed: true, fn: { params, ret, envs: [] } }));
        return { k: 'obj', name };
    };
    /** The fields the module's own errors have beside those every one has. */
    const errorFields = (): readonly ts.Symbol[] => {
        const tree = names?.errorTree;
        const [first] = tree && !tree.why ? tree.classes : [];
        return first ? treeInstance(checker.getTypeAtLocation(first), first, tree!).fields.filter((p) => !['name', 'message', 'stack', 'cause'].includes(nameOf(p))) : [];
    };
    const errorType = (): EirType & { k: 'obj' } => {
        let name = own.get('error');
        if (!name) {
            const fields: [string, EirType][] = [[ERROR_CLASS, STRING], ['name', STRING], ['message', STRING]];
            const tree = names?.errorTree;
            const errors = tree && !tree.why ? tree.classes.map((c) => ((ts.getModifiers(c) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ? c.name!.text : null)) : null;
            own.set('error', name = shape('Error', { fields, boxed: true, error: true, ...(errors ? { errors, common: [ERROR_CLASS, 'name', 'message', KIND] } : {}) }));
            if (errors) {
                fields.push([KIND, F64]);
                // One that cannot be held is no field here: what reads it is refused.
                for (const [n, ft] of fieldTypes(errorFields(), 0)) if (ft) fields.push([n, ft]);
            }
        }
        return { k: 'obj', name };
    };
    const cellType = (t: EirType): EirType & { k: 'obj' } => {
        const key = `cell ${typeName(t)}`;
        let name = own.get(key);
        if (!name) own.set(key, name = shape('Cell', { fields: [['v', t]], boxed: true, own: true }));
        return { k: 'obj', name };
    };
    let ids = 0;
    let envs = 0;
    const env = (of: string, runs: string, direct: boolean): { readonly type: EirType & { k: 'obj' }; readonly id: number; readonly fields: [string, EirType][] } => {
        const fields: [string, EirType][] = [['id', F64]];
        const id = ids++;
        while (structs.has(`Env_${envs}`)) envs++;
        const name = shape(`Env_${envs}`, { fields, boxed: true, own: true });
        (structs.get(of)!.fn!.envs as FnEnv[]).push({ shape: name, id, runs, direct });
        return { type: { k: 'obj', name }, id, fields };
    };
    /** Whether `node` only names or calls a function, or is one declared by name: no value of its type is there. */
    const noValue = (node: ts.Node): boolean => {
        const p = node.parent;
        if (!p) return true;
        if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression === node) return true;
        if ((ts.isPropertyAccessExpression(p) || ts.isFunctionLike(p) || ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p)) && p.name === node) return true;
        return ts.isFunctionDeclaration(node) || (ts.isVariableDeclaration(p) && ts.isSourceFile(p.parent.parent.parent))
            || (ts.isVariableDeclaration(node) && ts.isSourceFile(node.parent.parent.parent));
    };
    /** Whether a new object at `node` is a const's, an answer, or a field of another: where one held by value has a place. */
    const placed = (node: ts.Expression): boolean => {
        const p = node.parent;
        if (ts.isParenthesizedExpression(p) || ts.isSatisfiesExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p)) return placed(p);
        return ts.isVariableDeclaration(p) || ts.isReturnStatement(p) || ts.isPropertyAssignment(p) || (ts.isArrowFunction(p) && p.body === node);
    };
    const callable = (node: ts.Node): boolean => checker.getSignaturesOfType(checker.getTypeAtLocation(node), ts.SignatureKind.Call).length > 0;
    const walk = (node: ts.Node): void => {
        if (names?.taken.has(node) && !callable(node)) hold(checker.getTypeAtLocation(node));
        // Given where a value of any type goes, or taken out of one, it is held by reference.
        if (names && ts.isExpression(node) && !callable(node)) {
            const asked = checker.getContextualType(node);
            if (asked && anything(split(asked).t)) hold(checker.getTypeAtLocation(node));
            if (ts.isAsExpression(node) && anything(split(checker.getTypeAtLocation(node.expression)).t)) hold(checker.getTypeFromTypeNode(node.type));
        }
        // One a `let` may be given another of, or made where an argument or an operand goes, is held by reference.
        if (names && ((ts.isVariableDeclaration(node) && ts.isVariableDeclarationList(node.parent) && !(node.parent.flags & ts.NodeFlags.Const) && !callable(node))
            || (ts.isObjectLiteralExpression(node) && !placed(node)))) hold(ts.isExpression(node) ? checker.getContextualType(node) ?? checker.getTypeAtLocation(node) : checker.getTypeAtLocation(node));
        // Its fields picked by a key, it is asked for them as one held by reference is.
        if (names && ts.isElementAccessExpression(node)) hold(checker.getTypeAtLocation(node.expression));
        const t = names && noValue(node) && callable(node) ? null : ts.isTypeNode(node) ? checker.getTypeFromTypeNode(node)
            : ts.isExpression(node) || ts.isParameter(node) || ts.isVariableDeclaration(node) ? checker.getTypeAtLocation(node) : null;
        // One type, said in many places, holds what it holds once.
        if (t && !scope(t).walked.has(t)) {
            scope(t).walked.add(t);
            note(t);
            const base = split(t).t;
            if (elemOf(base)) noteHeld(elemOf(base)!);
            // One left out is nothing until it is given its default.
            const default_ = names && ts.isParameter(node) && node.initializer ? keyOf(split(t).t) : null;
            if (default_?.startsWith('{')) inArrays.add(default_);
            // What a Set or a Map holds is held as an array's elements are.
            collOf(base)?.args.forEach(noteHeld);
            note(base);
        }
        ts.forEachChild(node, walk);
    };
    // Settled when a type is next asked for: once however much is noted before.
    let noted = false;
    const scan = (node: ts.Node): void => { walk(node); noted = true; };
    const hold = (t: ts.Type): void => {
        const key = note(split(t).t);
        if (key?.startsWith('{')) inArrays.add(key);
        noted = true;
    };
    /** The first part of `whole` nothing holds, `at` where it was found. */
    const blame = (whole: ts.Type, at = 'it', stack: Set<ts.Type> = new Set()): string => {
        const { t, nil } = split(whole);
        const F = ts.TypeFlags;
        if (t.flags & F.Any) return `${at} is any`;
        if (t.flags & F.Unknown) return `${at} is unknown`;
        if (t.flags & F.Never) return `${at} is only undefined or null`;
        if (t.flags & (F.BigIntLike | F.ESSymbolLike)) return `${at} is a bigint or a symbol`;
        if (t.flags & F.TypeParameter || t.flags & (F.Conditional | F.IndexedAccess | F.Index)) return `${at} is of a generic type`;
        if (t.isUnion()) {
            if (stack.has(t)) return `${at} holds its own type`;
            const inside = stack.add(t);
            for (const u of t.types) if (!of(u)) return blame(u, at, inside);
            return `${at} is a union of types this layer cannot tell apart (${checker.typeToString(t).slice(0, 60)})`;
        }
        // Each type is looked into once, by whichever way it is first reached: a graph of them has too many ways.
        if (stack.has(t)) return `${at} holds its own type`;
        const cls = instanceOf(t);
        if (cls?.why) return `${at} is an instance of ${cls.why.startsWith('class') ? cls.why : 'a class'}`;
        const sig = signatureOf(t);
        if (sig) {
            const inside = stack.add(t);
            for (const p of sig.params) if (!of(p.t)) return blame(p.t, `a parameter of ${at}`, inside);
            if (!(sig.ret.flags & ts.TypeFlags.Void) && !of(sig.ret)) return blame(sig.ret, `what ${at} answers`, inside);
            return `${at} is a function over an object held by value`;
        }
        if (checker.getSignaturesOfType(t, ts.SignatureKind.Call).length > 0) return `${at} is a function of several or generic signatures`;
        if (checker.isTupleType(t) && !fieldsOf(t)) return `${at} is a tuple with an optional or a rest element`;
        const inside = stack.add(t);
        const elem = elemOf(t);
        if (elem) {
            const e = of(elem);
            if (!e) return blame(elem, `an element of ${at}`, inside);
            return `${at} is an array of ${typeName(e)}`;
        }
        const coll = collOf(t);
        if (coll) {
            const parts = coll.args.map((a) => of(a));
            const bad = parts.findIndex((p) => !p);
            if (bad >= 0) return blame(coll.args[bad]!, `${bad === 0 ? 'a key' : 'a value'} of ${at}`, inside);
            return `${at} is a ${coll.kind === 'set' ? 'Set' : coll.kind === 'map' ? 'Map' : 'table'} of ${parts.map((p) => typeName(p!)).join(' to ')}`;
        }
        const name = t.getSymbol()?.name ?? '';
        const own = !cls && !collOf(t) && t.getSymbol()?.declarations?.some((d) => /[\\/]lib\.[^\\/]+\.d\.ts$/.test(d.getSourceFile().fileName));
        if (own && !name.startsWith('__')) return `${at} is a ${name}`;
        if (checker.getIndexInfosOfType(t).length > 0) return `${at} is an object used as a table`;
        if (t.isClass() && !cls) return `${at} is an instance of a class of another module`;
        const props = fieldsOf(t);
        if (!props) return `${at} is an object with no fields`;
        for (const p of props) {
            const ft = checker.getTypeOfSymbol(p);
            const said = `${name && !name.startsWith('__') ? name : 'its'}.${nameOf(p)}`;
            const e = of(ft);
            if (!e) {
                const why = blame(ft, said, inside);
                // Its own type is refused for another of its fields.
                if (why.endsWith('holds its own type') && names) continue;
                return why;
            }
            if (e.k === 'array') return `${said} is a typed array`;
        }
        // Held as one of several, it goes with whichever of them is refused.
        const key = names ? keyOf(t) : null;
        const clash = key && clashes.get(find(key));
        if (clash) return `${at} may be one of several, whose '${clash}' this layer cannot tell apart`;
        for (const m of key ? familyOf(key) : []) {
            if (m.t === t || stack.has(m.t)) continue;
            const bad = bound.within(m.in, () => {
                for (const p of fieldsOf(m.t)!) {
                    const ft = checker.getTypeOfSymbol(p);
                    if (!of(ft)) return blame(ft, `${(m.t.aliasSymbol ?? m.t.getSymbol())?.name ?? 'its'}.${nameOf(p)}`, new Set([...inside, m.t]));
                }
                return null;
            });
            if (bad && !bad.endsWith('holds its own type')) return `${at} may be one of several, and ${bad}`;
        }
        return nil ? `${at} may be undefined or null` : `${at} is an object this layer does not hold`;
    };
    return { checker, structs, nilOf: (t) => bound.nilOf(t), keyOf: (t) => keyOf(t), errorType, errorMade: () => (own.has('error') ? errorType() : null), thrown: () => thrownType(errorType().name), of: (t) => { const { t: some, nil } = split(t); return of(t) ?? (inHost(some) ? withNil(HOST, nil) : null); }, held: (t) => of(t), inHost: (t) => inHost(split(t).t), memberOf, mayRead, scan, hold, fnType, cellType, env, blame: (t) => blame(t) };
}

export interface LowerOptions {
    /**
     * What is compiled runs beside JS, as a wasm build does: it may ask it for what ECMAScript leaves of Math to each
     * (eir.ts JS_MATH), and every object is held by reference, as it is on the other side and as it is handed over.
     */
    readonly besideJs?: boolean;
}

/** LowerOptions.besideJs of the module being lowered. */
let besideJs = false;

/**
 * The language layer's front door: the functions a program declares at module
 * level, each with its whole body, as EIR. No engine is needed — nothing here
 * is a component, a query or a resource — and the exported ones are the entry
 * points a backend makes callable.
 */
export function lowerModule(files: readonly string[], options: LowerOptions = {}): ModuleLowering {
    const was = besideJs;
    besideJs = options.besideJs ?? false;
    try {
        return lowered(files);
    } finally {
        besideJs = was;
    }
}

function lowered(files: readonly string[]): ModuleLowering {
    return withAnyEngine(() => {
        const program = ts.createProgram([...files], {
            target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
            strict: true, noEmit: true, skipLibCheck: true, allowJs: false,
        });
        const bound = new BoundChecker(program.getTypeChecker());
        const { checker } = bound;
        const wanted = new Set(files.map(normalizePath));
        const sources = program.getSourceFiles()
            .filter((sf) => wanted.has(normalizePath(sf.fileName)) && !sf.isDeclarationFile);
        const consts = moduleConsts(sources);

        const names = new ModuleNames(checker, sources);
        const types = moduleTypes(bound, names);
        // A generic function is one for each set of types it is used with, and none of its own.
        const uses = new Uses(bound, names, types.keyOf);
        const generic = names.entries.filter((c) => uses.generic(c));
        const fixed = names.entries.filter((c) => !uses.generic(c));
        for (const c of fixed) uses.find(c.kind === 'new' ? c.cls! : c.decl, null);
        for (const v of names.vars) uses.find(v.decl, null);
        for (const l of names.loads) uses.find(l.stmt, null);
        const candidates: readonly Entry[] = [...fixed, ...uses.entries];
        for (const c of candidates) bound.within(c.binding ?? null, () => types.scan(c.kind === 'new' ? c.cls! : c.decl));
        for (const l of names.loads) types.scan(l.stmt);
        // What a variable holds outlives the call that gave it.
        for (const v of names.vars) {
            if (!consts.has(v.name)) { types.hold(checker.getTypeAtLocation(v.decl.name)); types.scan(v.decl); }
        }

        const fns = new Map<string, EirFn>();
        const failures = new Map<string, string>();
        const selfOf = (c: Entry): EirType | null => {
            if (!c.cls || c.kind === 'static') return null;
            const t = checker.getTypeAtLocation(c.cls);
            const self = types.inHost(t) ? null : types.of(t);
            if (!self) throw new NotInSubset(c.cls, `this: ${types.blame(t)}`);
            return self;
        };
        // The checker answers the return type, so a function need not annotate it.
        const returnOf = (c: Entry): EirType | null => {
            if (c.kind === 'new') return selfOf(c);
            if (c.kind === 'set' || c.kind === 'init') return VOID;
            const sig = checker.getSignatureFromDeclaration(c.decl as ts.SignatureDeclaration);
            if (!sig) return null;
            const rt = checker.getReturnTypeOfSignature(sig);
            // One that never comes back answers nothing.
            return rt.flags & (ts.TypeFlags.Void | ts.TypeFlags.Never) ? VOID : types.of(rt);
        };

        // Each variable a function reads or writes becomes a field of one object, the first time one does.
        const fields: [string, EirType][] = [];
        const holdState = (name: string, type: EirType): void => {
            fields.push([name, type]);
            if (!types.structs.has(STATE)) (types.structs as Map<string, StructDef>).set(STATE, { name: STATE, fields, boxed: true });
        };
        const held = new Map<ModuleVar, { readonly name: string; readonly type: EirType } | string>();
        const variable = (v: ModuleVar): { readonly name: string; readonly type: EirType } | string => {
            const known = held.get(v);
            if (known) return known;
            const said = checker.getTypeAtLocation(v.decl.name);
            const t = types.inHost(said) ? null : types.of(said);
            const at = !t || t.k === 'struct' || t.k === 'array' || t.k === 'void' ? `a module variable this layer does not hold: ${types.blame(checker.getTypeAtLocation(v.decl.name))}`
                : !v.decl.initializer && !((t.nil ?? 0) & 1) ? 'a module variable with no first value'
                    : names.changers(v).has(LOADING) && !names.unchanging(v) ? 'a module variable that code run as the module loads may change'
                        : { name: v.name, type: t };
            held.set(v, at);
            if (typeof at !== 'string') {
                holdState(at.name, at.type);
                // Another's first value that reaches this one runs too, whoever reads that other.
                for (const y of names.vars) if (names.changers(v).has(`var ${y.name}`)) variable(y);
            }
            return at;
        };

        // Every signature first, then every body against all of them: a function may call one declared after it,
        // itself, or one that calls it back. A call needs only its callee's signature.
        const signatures = new Map<string, EirFn>();
        // The functions held as values, each made while some function was lowered: with it they are refused, or lowered again.
        const values = new Map<string, EirFn>();
        const ownerOf = new Map<string, string>();
        const named = new Map<Entry, { readonly name: string; readonly type: EirType; readonly runs: string; readonly start: EirFn } | string>();
        const closures: Closures = {
            add: (f, owner) => { values.set(f.name, f); fns.set(f.name, f); ownerOf.set(f.name, ownerOf.get(owner) ?? owner); },
            has: (name) => values.has(name) && fns.has(name),
            of: (name) => values.get(name)!,
            name: (said) => names.own(said),
            lowerer: (precise, guarded) => lowering(precise, guarded),
            named: (entry) => {
                const known = named.get(entry);
                if (known) return known;
                const at = ((): { readonly name: string; readonly type: EirType; readonly runs: string; readonly start: EirFn } | string => {
                    if (uses.generic(entry)) return 'a generic function, which is no one value';
                    const f = signatures.get(entry.name);
                    if (!f) return `a function that cannot be lowered: ${failures.get(entry.name) ?? 'not lowered'}`;
                    const params = f.params.map((p): EirType => (p.type.k === 'array' ? { k: 'buf', elem: p.type.elem } : p.type));
                    if (params.some((t) => t.k === 'struct') || f.ret.k === 'struct') return 'a function over an object held by value';
                    const type = types.fnType(params, f.ret);
                    const runs = names.own(`${entry.name}.value`);
                    const made = types.env(type.name, runs, false);
                    const locals: Local[] = [{ id: 0, name: '%self', type }, ...params.map((t, i) => ({ id: i + 1, name: `p${i}`, type: t }))];
                    closures.add(lowering(false).passing(entry.decl, runs, locals, entry.name, [], f.params.map((p) => p.type), f.ret, f.ret), entry.name);
                    const name = names.own(`fn ${entry.name}`);
                    const value: Expr = { e: 'cast', type, v: { e: 'object', type: made.type, fields: [['id', { e: 'const', value: made.id, type: F64 }]] } };
                    holdState(name, type);
                    const body: Stmt[] = [{ s: 'do', value: { e: 'oop', op: 'set', args: [MODULE, value], field: name, type: VOID } }];
                    return { name, type, runs, start: { name: START + name, params: [], locals: [], body, ret: VOID } };
                })();
                named.set(entry, at);
                return at;
            },
        };
        const lowering = (precise: boolean, guarded = false): SystemLowerer => {
            const lowerer = new SystemLowerer(new Map(), new Map(), consts, signatures, failures);
            lowerer.types = types;
            lowerer.names = names;
            lowerer.uses = uses;
            lowerer.variables = variable;
            lowerer.closures = closures;
            lowerer.helper = true;
            lowerer.precise = precise;
            lowerer.guarded = guarded;
            return lowerer;
        };
        /** `run`'s answer, or null and why `name` is refused. */
        const attempt = <T>(name: string, run: () => T, binding: Binding | null = null): T | null => {
            try {
                return bound.within(binding, run);
            } catch (e) {
                if (!(e instanceof NotInSubset)) throw e;
                failures.set(name, e.message);
                return null;
            }
        };
        const depth = (c: Entry): number => { let n = 0; for (let at = c.cls && names.parentOf(c.cls); at; at = names.parentOf(at)) n++; return n; };
        // A class of a tree is made with what its constructor takes, or that of the one it extends: that one first.
        const inits = candidates.filter((c) => c.kind === 'init').sort((a, b) => depth(a) - depth(b));
        for (const c of [...inits, ...candidates.filter((x) => x.kind !== 'init')]) {
            const f = attempt(c.name, () => {
                const ret = returnOf(c);
                if (!ret) {
                    const sig = checker.getSignatureFromDeclaration(c.decl as ts.SignatureDeclaration);
                    throw new NotInSubset(c.decl, `returns a value this layer does not hold${sig ? `: ${types.blame(checker.getReturnTypeOfSignature(sig))}` : ''}`);
                }
                return { name: c.name, params: lowering(false).signature(c, selfOf(c)), locals: [], body: [], ret };
            }, c.binding ?? null);
            if (f) signatures.set(c.name, f);
        }
        const body = (c: Entry, ret: EirType, precise: boolean, guarded = false): EirFn | null =>
            attempt(c.name, () => lowering(precise, guarded).lowerEntry(c, ret, selfOf(c)), c.binding ?? null);
        for (const c of candidates) {
            const signature = signatures.get(c.name);
            if (!signature) continue;
            const f = body(c, signature.ret, false);
            if (f) fns.set(c.name, f);
        }
        // Each variable's first value, in the order JS gives them; lowering one may find another.
        const starts = new Map<ModuleVar, EirFn | null>();
        const loads = new Map<Load, EirFn | null>();
        for (let more = true; more;) {
            more = false;
            for (const [v, at] of [...held]) {
                if (typeof at === 'string' || starts.has(v)) continue;
                more = true;
                starts.set(v, attempt(START + v.name, () => lowering(false).lowerStart(START + v.name, at, v.decl.initializer)));
                // What a statement at the top of a file changed is changed here too, by running it.
                for (const l of names.loads) {
                    if (!loads.has(l) && names.changers(v).has(l.name)) loads.set(l, attempt(START + l.name, () => lowering(false).lowerLoad(START + l.name, l.stmt)));
                }
            }
        }
        // A function's value first: it is made of nothing, and a variable's first value may be made of it.
        const place = (): void => {
            for (const at of named.values()) if (typeof at !== 'string') fns.set(at.start.name, at.start);
            for (const [, f] of [...starts, ...loads].sort(([a], [b]) => a.order - b.order)) if (f) { fns.delete(f.name); fns.set(f.name, f); }
        };
        place();
        /** What a function needs besides those it calls: the first value of each variable it names, and of what reaches that. */
        const startsOf = new Map<string, readonly string[]>();
        for (const v of held.keys()) startsOf.set(v.name, [v.name, ...names.vars.filter((y) => names.changers(v).has(`var ${y.name}`)).map((y) => y.name), ...names.loads.filter((l) => names.changers(v).has(l.name)).map((l) => l.name)].map((n) => START + n));
        for (const [v, at] of held) if (typeof at === 'string') failures.set(START + v.name, `'${v.name}' is ${at}`);
        const runsOf = new Map<string, string>();
        const envsSeen = (): void => { for (const d of types.structs.values()) for (const e of d.fn?.envs ?? []) runsOf.set(e.shape, e.runs); };
        const makes = new WeakMap<EirFn, readonly string[]>();
        /** The environments `f` makes. */
        const made = (f: EirFn): readonly string[] => {
            let out = makes.get(f);
            if (!out) makes.set(f, out = [...JSON.stringify(f.body).matchAll(/"e":"object","type":\{"k":"obj","name":"(Env_\w+)"/g)].map((m) => m[1]!));
            return out;
        };
        for (const at of named.values()) if (typeof at !== 'string') startsOf.set(at.name, [START + at.name]);
        const needs = (f: EirFn): string[] => {
            for (const at of named.values()) if (typeof at !== 'string') startsOf.set(at.name, [START + at.name]);
            return [...(usesState(f.body) ? stateFields(f).flatMap((n) => startsOf.get(n) ?? []) : []), ...made(f).map((shape) => runsOf.get(shape)!)];
        };
        // A call of a function value runs whichever of its type some function still here makes.
        const calls = (): void => {
            envsSeen();
            for (const at of named.values()) if (typeof at !== 'string' && fns.has(at.runs) && !fns.has(at.start.name)) fns.set(at.start.name, at.start);
            const live = new Set([...fns.values()].flatMap(made));
            for (const d of types.structs.values()) if (d.fn) fns.set(CALL + d.name, callOf(d, live, fns));
        };
        // A body that did not lower leaves its callers calling nothing.
        refuseCallersOfMissing(fns, failures, needs, calls);
        const guarded = new Set<string>();
        refuseUndefinedComparisons(fns, failures, (name, guard) => {
            if (guard) guarded.add(name); else guarded.delete(name);
            const c = candidates.find((x) => x.name === name);
            return c ? body(c, signatures.get(name)!.ret, true, guard) : null;
        }, needs, calls, (name) => ownerOf.get(name) ?? name);
        refuseUnsureCasts(fns, failures, types, (name) => ownerOf.get(name) ?? name);
        refuseCallersOfMissing(fns, failures, needs, calls);
        // What a module does as it loads JS has done already: asked again of what JS holds, it would be done twice.
        const hosted = hostedIn(fns);
        for (const n of hosted) if (n.startsWith(START)) { failures.set(n, `'${n.slice(START.length)}' asks something of JS as the module loads`); fns.delete(n); }
        refuseCallersOfMissing(fns, failures, needs, calls);
        const open = new Map(candidates.map((c) => [c.name, c.open]));
        for (const c of generic) failures.set(c.name, 'a generic function has no one type to be called with from outside');
        const refused = [...candidates, ...generic].filter((c) => c.exported && !fns.has(c.name));
        const diagnostics: Diagnostic[] = refused.map((c) => ({
            file: c.sf.fileName, line: lineOf(c.sf, c.decl), kind: 'pending' as const, severity: 'note' as const,
            message: `${c.name}: ${failures.get(c.name) ?? 'not lowered'}`,
        }));
        // A type of function nothing calls through needs no call of its own.
        const called = new Set([...fns.values()].flatMap((f) => [...calleesOf(f)]));
        for (const name of [...fns.keys()]) if (name.startsWith(CALL) && !called.has(name)) fns.delete(name);
        const asks = hostedIn(fns);
        if (asks.size > 0) keepThrown(fns, types.structs as Map<string, StructDef>, types.errorType().name);
        const lowered = hoistViews(fns);
        return {
            hosted: new Set([...asks].filter((n) => !n.startsWith('%'))),
            fns: lowered, structs: usedShapes(lowered, types.structs), diagnostics,
            exports: candidates.filter((c) => c.exported && fns.has(c.name)).map((c) => c.name),
            guarded: new Set([...guarded].filter((n) => fns.has(n))),
            refused: refused.map((c) => ({ name: c.name, why: failures.get(c.name) ?? 'not lowered' })),
            variables: [...held].flatMap(([v, at]) => (typeof at === 'string' || !fns.has(START + v.name) ? [] : [{
                name: v.name, exported: v.exported, changes: !names.unchanging(v) && changes(v, at.type),
                reach: new Map([...names.reach(v)].filter((n) => open.has(n)).map((n) => [n, open.get(n)!])),
            }])),
        };
    });

    /** Whether a variable of type `t` may come to hold, or be, something else. */
    function changes(v: ModuleVar, t: EirType): boolean {
        if (!(v.decl.parent.flags & ts.NodeFlags.Const)) return true;
        return isRef(t) && t.k !== 'string';
    }
}

/** `structs` without the shapes made for function values that no function here has: a type looked at makes one too. */
function usedShapes(fns: ReadonlyMap<string, EirFn>, structs: ReadonlyMap<string, StructDef>): Map<string, StructDef> {
    const used = new Set([...JSON.stringify([...fns.values()]).matchAll(/"k":"obj","name":"(\w+)"/g)].map((m) => m[1]!));
    const work = [...used];
    for (const d of structs.values()) if (!d.fn && !d.own) work.push(d.name);
    const keep = new Set<string>();
    while (work.length > 0) {
        const name = work.pop()!;
        if (keep.has(name)) continue;
        keep.add(name);
        const look = (t: EirType): void => { if (t.k === 'obj') work.push(t.name); else for (const h of heldBy(t, structs)) look(h); };
        const def = structs.get(name);
        def?.fields.forEach(([, t]) => look(t));
        if (def?.fn) { def.fn.params.forEach(look); look(def.fn.ret); }
    }
    return new Map([...structs].flatMap(([name, d]) => (!keep.has(name) ? [] : [[name, d.fn ? { ...d, fn: { ...d.fn, envs: d.fn.envs.filter((e) => used.has(e.shape)) } } : d] as const])));
}

/** What a call of a function value of `def`'s type is: the one its id says, of those in `live`, found by halves. */
function callOf(def: StructDef, live: ReadonlySet<string>, fns: ReadonlyMap<string, EirFn>): EirFn {
    const type: EirType = { k: 'obj', name: def.name };
    const { params, ret, envs } = def.fn!;
    const locals: Local[] = [{ id: 0, name: 'f', type }, ...params.map((t, i) => ({ id: i + 1, name: `p${i}`, type: t }))];
    const read = (l: Local): Expr => ({ e: 'read', place: { p: 'local', id: l.id }, type: l.type });
    const id: Local = { id: locals.length, name: 'id', type: F64 };
    const run = (name: string): Stmt[] => {
        const call: Expr = { e: 'call', target: { k: 'fn', name }, args: locals.map(read), type: ret };
        return ret.k === 'void' ? [{ s: 'do', value: call }, { s: 'return', value: null }] : [{ s: 'return', value: call }];
    };
    const from = envs.filter((e) => !e.direct && live.has(e.shape) && fns.has(e.runs));
    const pick = (list: typeof from): Stmt[] => {
        if (list.length === 1) return run(list[0]!.runs);
        const half = list.length >> 1;
        return [{ s: 'if', cond: { e: 'bin', op: '<', l: read(id), r: { e: 'const', value: list[half]!.id, type: F64 }, type: BOOL }, then: pick(list.slice(0, half)), otherwise: pick(list.slice(half)) }];
    };
    // Read first, it throws where there is no function to call, its arguments already taken as JS takes them.
    const body: Stmt[] = [{ s: 'let', id: id.id, value: { e: 'oop', op: 'get', args: [read(locals[0]!)], field: 'id', type: F64 } }];
    if (from.length > 0) body.push(...pick(from));
    else if (ret.k === 'void') body.push({ s: 'return', value: null });
    else {
        // None is made anywhere, so none is ever called.
        const none: Expr = { e: 'nil', which: 1, type: withNil(ret, (ret.nil ?? 0) | 1) };
        body.push({ s: 'return', value: ret.nil && ret.nil & 1 ? none : isRef(ret) ? { e: 'needs', v: none, name: 'call', type: ret } : { e: 'as', v: none, type: ret } });
    }
    return { name: CALL + def.name, params: locals, locals: [id], body, ret };
}

/** The module's variables `f` names. */
function stateFields(f: EirFn): string[] {
    const out = new Set<string>();
    JSON.stringify(f.body, (_k, v: unknown) => {
        const x = v as { e?: string; field?: string; args?: readonly { e?: string }[] } | null;
        if (x && x.e === 'oop' && x.args?.[0]?.e === 'state') out.add(x.field!);
        return v;
    });
    return [...out];
}

/** Module-level `const`s whose value is a literal, by name. A name two files
 *  declare folds only when both give the same value. */
function moduleConsts(sources: readonly ts.SourceFile[], touched: ReadonlySet<string> = touchedObjects(sources)): Map<string, ConstValue> {
    const out = new Map<string, ConstValue>();
    const initializers = new Map<string, ts.Expression[]>();
    for (const sf of sources) {
        for (const st of sf.statements) {
            if (!ts.isVariableStatement(st) || !(st.declarationList.flags & ts.NodeFlags.Const)) continue;
            for (const d of st.declarationList.declarations) {
                if (!ts.isIdentifier(d.name) || !d.initializer) continue;
                const list = initializers.get(d.name.text);
                if (list) list.push(d.initializer); else initializers.set(d.name.text, [d.initializer]);
            }
        }
    }
    const resolving = new Set<string>();
    const resolved = new Map<string, ConstValue | null>();
    const named = (name: string): ConstValue | null => {
        if (resolved.has(name)) return resolved.get(name)!;
        const inits = initializers.get(name);
        if (!inits || resolving.has(name)) return null;
        resolving.add(name);
        const values = inits.map((init) => constValue(init, named));
        resolving.delete(name);
        const first = values[0] ?? null;
        const agreed = first !== null && values.every((v) => JSON.stringify(v) === JSON.stringify(first)) ? first : null;
        resolved.set(name, agreed);
        return agreed;
    };
    for (const name of initializers.keys()) {
        const v = named(name);
        // An object is one place the host can change: its members fold only where nothing could.
        if (v !== null && !(typeof v === 'object' && (touched.has(name) || touched.has(EVERY_OBJECT)))) out.set(name, v);
    }
    return out;
}

/**
 * The names some file writes a member of, or hands on whole — `cfg.speed = 2`,
 * `tweak(cfg)`, `const c = cfg` — so that what it holds is not its initializer.
 * By name, as constants fold, so a name some file touches folds in none: a
 * miss here folds a value the host changed, which is a wrong answer.
 */
/** In touchedObjects' answer: some file may have written any of them. */
const EVERY_OBJECT = '*';

function touchedObjects(sources: readonly ts.SourceFile[]): Set<string> {
    const out = new Set<string>();
    // `import { toast as shown }` writes `toast` as `shown`; `import * as st` writes it as `st.toast`.
    const aliases = new Map<string, string[]>();
    const namespaces = new Set<string>();
    const handed = new Set<string>();
    const through: [string, string][] = [];
    const rootOf = (node: ts.Expression): string | null => {
        let member: string | null = null;
        while (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)
            || ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) {
            if (ts.isPropertyAccessExpression(node)) member = node.name.text;
            node = node.expression;
        }
        if (!ts.isIdentifier(node)) return null;
        if (member) through.push([node.text, member]);
        return node.text;
    };
    const isWrite = (op: ts.SyntaxKind): boolean =>
        op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment;
    const visit = (node: ts.Node, parent: ts.Node | null): void => {
        if (ts.isBinaryExpression(node) && isWrite(node.operatorToken.kind) && !ts.isIdentifier(node.left)) {
            const root = rootOf(node.left);
            if (root) out.add(root);
        } else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
            && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
            && !ts.isIdentifier(node.operand)) {
            const root = rootOf(node.operand);
            if (root) out.add(root);
        } else if (ts.isDeleteExpression(node)) {
            const root = rootOf(node.expression);
            if (root) out.add(root);
        } else if (ts.isIdentifier(node) && parent && handsOn(node, parent)) {
            out.add(node.text);
            handed.add(node.text);
        } else if (ts.isShorthandPropertyAssignment(node)) {
            out.add(node.name.text);
        } else if ((ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) && node.propertyName) {
            const list = aliases.get(node.name.text);
            if (list) list.push(node.propertyName.text); else aliases.set(node.name.text, [node.propertyName.text]);
        } else if (ts.isNamespaceImport(node)) {
            namespaces.add(node.name.text);
        }
        // `tweak(st.cfg)`: a namespace's member handed on whole.
        if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && parent && handsOn(node, parent)) {
            through.push([node.expression.text, node.name.text]);
        }
        ts.forEachChild(node, (c) => visit(c, node));
    };
    for (const sf of sources) visit(sf, null);
    for (const [root, member] of through) if (namespaces.has(root)) out.add(member);
    // A namespace handed on whole hands on every member of its module, which is any of them.
    if ([...namespaces].some((n) => handed.has(n))) out.add(EVERY_OBJECT);
    for (let grew = true; grew;) {
        grew = false;
        for (const [local, names] of aliases) {
            if (!out.has(local)) continue;
            for (const n of names) if (!out.has(n)) { out.add(n); grew = true; }
        }
    }
    return out;
}

/** Whether `id` stands for its value whole, where it is: not `id.member`, a name being declared, or a type. */
function handsOn(id: ts.Expression, parent: ts.Node): boolean {
    // `id.member` and `id[k]` read through it (a write through one is caught as a write); `x.id` is a member's name.
    if (ts.isPropertyAccessExpression(parent)) return false;
    if (ts.isElementAccessExpression(parent) && parent.expression === id) return false;
    // A declaration's NAME is no use of the value; its initializer is.
    const init = (parent as { readonly initializer?: ts.Node }).initializer;
    if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isBindingElement(parent)
        || ts.isParameter(parent) || ts.isPropertyDeclaration(parent) || ts.isEnumMember(parent)) return init === id;
    return !(ts.isFunctionDeclaration(parent) || ts.isClassDeclaration(parent) || ts.isInterfaceDeclaration(parent)
        || ts.isTypeAliasDeclaration(parent) || ts.isEnumDeclaration(parent) || ts.isPropertySignature(parent)
        || ts.isMethodSignature(parent) || ts.isMethodDeclaration(parent) || ts.isGetAccessor(parent)
        || ts.isSetAccessor(parent) || ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)
        || ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isImportClause(parent)
        || ts.isNamespaceImport(parent) || ts.isQualifiedName(parent) || ts.isTypeReferenceNode(parent)
        || ts.isTypeQueryNode(parent) || ts.isExpressionWithTypeArguments(parent));
}

function commonDirectory(files: readonly string[]): string {
    const split = files.map((f) => dirname(normalizePath(f)).split('/'));
    const first = split[0] ?? [];
    let n = first.length;
    for (const parts of split) {
        let i = 0;
        while (i < n && parts[i] === first[i]) i++;
        n = i;
    }
    return first.slice(0, n).join('/') || '/';
}

/** `{ name: 'MoveSystem' }` if given, else the const it is assigned to. */
function systemName(call: ts.CallExpression, binding: string | null): string {
    const opts = call.arguments[2];
    if (opts && ts.isObjectLiteralExpression(opts)) {
        for (const p of opts.properties) {
            if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === 'name'
                && ts.isStringLiteral(p.initializer)) {
                return p.initializer.text;
            }
        }
    }
    return binding ?? '<anonymous>';
}
