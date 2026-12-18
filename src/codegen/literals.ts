// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    codegen/literals.ts
 * @brief   A module's string literals, and the state block that holds them.
 */

/**
 * The module's literals, and its state's two functions. Natively each literal is a static of its own. A module
 * sharing the engine's memory (ES_ENGINE_HEAP) holds no data: its literals are part of the state block its loader
 * puts above its stack, after the runtime's `es_state`, sized by es_state_bytes and written by es_state_init.
 */
export function moduleState(literals: ReadonlyMap<string, string>): string[] {
    const units = (text: string): string[] => Array.from({ length: text.length }, (_, i) => String(text.charCodeAt(i)));
    const fields = [...literals].map(([text, name]) => `    es_str ${name}; uint16_t ${name}_u[${text.length}];`);
    const init = [...literals].flatMap(([text, name]) => [
        `    l->${name}.rc = ES_STR_IMMORTAL; l->${name}.len = ${text.length}u; l->${name}.u = l->${name}_u;`,
        // Each unit as an immediate: a table of them would be data.
        ...units(text).map((u, k) => `    l->${name}_u[${k}] = ${u};`),
    ]);
    return [
        '#ifdef ES_ENGINE_HEAP',
        'typedef struct es_lits {', ...fields, '    char es_none;', '} es_lits;',
        '#define ES_LITS ((es_lits *)(ES_STATE + 1))',
        '#define ES_LIT(n) (&ES_LITS->n)',
        'ES_EXPORT uint32_t es_state_bytes(void) { return (uint32_t)(sizeof(es_state) + sizeof(es_lits)); }',
        'ES_EXPORT void es_state_init(void) {',
        '    es_lits *l = ES_LITS;',
        '    (void)l;',
        '    es_state_runtime_init();',
        ...init,
        '}',
        '#else',
        ...[...literals].flatMap(([text, name]) => [`static const uint16_t ${name}_u[${text.length}] = { ${units(text).join(', ')} };`,
            `static const es_str ${name} = { ES_STR_IMMORTAL, ${text.length}u, ${name}_u };`]),
        '#define ES_LIT(n) ES_STR_STATIC(n)',
        '#endif',
    ];
}
