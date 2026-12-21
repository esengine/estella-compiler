// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    bound.ts
 * @brief   The checker, with the type parameters of the generic function or class being lowered bound to what one
 *          use of it gives them.
 *
 * @details A generic function is compiled once for each set of types it is called with. The checker has one type for
 *          each expression in it, which mentions its type parameters; here such a parameter is the type it is bound
 *          to wherever the checker answers one. A type that holds one deeper (`T[]`, `{ value: T }`) is answered as
 *          it is, and its parts, asked for in turn, are bound as they are reached.
 */
import ts from 'typescript';

/** What the type parameters of one use are bound to, under a name of its own. */
export interface Binding {
    readonly id: string;
    readonly args: ReadonlyMap<ts.Type, ts.Type>;
}

export class BoundChecker {
    /** The use being lowered, or null in code that is not generic. */
    now: Binding | null = null;
    /** The checker, answering as `now` binds. */
    readonly checker: ts.TypeChecker;

    constructor(readonly plain: ts.TypeChecker) {
        const own: Partial<ts.TypeChecker> = {
            getTypeAtLocation: (n) => this.resolve(plain.getTypeAtLocation(n)),
            getContextualType: (n: ts.Expression) => { const t = plain.getContextualType(n); return t && this.resolve(t); },
            getTypeOfSymbol: (s) => this.resolve(plain.getTypeOfSymbol(s)),
            getNonNullableType: (t) => this.resolve(plain.getNonNullableType(this.resolve(t))),
            getReturnTypeOfSignature: (s) => this.resolve(plain.getReturnTypeOfSignature(s)),
            getTypeArguments: (t) => (this.now ? plain.getTypeArguments(t).map((a) => this.resolve(a)) : plain.getTypeArguments(t)),
            getTypeFromTypeNode: (n) => this.resolve(plain.getTypeFromTypeNode(n)),
            getBaseConstraintOfType: (t) => { const c = plain.getBaseConstraintOfType(t); return c && this.resolve(c); },
        };
        this.checker = Object.assign(Object.create(plain) as ts.TypeChecker, own);
    }

    /** `run`, with `binding` in force. */
    within<T>(binding: Binding | null, run: () => T): T {
        const outer = this.now;
        this.now = binding;
        try { return run(); } finally { this.now = outer; }
    }

    /** `t`, or what it is bound to where it is a type parameter, or one said to be something (`T & {}`). */
    resolve(t: ts.Type): ts.Type {
        if (!this.now) return t;
        const { args } = this.now;
        for (let at = args.get(t); at; at = args.get(t)) t = at;
        if (!t.isIntersection()) return t;
        const param = t.types.find((x) => args.has(x));
        const rest = param && t.types.filter((x) => x !== param);
        if (!rest || !rest.every((x) => this.said(x))) return t;
        const bound = this.resolve(param!);
        // `{} | null` says only that it is not undefined.
        return rest.some((x) => x.isUnion()) && !(nothingIn(bound) & 1) ? bound : this.plain.getNonNullableType(bound);
    }

    /** The type parameters `t` mentions anywhere in it, through what they are bound to now. */
    mentioned(t: ts.Type, into: Set<ts.Type> = new Set(), seen: Set<ts.Type> = new Set()): Set<ts.Type> {
        if (seen.has(t)) return into;
        seen.add(t);
        const { plain } = this;
        const all = (ts_: readonly ts.Type[]): void => ts_.forEach((x) => { this.mentioned(x, into, seen); });
        if (t.flags & ts.TypeFlags.TypeParameter) {
            into.add(t);
            const to = this.now?.args.get(t);
            if (to) all([to]);
            return into;
        }
        if (t.isUnionOrIntersection()) all(t.types);
        all(t.aliasTypeArguments ?? []);
        if (!(t.flags & ts.TypeFlags.Object)) return into;
        if ((t as ts.TypeReference).target) all(plain.getTypeArguments(t as ts.TypeReference));
        // One written out where it stands says what it holds in no arguments of its own.
        if (!t.isClassOrInterface() && !(t as ts.TypeReference).target) {
            all(plain.getPropertiesOfType(t).map((p) => plain.getTypeOfSymbol(p)));
            all(plain.getIndexInfosOfType(t).map((i) => i.type));
            for (const s of plain.getSignaturesOfType(t, ts.SignatureKind.Call)) all([plain.getReturnTypeOfSignature(s), ...s.parameters.map((p) => plain.getTypeOfSymbol(p))]);
        }
        return into;
    }

    /** `{}`, or `{} | null`: what the checker adds to a parameter tested to be something. */
    private said(t: ts.Type): boolean {
        return t.isUnion() ? t.types.every((x) => this.said(x) || (x.flags & ts.TypeFlags.Null) !== 0)
            : (t.flags & ts.TypeFlags.Object) !== 0 && this.plain.getPropertiesOfType(t).length === 0;
    }

    /** Which of undefined (1) and null (2) a type's values may be. */
    nilOf(t: ts.Type): number {
        const at = this.resolve(t);
        if (!this.now || !at.isUnion()) return nothingIn(at);
        return at.types.reduce((n, x) => n | nothingIn(this.resolve(x)), 0);
    }

    /** `t` without what of nothing it has, where parameters it is a union of leave one type of it; else null. */
    only(t: ts.Type): ts.Type | null {
        if (!this.now || !t.isUnion() || !t.types.some((x) => this.resolve(x) !== x)) return null;
        const nothing = ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void;
        const left = new Set(t.types.map((x) => this.resolve(x)).filter((x) => !(x.flags & nothing)).map((x) => this.plain.getNonNullableType(x)));
        return left.size === 1 ? [...left][0]! : null;
    }
}

/** The same of a type with nothing in it bound. */
export function nothingIn(t: ts.Type): number {
    // `unknown` is `{}`, undefined or null.
    const one = (x: ts.Type): number => (x.flags & ts.TypeFlags.Unknown ? 3 : 0) | (x.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void) ? 1 : 0) | (x.flags & ts.TypeFlags.Null ? 2 : 0);
    return t.isUnion() ? t.types.reduce((n, x) => n | one(x), 0) : one(t);
}
