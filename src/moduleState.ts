// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    moduleState.ts
 * @brief   A module's own top-level `let`s, as state compiled code can share.
 *
 * @details `let timer = 0` beside a system is the commonest per-frame state a
 *          game has, and the JS binding stays its one copy. A compiled system
 *          reads and writes it as a writable resource: the host copies the
 *          bindings into a block before the call and back after it, through
 *          accessors the build appends to the module. The call is synchronous,
 *          so nothing else can see the binding in between.
 *
 *          Which bindings qualify is decided here and only here, from syntax
 *          alone, so the build that appends the accessors and the compiler that
 *          lowers the reads agree without either running the other: a top-level
 *          `let` or `var` whose initializer is a number or boolean literal, and
 *          each member of a top-level `const` object literal whose value is one.
 *          A member is a field named by its path, `session.paused`: the binding
 *          cannot be rebound, so the path names one place for the program's life.
 *          The object's other members stay on the host.
 */
import { relative, sep } from 'node:path';
import ts from 'typescript';

/** What every module-state resource is named with, then the module's path. */
export const MODULE_STATE_PREFIX = 'module:';

export type ModuleStateKind = 'number' | 'boolean';

/** One module's shareable bindings, in declaration order: that order is the layout. */
export interface ModuleState {
    /** The file, as the caller named it. */
    readonly file: string;
    /** The resource compiled code reads it as: the prefix and the path from the root. */
    readonly resource: string;
    /** `timer` for a `let`, `session.paused` for an object's member. */
    readonly fields: readonly (readonly [string, ModuleStateKind])[];
    /** The `const` objects some of whose members are fields, by binding name. */
    readonly objects: readonly string[];
}

function literalKind(node: ts.Expression): ModuleStateKind | null {
    if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) return 'boolean';
    if (ts.isNumericLiteral(node)) return 'number';
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken
        && ts.isNumericLiteral(node.operand)) return 'number';
    return null;
}

function unwrap(node: ts.Expression): ts.Expression {
    while (ts.isParenthesizedExpression(node)) node = node.expression;
    return node;
}

/**
 * The members of `{ ... }` that are fields, or null when the object cannot be
 * mirrored member by member: a spread may put any value under any name.
 */
function objectFields(object: ts.ObjectLiteralExpression): (readonly [string, ModuleStateKind])[] | null {
    const seen = new Map<string, number>();
    const out: [string, ModuleStateKind][] = [];
    for (const p of object.properties) {
        if (ts.isSpreadAssignment(p)) return null;
        const name = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : null;
        if (name === null) continue;
        seen.set(name, (seen.get(name) ?? 0) + 1);
        const kind = ts.isPropertyAssignment(p) ? literalKind(p.initializer) : null;
        if (kind && /^[A-Za-z_$][\w$]*$/.test(name)) out.push([name, kind]);
    }
    // A name given twice is whichever comes last, which may not be the literal.
    return out.filter(([name]) => seen.get(name) === 1);
}

function annotationAllows(type: ts.TypeNode | undefined, kind: ModuleStateKind): boolean {
    if (!type) return true;
    return kind === 'number' ? type.kind === ts.SyntaxKind.NumberKeyword : type.kind === ts.SyntaxKind.BooleanKeyword;
}

/** The resource a file's state is read as, from a root both sides are given. */
export function moduleStateResource(file: string, root: string): string {
    return MODULE_STATE_PREFIX + relative(root, file).split(sep).join('/');
}

/** A parsed file's shareable bindings, or null when it has none. */
export function moduleStateOf(source: ts.SourceFile, file: string, root: string): ModuleState | null {
    const fields: [string, ModuleStateKind][] = [];
    const objects: string[] = [];
    for (const st of source.statements) {
        if (!ts.isVariableStatement(st)) continue;
        // `await using` is `const | using` in these flags: compare the kind whole.
        const scope = st.declarationList.flags & ts.NodeFlags.BlockScoped;
        if (scope === ts.NodeFlags.Using || scope === ts.NodeFlags.AwaitUsing) continue;
        if (st.modifiers?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) continue;
        const constant = scope === ts.NodeFlags.Const;
        for (const d of st.declarationList.declarations) {
            if (!ts.isIdentifier(d.name) || !d.initializer) continue;
            if (constant) {
                // An annotation may widen a member past what its literal says.
                const init = unwrap(d.initializer);
                if (d.type || !ts.isObjectLiteralExpression(init)) continue;
                const members = objectFields(init);
                if (!members || members.length === 0) continue;
                objects.push(d.name.text);
                for (const [member, kind] of members) fields.push([`${d.name.text}.${member}`, kind]);
                continue;
            }
            const kind = literalKind(d.initializer);
            if (kind && annotationAllows(d.type, kind)) fields.push([d.name.text, kind]);
        }
    }
    return fields.length > 0 ? { file, resource: moduleStateResource(file, root), fields, objects } : null;
}

/** The same question of a file's text, for a build that has the text and no program. */
export function moduleStateOfText(file: string, text: string, root: string): ModuleState | null {
    return moduleStateOf(ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, false), file, root);
}
