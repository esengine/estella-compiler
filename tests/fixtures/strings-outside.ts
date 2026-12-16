// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    strings-outside.ts
 * @brief   What compiled code may NOT do with a string, each refused by name.
 */
import { defineComponent, defineSystem, Query, Mut } from 'esengine';

export const Tag = defineComponent('FixtureTag', { label: 'a', other: 'b', n: 0 });

export const concat = defineSystem([Query(Mut(Tag))], (q) => {
    for (const [, t] of q) t.label = t.label + '!';
}, { name: 'StrConcat' });

export const appendInPlace = defineSystem([Query(Mut(Tag))], (q) => {
    for (const [, t] of q) t.label += '!';
}, { name: 'StrAppend' });

export const copy = defineSystem([Query(Mut(Tag))], (q) => {
    for (const [, t] of q) t.label = t.other;
}, { name: 'StrCopy' });

export const twoFields = defineSystem([Query(Mut(Tag))], (q) => {
    for (const [, t] of q) if (t.label === t.other) t.n = 1;
}, { name: 'StrTwoFields' });

export const ordered = defineSystem([Query(Mut(Tag))], (q) => {
    for (const [, t] of q) if (t.label < 'm') t.n = 1;
}, { name: 'StrOrdered' });

export const mixed = defineSystem([Query(Mut(Tag))], (q) => {
    for (const [, t] of q) if (t.n === 'x') t.n = 1;
}, { name: 'StrMixed' });
