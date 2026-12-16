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
 *          `let` or `var` whose initializer is a number or boolean literal.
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
    readonly fields: readonly (readonly [string, ModuleStateKind])[];
}

function literalKind(node: ts.Expression): ModuleStateKind | null {
    if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) return 'boolean';
    if (ts.isNumericLiteral(node)) return 'number';
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken
        && ts.isNumericLiteral(node.operand)) return 'number';
    return null;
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
    for (const st of source.statements) {
        if (!ts.isVariableStatement(st)) continue;
        if (st.declarationList.flags & (ts.NodeFlags.Const | ts.NodeFlags.Using | ts.NodeFlags.AwaitUsing)) continue;
        if (st.modifiers?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) continue;
        for (const d of st.declarationList.declarations) {
            if (!ts.isIdentifier(d.name) || !d.initializer) continue;
            const kind = literalKind(d.initializer);
            if (kind && annotationAllows(d.type, kind)) fields.push([d.name.text, kind]);
        }
    }
    return fields.length > 0 ? { file, resource: moduleStateResource(file, root), fields } : null;
}

/** The same question of a file's text, for a build that has the text and no program. */
export function moduleStateOfText(file: string, text: string, root: string): ModuleState | null {
    return moduleStateOf(ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, false), file, root);
}
