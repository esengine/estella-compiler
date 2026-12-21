// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    uses.ts
 * @brief   Each set of types a module's generic functions and classes are used with, and the function compiled for it.
 *
 * @details Found before anything is lowered, from the code that is not generic inwards: what one use calls, bound as
 *          that use is, is another. Two uses of the same types, however they are written, are one.
 */
import ts from 'typescript';
import type { Binding, BoundChecker } from './bound';
import type { Entry, ModuleNames } from './moduleNames';

/** The longest a type's key may be: past it, one that makes itself anew for ever by way of others. */
const DEEP = 400;

export class Uses {
    /** Each generic entry as it is used, by its own name and what it is bound to. */
    private readonly made = new Map<string, Entry>();
    readonly entries: Entry[] = [];

    constructor(private readonly bound: BoundChecker, private readonly names: ModuleNames, private readonly keyOf: (t: ts.Type) => string | null) {}

    /** The type parameters `e` is written with: its class's, then its own. */
    private params(e: Entry): readonly ts.TypeParameterDeclaration[] {
        const own = e.kind === 'new' || e.kind === 'init' ? [] : (e.decl as ts.SignatureDeclaration).typeParameters ?? [];
        return [...(e.kind === 'static' ? [] : e.cls?.typeParameters ?? []), ...own];
    }

    generic(e: Entry): boolean {
        return this.params(e).length > 0;
    }

    /** Every use `node` makes, and those they make. */
    find(node: ts.Node, binding: Binding | null): void {
        const work: { readonly node: ts.Node; readonly binding: Binding | null }[] = [{ node, binding }];
        while (work.length > 0) {
            const at = work.pop()!;
            this.bound.within(at.binding, () => {
                const visit = (n: ts.Node): void => {
                    if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return;
                    for (const e of this.named(n)) {
                        if (!this.generic(e)) continue;
                        const use = this.of(n, e);
                        if (!use || this.made.has(use.id)) continue;
                        const mine: Entry = { ...e, name: this.names.own(`${e.name}<${this.shown(use, e)}>`), exported: false, open: false, binding: use };
                        this.made.set(use.id, mine);
                        this.entries.push(mine);
                        work.push({ node: e.kind === 'new' ? e.cls! : e.decl, binding: use });
                    }
                    ts.forEachChild(n, visit);
                };
                visit(at.node);
            });
        }
    }

    /** The entries of the module `n` names where it stands. */
    private named(n: ts.Node): Entry[] {
        if (ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) {
            const e = this.names.entry(n);
            return e?.kind === 'fn' ? [e] : [];
        }
        if (ts.isPropertyAccessExpression(n)) return [this.names.entry(n.name), this.names.setter(n.name)].flatMap((e) => (e?.cls ? [e] : []));
        if (ts.isNewExpression(n)) { const e = this.names.maker(n.expression); const i = e && this.names.initOf(e.cls!); return e ? i ? [e, i] : [e] : []; }
        // Making one makes one of what it extends, whichever of its members may then be called.
        if (ts.isExpressionWithTypeArguments(n) && ts.isHeritageClause(n.parent) && n.parent.token === ts.SyntaxKind.ExtendsKeyword) { const e = this.names.maker(n.expression); const i = e && this.names.initOf(e.cls!); return i ? [i, ...this.names.entries.filter((x) => x.cls === e.cls && x.kind !== 'new' && x.kind !== 'static' && x !== i)] : []; }
        return [];
    }

    /** `t`, an instance of a class, as one of `cls`, which it is or extends. */
    as(t: ts.Type, cls: ts.ClassDeclaration): ts.Type {
        const { checker } = this.bound;
        for (let at: ts.Type | undefined = t; at; at = checker.getBaseTypes(at as ts.InterfaceType)[0]) {
            if (at.getSymbol()?.declarations?.includes(cls)) return at;
            if (!at.isClassOrInterface()) break;
        }
        return t;
    }

    /** The function `e`, a member of a class, is compiled as for an instance of type `t`. */
    nameOn(t: ts.Type, e: Entry): string | null {
        if (!this.generic(e)) return e.name;
        const params = this.params(e);
        const { checker } = this.bound;
        const args = checker.getTypeArguments(this.as(t, e.cls!) as ts.TypeReference).slice(0, params.length);
        if (args.length !== params.length) return null;
        return this.made.get(`${e.name}<${args.map((a) => this.keyOf(a)).join('; ')}>`)?.name ?? null;
    }

    private shown(use: Binding, e: Entry): string {
        const { checker } = this.bound;
        return this.params(e).map((p) => checker.typeToString(checker.getBaseTypeOfLiteralType(use.args.get(this.bound.plain.getTypeAtLocation(p))!))).join().slice(0, 40);
    }

    /** The function `e` used at `n` is compiled as: its own name where it is not generic; null where it cannot be. */
    name(n: ts.Node, e: Entry): string | null {
        if (!this.generic(e)) return e.name;
        const use = this.of(n, e);
        return use && (this.made.get(use.id)?.name ?? null);
    }

    /** What `e`'s type parameters are bound to where `n` names it, as the code around is bound. */
    private of(n: ts.Node, e: Entry): Binding | null {
        const { bound } = this;
        const given: (ts.Type | undefined)[] = [];
        const cls = e.kind === 'static' ? 0 : e.cls?.typeParameters?.length ?? 0;
        if (cls > 0) {
            let on = bound.checker.getNonNullableType(bound.checker.getTypeAtLocation(ts.isPropertyAccessExpression(n) ? n.expression : n));
            if ((on as { readonly isThisType?: boolean }).isThisType) on = bound.checker.getBaseConstraintOfType(on) ?? on;
            on = this.as(on, e.cls!);
            given.push(...bound.checker.getTypeArguments(on as ts.TypeReference).slice(0, cls));
        }
        const own = e.kind === 'new' || e.kind === 'init' ? 0 : (e.decl as ts.SignatureDeclaration).typeParameters?.length ?? 0;
        if (own > 0) {
            let at: ts.Node = n;
            while (ts.isParenthesizedExpression(at.parent) || ts.isNonNullExpression(at.parent)) at = at.parent;
            if (!ts.isCallExpression(at.parent) || at.parent.expression !== at) return null;
            const sig = bound.plain.getResolvedSignature(at.parent);
            given.push(...(sig && bound.plain.getTypeArgumentsForResolvedSignature(sig)?.map((t) => bound.resolve(t)) || []));
        }
        const params = this.params(e).map((p) => bound.plain.getTypeAtLocation(p));
        if (given.length !== params.length) return null;
        const keys = given.map((t) => (t ? this.keyOf(t) : null));
        if (keys.some((k) => !k || k.length > DEEP)) return null;
        // One bound anew to a type made of itself (`f<T>` calling `f<T[]>`) would be that type for ever, or the wrong one.
        const anew = params.filter((p, i) => given[i] !== p && bound.now?.args.has(p));
        if (anew.length > 0) {
            const inside = new Set<ts.Type>();
            for (const [i, t] of given.entries()) if (t !== params[i]) bound.mentioned(t!, inside);
            if (anew.some((p) => inside.has(p))) return null;
        }
        const args = new Map(bound.now?.args);
        for (const [i, p] of params.entries()) {
            // Itself, as a function that calls itself has it: bound as it is.
            if (given[i] !== p) args.set(p, given[i]!);
        }
        return { id: `${e.name}<${keys.join('; ')}>`, args };
    }
}
