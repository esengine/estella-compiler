// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    moduleNames.ts
 * @brief   What a module's names stand for: its functions, its classes' members and its variables, each found by
 *          the checker's symbol, and who may reach a variable.
 *
 * @details A name alone says too little: two files may each have a `clamp`, and a method is found by the type of
 *          what it is called on. Every function, method, accessor and constructor is one entry with a name of its
 *          own (`Counter.add`, a second `clamp` `clamp__2`).
 *
 *          A variable the compiled code holds is a variable of its own, apart from the JS module's. So it is
 *          known who reaches each: code run as the module loads may not (the compiled module does not run it),
 *          and what a wrapper leaves to JS decides which may be compiled at all (build.ts).
 */
import ts from 'typescript';
import type { Binding } from './bound';
import { ARRAY_CTORS, START } from './eir';

/** One function the language layer compiles: a function, or a class's method, accessor or constructor. */
export interface Entry {
    /** Its own among the module's, and a C name but for characters `cFn` replaces. */
    readonly name: string;
    /** `init`, of a class of a tree, is what its constructor does to an object `new` has made. */
    readonly kind: 'fn' | 'method' | 'static' | 'get' | 'set' | 'new' | 'init';
    readonly decl: ts.SignatureDeclaration | ts.ClassDeclaration;
    readonly params: readonly ts.ParameterDeclaration[];
    readonly body: ts.ConciseBody | null;
    /** The class it is a member of. */
    readonly cls: ts.ClassDeclaration | null;
    /** An entry point of the module. */
    readonly exported: boolean;
    /** Callable by code outside the module: exported, or a member of an exported class. */
    readonly open: boolean;
    readonly sf: ts.SourceFile;
    /** What its type parameters are here, of a generic function or class used so (uses.ts). */
    readonly binding?: Binding;
}

/** A variable declared at the top of a file. */
export interface ModuleVar {
    readonly name: string;
    readonly decl: ts.VariableDeclaration;
    readonly exported: boolean;
    /** Its place in the order the variables are given their first values. */
    readonly order: number;
}

/** A statement at the top of a file that declares nothing: run once, as the module loads. */
export interface Load {
    readonly name: string;
    readonly stmt: ts.Statement;
    /** Its place among the variables' first values. */
    readonly order: number;
}

const modified = (n: ts.Node, k: ts.SyntaxKind): boolean =>
    (ts.canHaveModifiers(n) ? ts.getModifiers(n) : undefined)?.some((m) => m.kind === k) ?? false;
const exportedOf = (n: ts.Node): boolean => modified(n, ts.SyntaxKind.ExportKeyword);

/** Classes that extend one another, from the one that extends none: a class of the module, or the library's Error. */
export interface Tree {
    readonly root: ts.ClassDeclaration | 'Error';
    /** Each class before those that extend it, so a class and all under it are a run of numbers (`first` to `last`). */
    readonly classes: readonly ts.ClassDeclaration[];
    /** Why none of them is compiled, or null. */
    readonly why: string | null;
}

/** A member a class has under one name, by what it is. */
type MemberKind = 'method' | 'get' | 'set';

/** Why the class is not compiled, its tree aside, or null. */
export function classRefusal(decl: ts.ClassDeclaration): string | null {
    const name = decl.name?.text ?? 'a class';
    if (ts.canHaveDecorators(decl) && ts.getDecorators(decl)) return `class ${name} is decorated`;
    for (const m of decl.members) {
        if (ts.isIndexSignatureDeclaration(m)) return `class ${name} has an index signature`;
        // A method named by a value (`[Symbol.iterator]`) is only not compiled; a field is part of what an instance is.
        if (m.name && ts.isComputedPropertyName(m.name) && ts.isPropertyDeclaration(m)) return `class ${name} has a computed field name`;
        if (modified(m, ts.SyntaxKind.AccessorKeyword)) return `class ${name} has an accessor field`;
    }
    return null;
}

export class ModuleNames {
    readonly entries: Entry[] = [];
    readonly vars: ModuleVar[] = [];
    readonly loads: Load[] = [];
    // By declaration: a member read through an instance whose type mentions `this` has a symbol of its own.
    private readonly byDecl = new Map<ts.Node, Entry>();
    private readonly ctors = new Map<ts.Node, Entry>();
    private readonly varOf = new Map<ts.Node, ModuleVar>();
    private readonly inits = new Map<ts.Node, Entry>();
    /** What each class extends: a class of the module, the name of the library's error, or null for anything else. */
    private readonly parents = new Map<ts.ClassDeclaration, ts.ClassDeclaration | string | null>();
    private readonly trees = new Map<ts.ClassDeclaration, Tree>();
    private readonly used = new Set<string>();

    constructor(private readonly checker: ts.TypeChecker, private readonly sources: readonly ts.SourceFile[]) {
        for (const sf of sources) this.grow(sf);
        this.plant();
        // Exported names first: each is its C name.
        for (const only of [true, false]) for (const sf of sources) this.collect(sf, only);
        const at = new Map(sources.map((sf, i) => [sf, i]));
        this.entries.sort((a, b) => at.get(a.sf)! - at.get(b.sf)! || a.decl.pos - b.decl.pos);
        let order = 0;
        for (const sf of sources) {
            for (const st of sf.statements) {
                if (!ts.isVariableStatement(st)) {
                    if (runs(st)) this.loads.push({ name: this.own('load'), stmt: st, order: order++ });
                    continue;
                }
                for (const d of st.declarationList.declarations) {
                    if (!ts.isIdentifier(d.name) || (d.initializer && isFunction(d.initializer))) continue;
                    const v: ModuleVar = { name: this.own(d.name.text), decl: d, exported: exportedOf(st), order: order++ };
                    this.vars.push(v);
                    this.varOf.set(d, v);
                }
            }
        }
    }

    /** What each class in `n` extends. */
    private grow(n: ts.Node): void {
        if (ts.isClassLike(n)) {
            const clause = extendsOf(n);
            if (clause) {
                const s = this.symbolOf(clause.expression);
                const at = s?.declarations?.find(ts.isClassDeclaration);
                const lib = s?.declarations?.some((d) => /[\\/]lib\.[^\\/]+\.d\.ts$/.test(d.getSourceFile().fileName)) ?? false;
                const parent = at && this.sources.includes(at.getSourceFile()) ? at : lib && ERROR_CLASSES.has(s!.name) ? s!.name : null;
                if (ts.isClassDeclaration(n) && ts.isSourceFile(n.parent)) this.parents.set(n, parent);
                // Made where no one can say how many times over, or by an expression.
                else if (typeof parent === 'object' && parent) this.hidden.add(parent);
            }
        }
        ts.forEachChild(n, (c) => { this.grow(c); });
    }

    private readonly hidden = new Set<ts.ClassDeclaration>();

    /** The trees `parents` say there are. */
    private plant(): void {
        const under = new Map<ts.ClassDeclaration | string, ts.ClassDeclaration[]>();
        for (const [c, p] of this.parents) if (p) { const at = typeof p === 'string' ? 'Error' : p; const l = under.get(at); if (l) l.push(c); else under.set(at, [c]); }
        const walk = (c: ts.ClassDeclaration, out: ts.ClassDeclaration[]): ts.ClassDeclaration[] => { out.push(c); for (const k of under.get(c) ?? []) walk(k, out); return out; };
        const refusal = (classes: readonly ts.ClassDeclaration[]): string | null => {
            for (const c of classes) {
                const said = c.name?.text ?? 'a class';
                if (this.parents.get(c) === null) return `class ${said} extends something that is no class of the module`;
                if (this.hidden.has(c)) return `class ${said} is extended by one that is not at the top of a file`;
                if (this.parents.has(c) && c.typeParameters) return `class ${said} is generic and extends another`;
                const why = classRefusal(c);
                if (why) return why;
                for (const m of c.members) {
                    if (!m.name || ts.isComputedPropertyName(m.name) || modified(m, ts.SyntaxKind.StaticKeyword)) continue;
                    const name = memberText(m.name);
                    for (let up = this.parentOf(c); up; up = this.parentOf(up)) {
                        const over = up.members.find((x) => x.name && !ts.isComputedPropertyName(x.name) && !modified(x, ts.SyntaxKind.StaticKeyword) && memberText(x.name) === name);
                        if (over && (ts.isPrivateIdentifier(m.name) || groupOf(over) !== groupOf(m))) return `class ${said} has a '${name}' that is another thing in ${up.name?.text ?? 'the one it extends'}`;
                    }
                }
            }
            return null;
        };
        const add = (root: Tree['root'], classes: readonly ts.ClassDeclaration[]): void => {
            const tree: Tree = { root, classes, why: refusal(classes) };
            for (const c of classes) this.trees.set(c, tree);
        };
        const errors = (under.get('Error') ?? []).flatMap((c) => walk(c, []));
        if (errors.length > 0) add('Error', errors);
        for (const at of new Set([...under.keys(), ...[...this.parents].filter(([, p]) => p === null).map(([c]) => c)])) {
            if (typeof at === 'string' || this.trees.has(at) || this.parentOf(at) || typeof this.parents.get(at) === 'string') continue;
            add(at, walk(at, []));
        }
    }

    /** The class of the module `c` extends, or null. */
    parentOf(c: ts.ClassDeclaration): ts.ClassDeclaration | null {
        const p = this.parents.get(c);
        return p && typeof p !== 'string' ? p : null;
    }

    /** The library's error a class of a tree of them is one of. */
    errorOf(c: ts.ClassDeclaration): string | null {
        for (let at: ts.ClassDeclaration | null = c; at; at = this.parentOf(at)) { const p = this.parents.get(at); if (typeof p === 'string') return p; }
        return null;
    }

    /** The tree `c` is of, or null where it extends nothing and nothing extends it. */
    treeOf(c: ts.ClassDeclaration): Tree | null { return this.trees.get(c) ?? null; }

    /** The classes of the module that extend the library's Error. */
    get errorTree(): Tree | null { for (const t of this.trees.values()) if (t.root === 'Error') return t; return null; }

    /** The numbers of `c` and those under it in its tree: from 1, 0 being an Error of the library's own. */
    numbered(c: ts.ClassDeclaration): { readonly first: number; readonly last: number } {
        const { classes } = this.trees.get(c)!;
        const first = classes.indexOf(c);
        let last = first;
        while (last + 1 < classes.length && this.isUnder(classes[last + 1]!, c)) last++;
        return { first: first + 1, last: last + 1 };
    }

    private isUnder(c: ts.ClassDeclaration, of: ts.ClassDeclaration): boolean {
        for (let at: ts.ClassDeclaration | null = c; at; at = this.parentOf(at)) if (at === of) return true;
        return false;
    }

    /** The class member a name reads or calls, a body or none, and the class that declares it. */
    memberNamed(node: ts.Node, kind: MemberKind): ts.ClassDeclaration | null {
        for (const d of this.symbolOf(node)?.declarations ?? []) {
            if (groupKind(d) === kind && ts.isClassDeclaration(d.parent) && !modified(d, ts.SyntaxKind.StaticKeyword)) return d.parent;
        }
        return null;
    }

    /** What `name` of an instance of `c`, or of a class under it, may be: each member, and the numbers of the classes it is that for. */
    kindsOf(c: ts.ClassDeclaration, name: string, kind: MemberKind): Map<Entry, number[]> {
        const out = new Map<Entry, number[]>();
        const { first, last } = this.numbered(c);
        const { classes } = this.trees.get(c)!;
        for (let k = first; k <= last; k++) {
            const at = classes[k - 1]!;
            if (modified(at, ts.SyntaxKind.AbstractKeyword)) continue;
            const e = this.memberOf(at, name, kind);
            if (e) out.set(e, [...(out.get(e) ?? []), k]);
        }
        return out;
    }

    /** Member `name` of `c`, its own or the nearest it inherits. */
    private memberOf(c: ts.ClassDeclaration, name: string, kind: MemberKind): Entry | null {
        for (let at: ts.ClassDeclaration | null = c; at; at = this.parentOf(at)) {
            for (const m of at.members) if (m.name && groupKind(m) === kind && !modified(m, ts.SyntaxKind.StaticKeyword) && memberText(m.name) === name) { const e = this.byDecl.get(m); if (e) return e; }
        }
        return null;
    }

    /** What the constructor of `c`, a class of a tree, does to an object made. */
    initOf(c: ts.ClassDeclaration): Entry | null { return this.inits.get(c) ?? null; }

    /** `name`, or it with a number after it: the module's own from here. */
    own(name: string): string {
        let out = name;
        const c = (s: string): string => s.replace(/[^A-Za-z0-9_]/g, '_');
        for (let n = 2; this.used.has(c(out)); n++) out = `${name}__${n}`;
        // Its C name, and that of the function giving a variable of the name its first value.
        this.used.add(c(out)).add(c(START + out));
        return out;
    }

    private collect(sf: ts.SourceFile, exported: boolean): void {
        const add = (e: Omit<Entry, 'sf' | 'name'>, said: string, on: ts.Node, to = this.byDecl): void => {
            const entry: Entry = { ...e, name: this.own(said), sf };
            this.entries.push(entry);
            to.set(on, entry);
        };
        for (const st of sf.statements) {
            if (exportedOf(st) !== exported) continue;
            if (ts.isFunctionDeclaration(st) && st.name && st.body) {
                add({ kind: 'fn', decl: st, params: st.parameters, body: st.body, cls: null, exported, open: exported }, st.name.text, st);
            } else if (ts.isVariableStatement(st) && (st.declarationList.flags & ts.NodeFlags.Const)) {
                for (const d of st.declarationList.declarations) {
                    const init = d.initializer;
                    if (!ts.isIdentifier(d.name) || !init || !isFunction(init)) continue;
                    add({ kind: 'fn', decl: init, params: init.parameters, body: init.body, cls: null, exported, open: exported }, d.name.text, d);
                }
            } else if (ts.isClassDeclaration(st) && st.name) this.members(st, exported, add);
        }
    }

    private members(cls: ts.ClassDeclaration, exported: boolean,
        add: (e: Omit<Entry, 'sf' | 'name'>, said: string, on: ts.Node, to?: Map<ts.Node, Entry>) => void): void {
        const own = { cls, exported: false, open: exported };
        const name = cls.name!.text;
        let ctor: ts.ConstructorDeclaration | null = null;
        for (const m of cls.members) {
            if (ts.isConstructorDeclaration(m)) { if (m.body) ctor = m; continue; }
            if (m.name && ts.isComputedPropertyName(m.name)) continue;
            const fixed = modified(m, ts.SyntaxKind.StaticKeyword);
            if (ts.isMethodDeclaration(m) && m.body) {
                add({ ...own, kind: fixed ? 'static' : 'method', decl: m, params: m.parameters, body: m.body }, `${name}.${memberText(m.name)}`, m);
            } else if (ts.isGetAccessor(m) && m.body && !fixed) {
                add({ ...own, kind: 'get', decl: m, params: [], body: m.body }, `${name}.get ${memberText(m.name)}`, m);
            } else if (ts.isSetAccessor(m) && m.body && !fixed) {
                add({ ...own, kind: 'set', decl: m, params: m.parameters, body: m.body }, `${name}.set ${memberText(m.name)}`, m);
            }
        }
        add({ ...own, kind: 'new', decl: ctor ?? cls, params: ctor?.parameters ?? [], body: ctor?.body ?? null }, `new ${name}`, cls, this.ctors);
        if (this.trees.has(cls)) add({ ...own, open: false, kind: 'init', decl: ctor ?? cls, params: ctor?.parameters ?? [], body: ctor?.body ?? null }, `init ${name}`, cls, this.inits);
    }

    /** What `node` names, an import followed to what it imports. */
    symbolOf(node: ts.Node): ts.Symbol | null {
        // `{ x }` names both a property and the value it is given.
        const s = node.parent && ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
            ? this.checker.getShorthandAssignmentValueSymbol(node.parent) : this.checker.getSymbolAtLocation(node);
        if (!s) return null;
        return s.flags & ts.SymbolFlags.Alias ? this.checker.getAliasedSymbol(s) : s;
    }

    /** The function a name calls, or a class's member a member name reads or calls. */
    entry(node: ts.Node): Entry | null {
        return this.declared(node, this.byDecl, (e) => e.kind !== 'set');
    }

    /** The accessor a member name writes through. */
    setter(node: ts.Node): Entry | null {
        return this.declared(node, this.byDecl, (e) => e.kind === 'set');
    }

    /** What `new C(...)` runs. */
    maker(node: ts.Expression): Entry | null {
        return this.declared(node, this.ctors);
    }

    variable(node: ts.Node): ModuleVar | null {
        return this.declared(node, this.varOf);
    }

    /** What `of` has for a declaration of what `node` names. */
    private declared<T>(node: ts.Node, of: ReadonlyMap<ts.Node, T>, is: (t: T) => boolean = () => true): T | null {
        for (const d of this.symbolOf(node)?.declarations ?? []) {
            const t = of.get(d);
            if (t !== undefined && is(t)) return t;
        }
        return null;
    }

    /** The class a type's values are instances of, when it is one of the module's. */
    classOf(t: ts.Type): { decl: ts.ClassDeclaration; symbol: ts.Symbol; why: string | null } | null {
        if (!t.isClass() && !((t as ts.TypeReference).target?.isClass?.())) return null;
        const symbol = t.getSymbol();
        const decl = symbol?.declarations?.find(ts.isClassDeclaration);
        if (!symbol || !decl || !this.sources.includes(decl.getSourceFile())) return null;
        const why = this.trees.get(decl)?.why ?? (this.hidden.has(decl) ? `class ${symbol.name} is extended by one that is not at the top of a file` : null) ?? classRefusal(decl) ?? (this.ctors.has(decl) ? null : `class ${symbol.name} is not at the top of a file`);
        return { decl, symbol, why };
    }

    private named: Map<ts.Node, ts.Identifier[]> | null = null;
    /** What an `export { x }` names. */
    private readonly handedOut = new Set<ts.Node>();

    /** Every use of the local, parameter or variable `d` declares. */
    private uses(d: ts.Node): readonly ts.Identifier[] {
        if (!this.named) {
            const out = this.named = new Map<ts.Node, ts.Identifier[]>();
            const visit = (n: ts.Node): void => {
                if (ts.isTypeNode(n) || ts.isImportDeclaration(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) return;
                if (ts.isExportSpecifier(n)) {
                    const s = n.parent.parent.moduleSpecifier ? null : this.checker.getExportSpecifierLocalTargetSymbol(n);
                    for (const at of s?.declarations ?? []) this.handedOut.add(at);
                    return;
                }
                if (ts.isIdentifier(n) && !isDeclaredName(n)) {
                    for (const at of this.symbolOf(n)?.declarations ?? []) {
                        if (!(ts.isVariableDeclaration(at) || ts.isParameter(at) || ts.isBindingElement(at))) continue;
                        const list = out.get(at);
                        if (list) list.push(n); else out.set(at, [n]);
                    }
                }
                ts.forEachChild(n, visit);
            };
            this.sources.forEach(visit);
        }
        return this.named.get(d) ?? [];
    }

    private readonly still = new Map<ts.Node, boolean>();

    /**
     * Whether nothing, compiled or not, ever changes `v` or what it holds: a table of constants, a number worked out
     * once. The compiled module's own is then the JS module's in all but where it is kept, whoever reads either.
     */
    unchanging(v: ModuleVar): boolean {
        if ((v.decl.parent.flags & ts.NodeFlags.Const) === 0) return false;
        // One exported is anyone's to write, unless its type says it is not.
        this.uses(v.decl);
        return (!(v.exported || this.handedOut.has(v.decl)) || this.lasting(this.checker.getTypeAtLocation(v.decl.name)) || saidReadonly(v.decl)) && this.untouched(v.decl)
            && this.aliased(v).every((w) => (w.decl.parent.flags & ts.NodeFlags.Const) !== 0 && this.untouched(w.decl));
    }

    /** Whether nothing done with what the name `d` declares can write it, or anything it holds. */
    private untouched(d: ts.VariableDeclaration | ts.ParameterDeclaration | ts.BindingElement): boolean {
        const known = this.still.get(d);
        if (known !== undefined) return known;
        // Around a cycle of functions handing it on: whatever else is done with it says.
        const before = this.still.size;
        this.still.set(d, true);
        const ok = this.lasting(this.checker.getTypeAtLocation(d.name)) || (ts.isIdentifier(d.name)
            ? this.uses(d).every((n) => !writes(n) && this.onlyRead(n))
            : d.name.elements.every((e) => ts.isOmittedExpression(e) || this.untouched(e)));
        // What was found on the word that this holds is to be found again.
        if (!ok) for (const [n] of [...this.still].slice(before)) this.still.delete(n);
        this.still.set(d, ok);
        return ok;
    }

    /** Whether the value of `at`, part of what must not change, is only read where it stands. */
    private onlyRead(at: ts.Expression): boolean {
        if (this.lasting(this.checker.getTypeAtLocation(at))) {
            // A number is no one's to change, but the place it was read from is.
            const p = at.parent;
            return !(ts.isBinaryExpression(p) && p.left === at && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment)
                && !((ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) && (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken))
                && !ts.isDeleteExpression(p);
        }
        const p = at.parent;
        // TypeScript lets no one write it, whoever is given it, unless told it is another type.
        if (this.sealed(this.checker.getTypeAtLocation(at)) && !ts.isAsExpression(p)) return true;
        if (ts.isParenthesizedExpression(p) || ts.isNonNullExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p)) return this.onlyRead(p);
        if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === at) {
            const call = p.parent;
            if (!ts.isCallExpression(call) || call.expression !== p) return this.onlyRead(p);
            const name = ts.isPropertyAccessExpression(p) ? p.name.text : '';
            // The library's own, not a class's method of the name.
            const own = this.symbolOf(p)?.declarations?.some((d) => /[\\/]lib\.[^\\/]+\.d\.ts$/.test(d.getSourceFile().fileName)) ?? false;
            return own && READS.has(name) && call.arguments.every((a) => this.givesNothing(a)) && this.onlyRead(call);
        }
        if (ts.isBinaryExpression(p)) {
            const op = p.operatorToken.kind;
            if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.AmpersandAmpersandToken) return this.onlyRead(p);
            return op < ts.SyntaxKind.FirstAssignment || op > ts.SyntaxKind.LastAssignment;
        }
        if (ts.isConditionalExpression(p)) return p.condition === at || this.onlyRead(p);
        if (ts.isPrefixUnaryExpression(p) || ts.isTypeOfExpression(p) || ts.isIfStatement(p) || ts.isExpressionStatement(p) || ts.isWhileStatement(p)) return true;
        if (ts.isVariableDeclaration(p) && p.initializer === at) return this.untouched(p);
        if (ts.isForOfStatement(p) && p.expression === at) {
            return ts.isVariableDeclarationList(p.initializer) && p.initializer.declarations.every((d) => this.untouched(d));
        }
        if (ts.isForInStatement(p)) return p.expression === at;
        if (ts.isSpreadElement(p) || ts.isSpreadAssignment(p)) return this.shallow(this.checker.getTypeAtLocation(at));
        if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression !== at) {
            const i = p.arguments?.indexOf(at) ?? -1;
            const callee = ts.isPropertyAccessExpression(p.expression) ? p.expression.name : p.expression;
            if (ts.isPropertyAccessExpression(p.expression) && ts.isIdentifier(p.expression.expression) && ['Object', 'Array'].includes(p.expression.expression.text)) {
                return OBJECT_READS.has(p.expression.name.text) && (p.expression.name.text === 'keys' || p.expression.name.text === 'freeze' ? p.expression.name.text === 'keys' || this.onlyRead(p) : this.shallow(this.checker.getTypeAtLocation(at)));
            }
            if (ts.isNewExpression(p) && ts.isIdentifier(p.expression) && ['Set', 'Map', ...Object.keys(ARRAY_CTORS)].includes(p.expression.text)) return this.shallow(this.checker.getTypeAtLocation(at));
            const to = (ts.isNewExpression(p) ? this.maker(callee as ts.Expression) : this.entry(callee))?.params[i];
            return to !== undefined && !to.dotDotDotToken && this.untouched(to);
        }
        return false;
    }

    /** Whether a function given to a method that hands it parts of what must not change leaves them be. */
    private givesNothing(a: ts.Expression): boolean {
        if (isFunction(a)) return a.parameters.every((p) => this.untouched(p));
        if (this.checker.getSignaturesOfType(this.checker.getTypeAtLocation(a), ts.SignatureKind.Call).length === 0) return true;
        return this.entry(a)?.params.every((p) => this.untouched(p)) ?? false;
    }

    /** A value nothing can change: a number, a string, a boolean, nothing. */
    private lasting(t: ts.Type): boolean {
        const F = ts.TypeFlags;
        if (t.isUnion()) return t.types.every((u) => this.lasting(u));
        return (t.flags & (F.NumberLike | F.StringLike | F.BooleanLike | F.BigIntLike | F.ESSymbolLike | F.Undefined | F.Null | F.Void | F.Never)) !== 0
            || (t.isIntersection() && t.types.some((u) => this.lasting(u)));
    }

    /** A collection TypeScript says is only read, of what lasts or of such collections. Not an object: its `readonly` binds no one it is given to. */
    private sealed(t: ts.Type): boolean {
        if (t.isUnion()) return t.types.every((u) => this.lasting(u) || this.sealed(u));
        const name = t.getSymbol()?.name;
        const only = this.checker.isTupleType(t) ? (t as ts.TupleTypeReference).target.readonly : name === 'ReadonlyArray' || name === 'ReadonlySet' || name === 'ReadonlyMap';
        return only && this.checker.getTypeArguments(t as ts.TypeReference).every((x) => this.lasting(x) || this.sealed(x));
    }

    /** Whether what `t` holds directly is all lasting, so a copy of it shares nothing. */
    private shallow(t: ts.Type): boolean {
        const args = this.checker.isArrayType(t) || this.checker.isTupleType(t) || ['Set', 'Map', 'ReadonlySet', 'ReadonlyMap'].includes(t.getSymbol()?.name ?? '')
            ? this.checker.getTypeArguments(t as ts.TypeReference) : null;
        if (args) return args.every((x) => this.lasting(x));
        const by = this.checker.getIndexInfosOfType(t);
        return by.every((i) => this.lasting(i.type)) && this.checker.getPropertiesOfType(t).every((p) => this.lasting(this.checker.getTypeOfSymbol(p)));
    }

    private keeping: Set<ts.ParameterDeclaration> | null = null;

    /**
     * Whether `p`, a typed array, is used as a value and not only for its elements and length: kept, returned, given
     * a method's name, or handed to a function that does. One that is not is a pointer and a length in C.
     */
    keeps(p: ts.ParameterDeclaration): boolean {
        if (!this.keeping) {
            const kept = this.keeping = new Set<ts.ParameterDeclaration>();
            const handed: { readonly from: ts.ParameterDeclaration; readonly to: ts.ParameterDeclaration }[] = [];
            const params = new Map<ts.Node, ts.ParameterDeclaration>();
            for (const e of this.entries) for (const q of e.params) if (ts.isIdentifier(q.name)) params.set(q, q);
            const visit = (n: ts.Node): void => {
                if (ts.isIdentifier(n) && !isDeclaredName(n)) {
                    const q = this.declared(n, params);
                    if (q) this.use(n, q, kept, handed);
                }
                ts.forEachChild(n, visit);
            };
            for (const e of this.entries) { if (e.body) visit(e.body); for (const q of e.params) if (q.initializer) visit(q.initializer); }
            for (let more = true; more;) {
                more = false;
                for (const { from, to } of handed) if (kept.has(to) && !kept.has(from)) { kept.add(from); more = true; }
            }
        }
        return this.keeping.has(p);
    }

    private captures: { readonly taken: ReadonlySet<ts.Node>; readonly written: ReadonlySet<ts.Node>; readonly valued: ReadonlySet<ts.Node> } | null = null;

    /** The locals of each function the ones inside it use, those written past where they are declared, and those used as more than a callee. */
    private captured(): NonNullable<ModuleNames['captures']> {
        if (this.captures) return this.captures;
        const taken = new Set<ts.Node>(), written = new Set<ts.Node>(), valued = new Set<ts.Node>();
        const visit = (n: ts.Node): void => {
            if (ts.isTypeNode(n)) return;
            if (ts.isIdentifier(n) && !isDeclaredName(n)) {
                for (const d of this.symbolOf(n)?.declarations ?? []) {
                    if (!(ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d) || ts.isFunctionDeclaration(d))) continue;
                    if (ts.isSourceFile(owner(d))) continue;
                    if (owner(n) !== owner(d)) taken.add(d);
                    if (writes(n) && !stepOf(n, d)) written.add(d);
                    if (!(ts.isCallExpression(n.parent) && n.parent.expression === n)) valued.add(d);
                }
            }
            ts.forEachChild(n, visit);
        };
        this.sources.forEach(visit);
        return this.captures = { taken, written, valued };
    }

    /** Whether local `d` is one variable of its function and of one inside it, and written: neither may hold a copy. */
    shares(d: ts.Node): boolean {
        const { taken, written } = this.captured();
        return taken.has(d) && written.has(d);
    }

    /** Every local a function inside its own uses. */
    get taken(): ReadonlySet<ts.Node> { return this.captured().taken; }

    /** Whether `d`, a function's name, is only ever called. */
    onlyCalled(d: ts.Node): boolean { return !this.captured().valued.has(d); }

    private use(n: ts.Identifier, q: ts.ParameterDeclaration, kept: Set<ts.ParameterDeclaration>,
        handed: { readonly from: ts.ParameterDeclaration; readonly to: ts.ParameterDeclaration }[]): void {
        // One inside takes it with it.
        if (owner(n) !== owner(q)) { kept.add(q); return; }
        let at: ts.Node = n;
        while (ts.isParenthesizedExpression(at.parent) || ts.isNonNullExpression(at.parent)) at = at.parent;
        const p = at.parent;
        if (ts.isElementAccessExpression(p) && p.expression === at) return;
        if (ts.isPropertyAccessExpression(p) && p.name.text === 'length') return;
        if (ts.isForOfStatement(p) && p.expression === at) return;
        if (ts.isCallExpression(p) || ts.isNewExpression(p)) {
            const i = p.arguments?.indexOf(at as ts.Expression) ?? -1;
            const callee = ts.isPropertyAccessExpression(p.expression) ? p.expression.name : p.expression;
            const to = i < 0 ? undefined : (ts.isNewExpression(p) ? this.maker(callee as ts.Expression) : this.entry(callee))?.params[i];
            // One declared a typed array by name; any other holds what it is given.
            if (to && ts.isIdentifier(to.name) && !to.questionToken && !to.initializer && to.type && isTypedArrayName(to.type)) { handed.push({ from: q, to }); return; }
        }
        kept.add(q);
    }

    private links: Map<string, Set<string>> | null = null;

    /**
     * Who mentions what: each entry, `var x` for the code giving a variable its first value, and LOADING for
     * what else runs as the module loads, to the entries and variables (`var x`) it names. Naming a class is
     * naming all its members: what holds an instance may call any of them, through whatever type.
     */
    private mentions(): Map<string, Set<string>> {
        if (this.links) return this.links;
        const out = new Map<string, Set<string>>();
        const membersOf = new Map<ts.ClassDeclaration, string[]>();
        for (const e of this.entries) if (e.cls) membersOf.set(e.cls, [...(membersOf.get(e.cls) ?? []), e.name]);
        const owners = new Map<ts.Node, string>();
        for (const e of this.entries) {
            if (e.kind === 'init') continue;
            owners.set(e.decl, e.name);
            // What it extends is made by making it, not where it is written.
            const clause = e.kind === 'new' ? extendsOf(e.cls!) : null;
            if (clause) owners.set(clause.parent, e.name);
            // A constructor runs the fields' initializers too.
            if (e.kind === 'new') {
                for (const m of e.cls!.members) if (ts.isPropertyDeclaration(m) && !modified(m, ts.SyntaxKind.StaticKeyword)) owners.set(m, e.name);
            }
        }
        for (const e of this.entries) if (e.kind === 'new' && ts.isClassDeclaration(e.decl)) owners.delete(e.decl);
        for (const v of this.vars) owners.set(v.decl, `var ${v.name}`);
        for (const l of this.loads) owners.set(l.stmt, l.name);
        this.owners = owners;
        const visit = (n: ts.Node, owner: string): void => {
            if (ts.isTypeNode(n) || ts.isImportDeclaration(n) || ts.isExportDeclaration(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) return;
            const own = owners.get(n) ?? owner;
            if ((ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) && !isDeclaredName(n)) {
                const to = (name: string): void => { let set = out.get(own); if (!set) out.set(own, set = new Set()); set.add(name); };
                for (const d of this.symbolOf(n)?.declarations ?? []) {
                    const v = this.varOf.get(d);
                    if (v) to(`var ${v.name}`);
                    const e = this.byDecl.get(d);
                    if (e) to(e.name);
                    const made = this.ctors.get(d);
                    if (made) for (let at: ts.ClassDeclaration | null = made.cls; at; at = this.parentOf(at)) for (const name of membersOf.get(at) ?? []) to(name);
                }
            }
            ts.forEachChild(n, (c) => visit(c, own));
        };
        for (const sf of this.sources) visit(sf, LOADING);
        this.links = out;
        return out;
    }

    /** Everything that may read or write `v`, by itself or through what it calls: entries, `var y`, LOADING. */
    reach(v: ModuleVar): ReadonlySet<string> {
        let known = this.reaching.get(v);
        if (!known) this.reaching.set(v, known = this.reached(v));
        return known;
    }

    private readonly reaching = new Map<ModuleVar, ReadonlySet<string>>();

    private reached(v: ModuleVar): ReadonlySet<string> {
        const links = this.mentions();
        const back = this.back ??= (() => {
            const m = new Map<string, string[]>();
            for (const [from, tos] of links) for (const t of tos) { const l = m.get(t); if (l) l.push(from); else m.set(t, [from]); }
            return m;
        })();
        const seen = new Set<string>();
        const work = [`var ${v.name}`];
        while (work.length > 0) {
            for (const from of back.get(work.pop()!) ?? []) {
                if (seen.has(from)) continue;
                seen.add(from);
                // What reads a variable whose first value came of this one reads that value, not this.
                if (!from.startsWith('var ') && from !== LOADING) work.push(from);
            }
        }
        return seen;
    }

    private back: Map<string, string[]> | null = null;
    private owners: ReadonlyMap<ts.Node, string> | null = null;
    private readonly changing = new Map<ModuleVar, ReadonlySet<string>>();

    /**
     * What run may change `v` or what it holds, by itself or through what it calls or holds: entries, `var y`, loads,
     * LOADING. Where `v` is kept elsewhere too, or given out, that is all that reaches it, by whatever name.
     */
    changers(v: ModuleVar): ReadonlySet<string> {
        const known = this.changing.get(v);
        if (known) return known;
        this.reach(v);
        const from = new Set<string>();
        let out = false;
        const mine = this.uses(v.decl);
        for (const n of mine) {
            const fate = writes(n) ? 'changed' : this.onlyRead(n) ? 'read' : this.changedHere(n) ? 'changed' : 'out';
            if (fate !== 'read') from.add(this.ownerOf(n));
            out ||= fate === 'out';
        }
        if (out) for (const n of mine) from.add(this.ownerOf(n));
        // What its first value is part of, or holds, others may change by that one's name.
        for (const w of this.aliased(v)) for (const n of this.uses(w.decl)) if (writes(n) || !this.onlyRead(n)) from.add(this.ownerOf(n));
        const seen = new Set(from), work = [...from];
        while (work.length > 0) for (const by of this.back!.get(work.pop()!) ?? []) if (!seen.has(by)) { seen.add(by); if (by !== LOADING) work.push(by); }
        this.changing.set(v, seen);
        return seen;
    }

    private readonly shared = new Map<ModuleVar, readonly ModuleVar[]>();

    /** The variables whose values, given out, `v`'s first value may be of: those it is worked out from, or that what works it out reaches. */
    private aliased(v: ModuleVar): readonly ModuleVar[] {
        const known = this.shared.get(v);
        if (known) return known;
        const out: ModuleVar[] = [];
        if (!this.lasting(this.checker.getTypeAtLocation(v.decl.name))) {
            const links = this.mentions(), byName = this.byName ??= new Map(this.vars.map((w) => [`var ${w.name}`, w]));
            const seen = new Set([`var ${v.name}`]), work = [...seen];
            while (work.length > 0) {
                for (const to of links.get(work.pop()!) ?? []) {
                    if (seen.has(to)) continue;
                    seen.add(to);
                    work.push(to);
                    const w = byName.get(to);
                    if (w && !this.lasting(this.checker.getTypeAtLocation(w.decl.name)) && this.uses(w.decl).some((n) => !writes(n) && !this.onlyRead(n) && !this.changedHere(n))) out.push(w);
                }
            }
        }
        this.shared.set(v, out);
        return out;
    }

    private byName: ReadonlyMap<string, ModuleVar> | null = null;

    private ownerOf(n: ts.Node): string {
        for (let at: ts.Node | undefined = n; at; at = at.parent) { const o = this.owners!.get(at); if (o) return o; }
        return LOADING;
    }

    /** Whether what is done with `at`, part of what a variable holds, changes it there and keeps it nowhere else. */
    private changedHere(at: ts.Expression): boolean {
        const p = at.parent;
        if (ts.isParenthesizedExpression(p) || ts.isNonNullExpression(p)) return this.changedHere(p);
        if (ts.isBinaryExpression(p) && p.left === at && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return true;
        if (ts.isDeleteExpression(p) || ts.isPostfixUnaryExpression(p) || ts.isPrefixUnaryExpression(p)) return true;
        // Under another name, a local's: what is done by that one is done here.
        const named = ts.isVariableDeclaration(p) && p.initializer === at ? [p]
            : ts.isForOfStatement(p) && p.expression === at && ts.isVariableDeclarationList(p.initializer) ? p.initializer.declarations : [];
        if (named.length > 0) {
            return named.every((d) => ts.isIdentifier(d.name) && !this.varOf.has(d) && (this.checker.getTypeAtLocation(d.name).flags & ts.TypeFlags.Any) === 0
                && this.uses(d).every((n) => !writes(n) && (this.onlyRead(n) || this.changedHere(n))));
        }
        if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === at) {
            const call = p.parent;
            if (!ts.isCallExpression(call) || call.expression !== p) return this.changedHere(p);
            const own = this.symbolOf(p)?.declarations?.some((d) => /[\\/]lib\.[^\\/]+\.d\.ts$/.test(d.getSourceFile().fileName)) ?? false;
            // What the library's method answers may be part of it (`pop`, `get`): done with as it stands there.
            return own && call.arguments.every((a) => this.givesNothing(a)) && (this.onlyRead(call) || this.changedHere(call));
        }
        return false;
    }
}

/** What `n` extends, or null. */
export function extendsOf(n: ts.ClassLikeDeclaration): ts.ExpressionWithTypeArguments | null {
    return n.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0] ?? null;
}

/** The library's Error and the classes JS has of it. */
export const ERROR_CLASSES: ReadonlySet<string> = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError', 'URIError']);

const groupKind = (d: ts.Node): MemberKind | null => (ts.isMethodDeclaration(d) ? 'method' : ts.isGetAccessor(d) ? 'get' : ts.isSetAccessor(d) ? 'set' : null);
/** A member as what may stand for it in a class that extends its own. */
const groupOf = (d: ts.Node): string => (ts.isMethodDeclaration(d) ? 'method' : ts.isAccessor(d) ? 'accessor' : 'field');

/** Whether `st`, at the top of a file, does something of its own as the module loads. */
function runs(st: ts.Statement): boolean {
    return ts.isExpressionStatement(st) || ts.isIfStatement(st) || ts.isBlock(st) || ts.isIterationStatement(st, false) || ts.isTryStatement(st) || ts.isSwitchStatement(st) || ts.isThrowStatement(st);
}

/** Whether `d` is declared so that TypeScript lets no one write it: `as const`, or a type that says readonly. */
function saidReadonly(d: ts.VariableDeclaration): boolean {
    const init = d.initializer;
    if (init && ts.isAsExpression(init) && init.type.getText() === 'const') return true;
    return d.type !== undefined && /^(readonly\b|Readonly)/.test(d.type.getText());
}

/** The methods of the library's own collections and strings that change nothing they are called on. */
const READS: ReadonlySet<string> = new Set(['has', 'get', 'includes', 'indexOf', 'lastIndexOf', 'slice', 'subarray', 'map', 'filter', 'some', 'every', 'find', 'findIndex', 'reduce', 'forEach',
    'join', 'keys', 'values', 'entries', 'at', 'concat', 'flatMap', 'flat']);
const OBJECT_READS: ReadonlySet<string> = new Set(['keys', 'values', 'entries', 'from', 'freeze', 'hasOwn', 'isArray']);

/** The code that runs as the module loads and gives no variable its value. */
export const LOADING = '%loading';

function isFunction(e: ts.Expression): e is ts.ArrowFunction | ts.FunctionExpression {
    return ts.isArrowFunction(e) || ts.isFunctionExpression(e);
}

export function memberText(name: ts.PropertyName | ts.MemberName): string {
    return ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : '?';
}

/** The function `n` is in, its parameters as well as its body, or the file. */
function owner(n: ts.Node): ts.Node {
    let at = n.parent;
    while (!ts.isFunctionLike(at) && !ts.isSourceFile(at)) at = at.parent;
    return at;
}

/** Whether `n` stands where a value is given it: assigned, stepped, or in a pattern assigned to. */
function writes(n: ts.Identifier): boolean {
    let at: ts.Node = n;
    for (;;) {
        const p = at.parent;
        if (ts.isParenthesizedExpression(p) || ts.isNonNullExpression(p) || ts.isArrayLiteralExpression(p) || ts.isObjectLiteralExpression(p)
            || ts.isShorthandPropertyAssignment(p) || (ts.isPropertyAssignment(p) && p.initializer === at) || ts.isSpreadElement(p)) { at = p; continue; }
        if (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) return p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken;
        if (ts.isBinaryExpression(p)) return p.left === at && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
        return ts.isForOfStatement(p) && p.initializer === at;
    }
}

/** Whether `n` is `d` stepped by the `for` that declares it: each pass has its own, so the last pass's is not seen changing. */
function stepOf(n: ts.Identifier, d: ts.Node): boolean {
    const loop = ts.isVariableDeclaration(d) && ts.isVariableDeclarationList(d.parent) && ts.isForStatement(d.parent.parent) ? d.parent.parent : null;
    if (!loop?.incrementor || !(d.parent.flags & ts.NodeFlags.Let)) return false;
    for (let at: ts.Node = n; at !== loop; at = at.parent) if (at === loop.incrementor) return true;
    return false;
}

/** `Float32Array`, as a type written. */
function isTypedArrayName(t: ts.TypeNode): boolean {
    return ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName) && Object.hasOwn(ARRAY_CTORS, t.typeName.text);
}

/** Whether `n` is the name of what its parent declares, rather than a use of one. */
function isDeclaredName(n: ts.Node): boolean {
    const p = n.parent as ts.Node & { readonly name?: ts.Node };
    return p.name === n && !ts.isPropertyAccessExpression(p) && !ts.isShorthandPropertyAssignment(p) && ts.isDeclarationStatement(p as ts.Statement)
        || (p.name === n && (ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isClassElement(p) || ts.isPropertyAssignment(p) || ts.isBindingElement(p)));
}
