// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    codegen.ts
 * @brief   EIR -> C, against the SysCtx contract.
 *
 * @details The backend emits C rather than LLVM IR because the LLVM half is a
 *          solved problem someone else maintains, and one C output serves clang
 *          for aarch64 and emcc for wasm at once. What is NOT solved anywhere is
 *          the half above it — EIR, and this lowering.
 *
 *          Two properties are the whole point, and both are visible in the
 *          output rather than asserted about it:
 *
 *          - **Zero calls.** A generated system's only external names are the
 *            static inlines in the runtime header, so the wasm's import section
 *            is empty by construction rather than by trimming.
 *          - **Loads at constant offsets.** Every component field is
 *            `es_f32(base + ES_OFF_Comp_field)`, and the offset came from EHT.
 *            The offsets are macros so a debugger and a reader see the name.
 *
 *          Bit-for-bit agreement with node is a REQUIREMENT, not an aspiration,
 *          because the differential pixel gate compares frames. Three things
 *          here exist only for it: the Math shims (C's library disagrees with
 *          ECMAScript about `round`, `min` and `max` at zero and at ties), the
 *          storage width chosen by the shape rather than by the value, and
 *          `-ffp-contract=off` in CFLAGS — a fused multiply-add is more accurate
 *          than what JS computes, and more accurate is still different.
 */
import { engine, withAnyEngine, type EngineExactCoefficients } from './engine';
import { countedLoop, movedLocals, offsetOf, shadowLoop, stepOf } from './loops';
import { parallelLoop, parallelRows, pureFunctions, type ParallelLoop } from './parallel';
import { moduleFacts, wholeRange, type FnFacts, type Speculation } from './facts';
import { GUARD_BOUND, type Range } from './ranges';
import { STRING_DECLS, STRING_EXPORTS, refRuntime, stringRuntime } from './strings';
import { LIST_DECLS, LIST_EXPORTS, listRuntime } from './lists';
import {
    OBJECT_DECLS, objectExports, OBJECT_LIST_DECLS, OBJECT_LIST_EXPORTS, objectListRuntime, objectRuntime,
    STRING_LIST_DECLS, STRING_LIST_EXPORTS, stringListRuntime,
} from './objects';
import {
    abiHandshake, planFor,
    type AbiHandshake, type AbiLayout, type FieldOffsets, type Leaf, type SysPlan,
} from './abi';
import {
    BOOL, F64, type CallSite,
    type CompShape, type EirFn, type EirModule, type EirSystem, type EirType, type Expr, type Local,
    type ArrayElem, type BitOp, type ListOp, type LeafEnc, type StructDef, type MathFn, type Place, type Stmt, type StrOp,
} from './eir';

/**
 * Flags the generated C must be compiled with. Not advice: `-ffp-contract=off`
 * is load-bearing, and a build that omits it will disagree with the interpreter
 * in the last bit of a multiply-add and be very hard to explain.
 */
export const CFLAGS: readonly string[] = [
    '-std=c11', '-O2', '-ffp-contract=off', '-fexcess-precision=standard',
];

/**
 * What linking one of these into a wasm module takes. Load-bearing, not taste:
 * the module owns no memory and has no entry, and the memory it is handed is
 * the ENGINE's — which grows, so one declaring a smaller maximum does not run
 * slower, it fails to instantiate with a LinkError.
 */
export const WASM_LINK_FLAGS: readonly string[] = [
    '--no-entry', '-sSTANDALONE_WASM', '-sIMPORTED_MEMORY',
    '-sALLOW_MEMORY_GROWTH=1', '-sERROR_ON_UNDEFINED_SYMBOLS=1',
    // Its memory from the engine's allocator, and its runtime's state in a block its loader gives it: the
    // memory is the engine's, so the module may own no part of it (see the language runtime's es_alloc and es_state).
    '-DES_ENGINE_HEAP',
    // Where its linker would place statics and its stack, said rather than defaulted: the stack pointer starts at
    // their sum exactly when the module has no statics, which is what a build checks after linking.
    `-sGLOBAL_BASE=${1024}`, `-sSTACK_SIZE=${65536}`,
];

/** What the stack pointer of a module linked with WASM_LINK_FLAGS starts at when it holds no static of its own. */
export const WASM_EMPTY_STACK_POINTER = 1024 + 65536;

/** Import a shared engine heap without linking in a second pthread runtime. */
export const WASM_SHARED_MEMORY_FLAGS: readonly string[] = ['-matomics', '-mbulk-memory', '-Wl,--shared-memory'];

/** The odd constant the width is multiplied by before it is folded in. */
export const ADDR_MIX = '0x9e3779b97f4a7c15';

export interface CModule {
    /** `estella_abi.h` — the contract's C side, and the only thing the code calls. */
    readonly header: string;
    /**
     * `estella_offsets.h` — where each field this program touches lives, from
     * EHT. Its own header rather than part of the source, because the engine
     * side has to assert against the SAME numbers: an `offsetof` that disagrees
     * with one of these is a read of a different field.
     */
    readonly offsets: string;
    /**
     * The translation unit: module functions and systems, and NOTHING else. A
     * module that shares the engine's memory must have no data section — a
     * static of its own is written at a link-time address the engine already
     * owns, which silently overwrites whatever is there.
     */
    readonly source: string;
    /**
     * The handshake constant and the declaration table, as a second translation
     * unit. A host that links against the engine reads them out of the artifact;
     * a host that loads the wasm reads the manifest instead, and must not
     * compile this.
     */
    readonly decls: string;

    /**
     * For a host that links the module into the app (iOS): a third unit that
     * hands the declaration table and handshake to `es_aot_register_linked`
     * from a load-time constructor, or when `es_link_systems` is called.
     */
    readonly link: string;
    /** All symbols the runtime calls to identify the artifact and dispatch its systems. */
    readonly symbols: readonly string[];
    /**
     * Every string literal the code compares or stores, sorted. It holds each
     * as the engine's id, a constant; the engine has to know the text behind
     * that id before the module runs, and to refuse the module if another
     * string already has it. The manifest carries this list for that.
     */
    readonly strings: readonly string[];
    /**
     * The deferred calls the emitted systems make, for the manifest: the host
     * reads each record off its channel and makes the call this template says.
     */
    readonly calls: readonly CallSite[];
    /**
     * The handshake: what this module baked in about the ENGINE and about the
     * PROJECT, each so a loader can say which one moved.
     */
    readonly handshake: AbiHandshake;
}

// =============================================================================
// the runtime header — memory access, and the Math ECMAScript actually specifies
// =============================================================================

/** The includes and the floating-point pragma every emitted header opens with. */
const PRELUDE = `#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include <math.h>

/* A fused multiply-add is MORE accurate than the double rounding JS does, and
   more accurate is still a different number. GCC does not implement this pragma
   and warns about it, so the flag in CFLAGS is the one that has to be there. */
#if defined(__clang__)
#pragma STDC FP_CONTRACT OFF
#endif

`;

/** ES_EXPORT: what makes a symbol loadable by name on every platform. */
const EXPORT_MACRO = `/* A host that LOADS this asks the platform for a symbol by name, and on
   Windows nothing is exported from a DLL unless it says so — the module
   builds, loads, and answers null to every lookup. A wasm link names its
   exports on the command line instead, so this is inert there. */
#if defined(_WIN32)
#define ES_EXPORT __declspec(dllexport)
#elif defined(__GNUC__)
#define ES_EXPORT __attribute__((visibility("default")))
#else
#define ES_EXPORT
#endif
`;

/**
 * The language's runtime: the Math operations ECMAScript specifies exactly, each
 * written out where libm differs, and the exact trigonometry when an engine
 * supplies its coefficients. Shared by a system module and a function module.
 */
function mathRuntime(EX: EngineExactCoefficients | null): string {
    const trig = EX ? `/* ---------------------------------------------------------------------------
   Trigonometry, SPECIFIED. Math.sin is implementation-defined, so an
   interpreted build and a compiled one may both be right and disagree — which
   for a differential pixel gate is a red frame with no bug behind it.

   These are the same range reduction, the same polynomial and the same ORDER as
   sdk/src/math/exact.ts, line for line. Reordering either side is a change to
   the result, and a differential compares them bit for bit.

   The COEFFICIENTS come from that file, written in below: what is implemented
   twice here is the structure, which a differential can compare, and not
   fifteen decimals, which retyping only puts at risk.
   --------------------------------------------------------------------------- */
#define ES_PIO2_HI ${num(EX.PIO2_HI)}
#define ES_PIO2_LO ${num(EX.PIO2_LO)}
#define ES_TWO_OVER_PI ${num(EX.TWO_OVER_PI)}

static inline double es_kernel_sin(double x) {
    double z = x * x;
    double r = ${num(EX.S1)} + z * (${num(EX.S2)}
        + z * (${num(EX.S3)} + z * (${num(EX.S4)}
        + z * (${num(EX.S5)} + z * ${num(EX.S6)}))));
    return x + x * z * r;
}

static inline double es_kernel_cos(double x) {
    double z = x * x;
    double r = ${num(EX.C1)} + z * (${num(EX.C2)}
        + z * (${num(EX.C3)} + z * (${num(EX.C4)}
        + z * (${num(EX.C5)} + z * ${num(EX.C6)}))));
    return 1.0 - 0.5 * z + z * z * r;
}

/* Math.round's rule, as floor(x + 0.5) rather than es_round: the TS side
   reduces with that same expression, and the two must agree on a tie. */
static inline double es_trig_quadrant(double x, double *r) {
    double n = floor(x * ES_TWO_OVER_PI + 0.5);
    *r = (x - n * ES_PIO2_HI) - n * ES_PIO2_LO;
    double q = fmod(n, 4.0);
    if (q < 0.0) q += 4.0;
    return q;
}

static inline double es_exact_sin(double x) {
    if (!isfinite(x)) return (double)NAN;
    double r;
    double q = es_trig_quadrant(x, &r);
    if (q == 0.0) return es_kernel_sin(r);
    if (q == 1.0) return es_kernel_cos(r);
    if (q == 2.0) return -es_kernel_sin(r);
    return -es_kernel_cos(r);
}

static inline double es_exact_cos(double x) {
    if (!isfinite(x)) return (double)NAN;
    double r;
    double q = es_trig_quadrant(x, &r);
    if (q == 0.0) return es_kernel_cos(r);
    if (q == 1.0) return -es_kernel_sin(r);
    if (q == 2.0) return -es_kernel_cos(r);
    return es_kernel_sin(r);
}

` : '';
    return `/* ---------------------------------------------------------------------------
   Math. Only the operations ECMAScript specifies EXACTLY are in the subset, but
   "exactly specified" is not the same as "what libm does" — three of them
   differ, and each difference is one bit of one pixel that would take a day to
   find. So each is written out rather than forwarded.
   --------------------------------------------------------------------------- */
static inline double es_abs(double x) { return fabs(x); }
static inline double es_floor(double x) { return floor(x); }
static inline double es_ceil(double x) { return ceil(x); }
static inline double es_trunc(double x) { return trunc(x); }
static inline double es_sqrt(double x) { return sqrt(x); }

${trig}/* Math.sign returns x itself for NaN and for both zeroes, so the sign of zero
   survives — and the sign of zero is a distinct bit pattern in the image. */
static inline double es_sign(double x) {
    if (isnan(x) || x == 0.0) return x;
    return x > 0.0 ? 1.0 : -1.0;
}

/* C's round() breaks ties AWAY from zero; ECMAScript breaks them toward +Inf.
   And floor(x + 0.5) — the usual fix — is wrong for the double just below 0.5,
   where the addition itself rounds up to 1. Subtracting the floor is exact for
   every finite x, so the comparison sees the true fraction. */
static inline double es_round(double x) {
    if (!isfinite(x) || x == 0.0) return x;
    double f = floor(x);
    double r = (x - f) < 0.5 ? f : f + 1.0;
    /* Math.round(-0.2) is -0, and -0 is not the same bytes as +0. */
    return (r == 0.0 && x < 0.0) ? -0.0 : r;
}

/* fmin/fmax return the non-NaN operand and are free to pick either zero;
   Math.min/max propagate NaN and distinguish -0 from +0. */
static inline double es_min(double a, double b) {
    if (isnan(a) || isnan(b)) return (double)NAN;
    if (a == b) return signbit(a) ? a : b;
    return a < b ? a : b;
}
static inline double es_max(double a, double b) {
    if (isnan(a) || isnan(b)) return (double)NAN;
    if (a == b) return signbit(a) ? b : a;
    return a > b ? a : b;
}

/* JS % on doubles is the truncated remainder, which is fmod. Two whole numbers
   within 2^53 take the integer remainder, the same number, with fmod's -0 for
   a negative dividend divided exactly; fmod is a library call. */
static inline double es_rem(double a, double b) {
    if (a >= -9007199254740992.0 && a <= 9007199254740992.0 && b >= -9007199254740992.0 && b <= 9007199254740992.0
        && b != 0.0 && (double)(int64_t)a == a && (double)(int64_t)b == b) {
        int64_t r = (int64_t)a % (int64_t)b;
        return r == 0 && (a < 0.0 || signbit(a)) ? -0.0 : (double)r;
    }
    return fmod(a, b);
}

/* ---------------------------------------------------------------------------
   Integers. JS has none: \`a | b\` takes each operand through ToInt32 —
   truncate, wrap modulo 2^32, NaN and the infinities to 0 — and gives back a
   number. C's casts are undefined outside the range, and a signed shift or a
   signed overflow is too, so each step is done on uint32_t, where wrapping is
   the definition, and turned signed by arithmetic rather than by a cast.
   --------------------------------------------------------------------------- */
static inline uint32_t es_u32(double x) {
    if (x >= 0.0 && x < 4294967296.0) return (uint32_t)x;
    if (!isfinite(x)) return 0u;
    double m = fmod(trunc(x), 4294967296.0);
    if (m < 0.0) m += 4294967296.0;
    return (uint32_t)m;
}
static inline double es_signed(uint32_t u) {
    return u < 0x80000000u ? (double)u : (double)u - 4294967296.0;
}
static inline double es_or(double a, double b) { return es_signed(es_u32(a) | es_u32(b)); }
static inline double es_and(double a, double b) { return es_signed(es_u32(a) & es_u32(b)); }
static inline double es_xor(double a, double b) { return es_signed(es_u32(a) ^ es_u32(b)); }
static inline double es_shl(double a, double b) { return es_signed(es_u32(a) << (es_u32(b) & 31u)); }
static inline double es_shr(double a, double b) { return (double)(es_u32(a) >> (es_u32(b) & 31u)); }
/* An arithmetic shift, without shifting a negative int: the sign bits it
   brings in are written by hand. */
static inline double es_sar(double a, double b) {
    uint32_t u = es_u32(a), s = es_u32(b) & 31u;
    uint32_t r = u >> s;
    if ((u & 0x80000000u) && s) r |= ~(0xffffffffu >> s);
    return es_signed(r);
}
static inline double es_imul(double a, double b) { return es_signed(es_u32(a) * es_u32(b)); }
static inline double es_clz32(double x) {
    uint32_t u = es_u32(x);
    double n = 0.0;
    if (u == 0u) return 32.0;
    while (!(u & 0x80000000u)) { u <<= 1; n += 1.0; }
    return n;
}
/* Annex F makes a double too large for a float an infinity, as JS does. */
static inline double es_fround(double x) { return (double)(float)x; }

/* ---------------------------------------------------------------------------
   Typed arrays. An index names an element only when it is a whole number in
   [0, length) — -0 included, as JS's property key "0"; any other reads
   undefined, which is NaN in arithmetic, and writes nothing. A store converts
   as the constructor does: ToInt32 and wrap for the integer arrays, nearest
   float, or ToUint8Clamp's round-half-to-even.
   --------------------------------------------------------------------------- */
/* The whole-number test is a round trip through uint32_t, defined once the
   range test has passed: trunc() is a library call on baseline x86-64. */
static inline int es_at(double i, uint32_t n) {
    uint32_t k;
    if (!(i >= 0.0 && i < 4294967296.0)) return 0;
    k = (uint32_t)i;
    return k < n && (double)k == i;
}
/* A shadow: an index local as an int64, while it is a whole number within
   2^53, where the int64 and the double are the same number; ES_FAR otherwise. */
#define ES_FAR INT64_MIN
static inline int64_t es_shadow(double x) {
    return (x >= -9007199254740992.0 && x <= 9007199254740992.0 && (double)(int64_t)x == x) ? (int64_t)x : ES_FAR;
}
/* A parallel loop runs its passes on several threads when it has this many,
   or this many with a loop inside each; a build may set either. */
#ifndef ES_PARALLEL_MIN
#define ES_PARALLEL_MIN 4096
#endif
#ifndef ES_PARALLEL_MIN_NESTED
#define ES_PARALLEL_MIN_NESTED 16
#endif
/* Two arrays that share no byte: compared as integers, which unrelated pointers may be. */
static inline int es_disjoint(const void *a, size_t an, const void *b, size_t bn) {
    uintptr_t p = (uintptr_t)a, q = (uintptr_t)b;
    return p + an <= q || q + bn <= p;
}
/* A length as an int64: through a function, so comparing it with a constant
   it cannot equal (a.length === -1) is no -Wtype-limits warning but false. */
static inline int64_t es_len64(uint32_t n) { return (int64_t)n; }
/* A whole number as a double, through a function: GCC 16 folds 0.0 - (double)i to -(double)i, which is
   -0 where JS (and the C standard) give +0 for i == 0. A call it does not see through as one expression. */
static inline double es_i2d(int64_t i) { return (double)i; }
/* A speculated local's guard: a whole number within 2^52, never NaN or -0. */
static inline int es_guard_whole(double x) {
    return x >= -4503599627370496.0 && x <= 4503599627370496.0 && (double)(int64_t)x == x && !(x == 0.0 && signbit(x));
}
/* A counted loop's entry test: the counter is a whole number an index can be. */
static inline int es_isidx(double i) { return i >= 0.0 && i < 4294967296.0 && (double)(uint32_t)i == i; }
/* es_ld/es_st test each access; es_lx/es_sx are the accesses a counted loop
   proved inside the array before it began (loops.ts). */
#define ES_ARRAY(T, ELEM, STORE, ZERO) \\
    static inline double es_ld_##ELEM(const T *p, uint32_t n, double i) { \\
        return es_at(i, n) ? (double)p[(uint32_t)i] : (double)NAN; } \\
    static inline void es_st_##ELEM(T *p, uint32_t n, double i, double v) { \\
        if (es_at(i, n)) p[(uint32_t)i] = STORE; } \\
    static inline double es_lx_##ELEM(const T *p, int64_t k) { return (double)p[k]; } \\
    static inline void es_sx_##ELEM(T *p, int64_t k, double v) { p[k] = STORE; } \\
    static inline double es_ldk_##ELEM(const T *p, uint32_t n, int64_t k) { \\
        return (uint64_t)k < n ? (double)p[k] : (double)NAN; } \\
    static inline void es_stk_##ELEM(T *p, uint32_t n, int64_t k, double v) { \\
        if ((uint64_t)k < n) p[k] = STORE; } \\
    static inline T es_raw_##ELEM(const T *p, uint32_t n, double i) { return es_at(i, n) ? p[(uint32_t)i] : ZERO; } \\
    static inline T es_rawk_##ELEM(const T *p, uint32_t n, int64_t k) { return (uint64_t)k < n ? p[k] : ZERO; } \\
    static inline void es_wraw_##ELEM(T *p, uint32_t n, double i, T v) { if (es_at(i, n)) p[(uint32_t)i] = v; } \\
    static inline void es_wrawk_##ELEM(T *p, uint32_t n, int64_t k, T v) { if ((uint64_t)k < n) p[k] = v; }
static inline uint8_t es_clamp8(double v) {
    double f;
    if (!(v > 0.0)) return 0u;
    if (v >= 255.0) return 255u;
    f = floor(v);
    if (f + 0.5 < v) return (uint8_t)(f + 1.0);
    if (v < f + 0.5) return (uint8_t)f;
    return (uint8_t)(fmod(f, 2.0) == 0.0 ? f : f + 1.0);
}
/* The signed stores write the same bits the unsigned conversion makes; C's
   own conversion to a narrower signed type is implementation-defined. */
static inline int32_t es_i32_bits(uint32_t u) { int32_t r; memcpy(&r, &u, 4); return r; }
/* ToInt32 for the store to an Int32Array: one test for the values it holds. */
static inline int32_t es_to_i32(double v) {
    if (v >= -2147483648.0 && v < 2147483648.0) return (int32_t)v;
    return es_i32_bits(es_u32(v));
}
static inline int16_t es_i16_bits(uint32_t u) { uint16_t h = (uint16_t)u; int16_t r; memcpy(&r, &h, 2); return r; }
static inline int8_t es_i8_bits(uint32_t u) { uint8_t h = (uint8_t)u; int8_t r; memcpy(&r, &h, 1); return r; }
/* ZERO is what the store would make of the NaN an outside read gives. */
ES_ARRAY(double, f64, v, (double)NAN)
ES_ARRAY(float, f32, (float)v, (float)NAN)
ES_ARRAY(int32_t, i32, es_to_i32(v), 0)
ES_ARRAY(uint32_t, u32, es_u32(v), 0u)
ES_ARRAY(int16_t, i16, es_i16_bits(es_u32(v)), 0)
ES_ARRAY(uint16_t, u16, (uint16_t)es_u32(v), 0u)
ES_ARRAY(int8_t, i8, es_i8_bits(es_u32(v)), 0)
ES_ARRAY(uint8_t, u8, (uint8_t)es_u32(v), 0u)
ES_ARRAY(uint8_t, u8c, es_clamp8(v), 0u)
`;
}

/**
 * Everything the generated code is allowed to reach. All of it is `static
 * inline`, so the object file has no undefined symbol and the wasm has no
 * import — there was never anything to import.
 *
 * A function rather than a constant: the struct sizes and the trig polynomial
 * are the engine's, and exist only once one is installed.
 */
export function runtimeHeader(): string {
    const { CMD_WORDS, QUERYROWS_WORDS, SYSCTX_WORDS, EVENT_OUT_WORDS, CMD_DESPAWN, CMD_REMOVE } = engine().abi;
    const EX = engine().exact.coefficients;
    return `/* GENERATED by @estella/compiler — do not edit. */
/* The Estella ABI, C side. */
#ifndef ESTELLA_ABI_H
#define ESTELLA_ABI_H

${PRELUDE}/* An address is a POINTER, and on wasm32 a pointer IS a 32-bit offset into
   linear memory — which is why one emitted source serves both back ends. The
   OFFSETS below are the contract; the address width is the machine, and it is
   mixed into the handshake so a 32-bit artifact cannot load into a 64-bit host.

   ES_ADDR_BASE is the other model: a host that owns one block and addresses it
   by offset. A wasm2c deployment is one, and so is the differential
   harness. Same structs, same offsets, one word wider or narrower. */
#if defined(ES_ADDR_BASE)
typedef uint32_t es_addr_t;
extern unsigned char *es_memory;
#define ES_PTR(a) (es_memory + (a))
#else
typedef uintptr_t es_addr_t;
#define ES_PTR(a) ((unsigned char *)(a))
#endif

${EXPORT_MACRO}
/* The packed rows the host materialised: for each row, the entity and
   then one base address per component the query named, in that order. */
typedef struct EsQueryRows {
    es_addr_t rows;
    es_addr_t count;
} EsQueryRows;

/* A command: four u32, sixteen bytes, at every address width. */
typedef struct EsCmd {
    uint32_t kind;
    uint32_t a;
    uint32_t b;
    uint32_t c;
} EsCmd;

#define ES_CMD_DESPAWN ${CMD_DESPAWN}u
#define ES_CMD_REMOVE  ${CMD_REMOVE}u

/* A host's parallel-for: body(job, lo, hi) over ranges covering [0, count),
   each range once, all of them done before it returns, in any order and on
   any threads. A system hands it a row loop whose rows are independent. */
typedef void (*es_row_body)(void *job, uint32_t lo, uint32_t hi);
typedef void (*es_parallel_fn)(void *job, uint32_t count, es_row_body body);

/* A row loop goes to the host's parallel-for at this many rows; a build may set it. */
#ifndef ES_PARALLEL_MIN_ROWS
#define ES_PARALLEL_MIN_ROWS 1024
#endif
/* A call, not an expression: a build that sets the minimum to 0 would have
   the compiler warn that an unsigned count is always at least it. */
static inline int es_rows_enough(uint32_t n, uint32_t min) { return n >= min; }

/* ${SYSCTX_WORDS} addresses, and a number that needs a reason to grow. */
typedef struct EsSysCtx {
    es_addr_t queries;
    es_addr_t resources;
    es_addr_t cmdBuf;
    es_addr_t cmdCap;
    es_addr_t cmdCount;
    es_addr_t events;
    /* An es_parallel_fn, or 0: a host with no threads to lend, and every one
       addressing its memory by offset, runs each loop as written. */
    es_addr_t parallel;
} EsSysCtx;

/* What a host needs in order to CALL a system without glue written by hand.
   The compiler knows a system's queries and resources -- that is what _params
   is -- so it says so here rather than leaving each host to be told twice. */
/* Where a system APPENDS events: f64 records, because a payload is fields and
   not four words. A record is [writer slot, ...fields], and how long one is
   comes from the manifest — the host declared it.

   Its own queue rather than a wider EsCmd: fixed-width records and
   variable-width ones cannot share a buffer without stride guesswork.

   ${EVENT_OUT_WORDS} addresses. A host lays this block out from that same
   number, so a field appended here without it is a header one side walks past. */
typedef struct EsEventOut {
    es_addr_t buf;      /* double * */
    es_addr_t cap;      /* capacity, in doubles */
    es_addr_t count;    /* address of the used-doubles word */
} EsEventOut;

typedef struct EsQueryDecl {
    const char *const *comps;   /* component names, in the order the query names them */
    const unsigned char *mut;   /* 1 where the system may write that component */
    uint32_t count;
} EsQueryDecl;

typedef struct EsSystemDecl {
    const char *name;
    void (*fn)(es_addr_t);
    const EsQueryDecl *queries;
    const char *const *resources;
    /* 1 where the system declared ResMut: a host that MIRRORS a resource into
       the block has to write that block back, or the write is dropped. */
    const unsigned char *resourcesMut;
    uint32_t queryCount;
    uint32_t resourceCount;
} EsSystemDecl;

/* The C and TS sides of these structs have ONE author, and a side that drifts
   from it must fail to compile. The numbers below are written by that author
   (sdk/src/ecs/aot/abiDigest.ts, through compiler/src/abi.ts) into this file;
   these four declarations are how C says no if a struct above ever stops
   matching them. Every struct a host addresses by word owes one: EsEventOut
   went without for as long as it existed, and a fourth field would have been
   read as the next struct by whichever side had not been told. */
typedef char es_check_sysctx[sizeof(EsSysCtx) == ${SYSCTX_WORDS} * sizeof(es_addr_t) ? 1 : -1];
typedef char es_check_rows[sizeof(EsQueryRows) == ${QUERYROWS_WORDS} * sizeof(es_addr_t) ? 1 : -1];
typedef char es_check_cmd[sizeof(EsCmd) == ${CMD_WORDS} * 4 ? 1 : -1];
typedef char es_check_eventout[sizeof(EsEventOut) == ${EVENT_OUT_WORDS} * sizeof(es_addr_t) ? 1 : -1];

/* memcpy, not a cast through a typed pointer: a component base is whatever the
   host handed over, and a wider load through an under-aligned pointer is
   undefined even where the hardware would have allowed it. */
static inline double es_f32(const unsigned char *p) { float v; memcpy(&v, p, 4); return (double)v; }
static inline void es_set_f32(unsigned char *p, double v) { float f = (float)v; memcpy(p, &f, 4); }
static inline double es_f64(const unsigned char *p) { double v; memcpy(&v, p, 8); return v; }
static inline void es_set_f64(unsigned char *p, double v) { memcpy(p, &v, 8); }

/* Math.random: mulberry32, the engine's own (EngineRandom). The state is a
   signed 32-bit integer held in an f64 slot of a host resource; every step is
   the same 32-bit arithmetic the engine's TypeScript does with Math.imul. */
static inline double es_random(unsigned char *state) {
    uint32_t s = (uint32_t)(int32_t)es_f64(state) + 0x6d2b79f5u;
    uint32_t t;
    es_set_f64(state, (double)(int32_t)s);
    t = (s ^ (s >> 15)) * (s | 1u);
    t ^= t + (t ^ (t >> 7)) * (t | 61u);
    return (double)(t ^ (t >> 14)) / 4294967296.0;
}

/* A bool in the C++ structs is ONE byte. Reading it as a float would read three
   bytes of whatever follows it, which is a value rather than an error. */
static inline int es_bool(const unsigned char *p) { return *p != 0; }
/* One question of a service, as the host mirrored it: a byte and a mask. */
static inline int es_bit(const unsigned char *p, unsigned bit) { return (*p >> bit) & 1u; }
static inline void es_set_bool(unsigned char *p, int v) { *p = (unsigned char)(v ? 1 : 0); }

${mathRuntime(EX)}
#endif /* ESTELLA_ABI_H */
`;
}

// =============================================================================
// naming and types
// =============================================================================

/** A C identifier from an EIR name. The id keeps distinct locals distinct even
 *  after the inliner has minted two temporaries from the same parameter. */
function cName(l: Local): string {
    return `${l.name.replace(/[^A-Za-z0-9_]/g, '_')}_${l.id}`;
}

function cFn(name: string): string {
    return `es_fn_${name.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

export function cSymbol(system: string): string {
    return `es_sys_${system.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

function offsetMacro(owner: string, path: readonly string[]): string {
    return `ES_OFF_${owner}_${path.join('_')}`.replace(/[^A-Za-z0-9_]/g, '_');
}

/** `double x` but `unsigned char *x` — the star binds to the name, not the type. */
function decl(type: string, name: string): string {
    return type.endsWith('*') ? `${type}${name}` : `${type} ${name}`;
}

/** The C element type of each typed array. */
const ARRAY_C: Record<ArrayElem, string> = {
    f64: 'double', f32: 'float', i32: 'int32_t', u32: 'uint32_t', i16: 'int16_t', u16: 'uint16_t',
    i8: 'int8_t', u8: 'uint8_t', u8c: 'uint8_t',
};

/** A parameter's C declaration: an array is its address and its length. */
function paramDecl(p: Local): string {
    return p.type.k === 'array'
        ? `${decl(cType(p.type), cName(p))}, uint32_t ${cName(p)}_len`
        : decl(cType(p.type), cName(p));
}

function cType(t: EirType): string {
    switch (t.k) {
        case 'f64': return 'double';
        // The engine's id for the string: a whole number in the f64 slot.
        case 'str': return 'double';
        case 'bool': return 'int';
        case 'entity': return 'uint32_t';
        // A component or resource base: the byte address the host handed over,
        // which every field access adds a constant EHT offset to.
        case 'comp': case 'res': return 'unsigned char *';
        case 'array': return `${ARRAY_C[t.elem]} *`;
        case 'struct': case 'obj': return `${structC(t.name)} *`;
        case 'void': return 'void';
        case 'string': return 'es_str *';
        case 'list': return t.elem.k === 'obj' ? 'es_olist *' : t.elem.k === 'string' ? 'es_slist *' : 'es_list *';
        default: throw new Error(`codegen: a ${t.k} is not a C value`);
    }
}

/** How a value is held, so a coercion is a lookup rather than a case tree. A
 *  base address is in the list only to be rejected: it is never an operand. */
type Repr = 'double' | 'int' | 'uint32_t' | 'address';

function repr(t: EirType): Repr {
    return t.k === 'comp' || t.k === 'res' || t.k === 'array' || t.k === 'struct' || t.k === 'string' || t.k === 'list' || t.k === 'obj'
        ? 'address' : (cType(t) as Repr);
}

/** The string operations on a receiver, `s.length`, `s.slice(…)`: of undefined each throws. */
const RECEIVES: ReadonlySet<StrOp> = new Set<StrOp>(['length', 'charCodeAt', 'charAt', 'slice', 'substring', 'indexOf', 'lastIndexOf',
    'includes', 'startsWith', 'endsWith']);

/** The array operations that change the array they are given. */
const MUTATES: ReadonlySet<ListOp> = new Set<ListOp>(['set', 'setLength', 'push', 'pop', 'fill']);

/** A value C counts by reference: a string, an array, an object held by reference. */
function isRef(t: EirType): boolean {
    return t.k === 'string' || t.k === 'list' || t.k === 'obj';
}
/** What raises, lowers and lowers-if-made a counted value of type `t`. */
function refFns(t: EirType): { retain: string; release: string; made: string } {
    if (t.k === 'obj') return { retain: `(${cType(t)})es_obj_retain`, release: 'es_obj_release', made: 'es_obj_release_made' };
    if (t.k === 'list' && t.elem.k === 'obj') return { retain: 'es_olist_retain', release: 'es_olist_release', made: 'es_olist_release_made' };
    if (t.k === 'list' && t.elem.k === 'string') return { retain: 'es_slist_retain', release: 'es_slist_release', made: 'es_slist_release_made' };
    return t.k === 'list'
        ? { retain: 'es_list_retain', release: 'es_list_release', made: 'es_list_release_made' }
        : { retain: 'es_retain', release: 'es_release', made: 'es_release_made' };
}

/** The array operations an array of objects has under its own name. */
function listFn(list: EirType, op: string): string {
    return `${list.k === 'list' && list.elem.k === 'obj' ? 'es_olist' : list.k === 'list' && list.elem.k === 'string' ? 'es_slist' : 'es_list'}_${op}`;
}

/** The C type of an object shape; a local or parameter holds a pointer to one. */
function structC(name: string): string {
    return `es_s_${name}`;
}

/** C's keywords, which a field may not be named in C: it gets a trailing underscore. */
const C_KEYWORDS = new Set([
    'auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do', 'double', 'else', 'enum', 'extern',
    'float', 'for', 'goto', 'if', 'inline', 'int', 'long', 'register', 'restrict', 'return', 'short', 'signed',
    'sizeof', 'static', 'struct', 'switch', 'typedef', 'union', 'unsigned', 'void', 'volatile', 'while',
    '_Bool', '_Complex', '_Imaginary', '_Alignas', '_Alignof', '_Atomic', '_Generic', '_Noreturn',
    '_Static_assert', '_Thread_local', 'bool', 'true', 'false', 'NULL',
]);

function cField(name: string): string {
    const safe = name.replace(/[^A-Za-z0-9_]/g, '_');
    return C_KEYWORDS.has(safe) || /^[0-9]/.test(safe) ? `${safe}_` : safe;
}

/** `typedef struct es_s_Vec { double x; ... } es_s_Vec;` for each shape, one a field holds before it. */
function structTypedefs(defs: readonly StructDef[]): string[] {
    const byName = new Map(defs.map((d) => [d.name, d]));
    const done = new Set<string>();
    const out: string[] = [];
    const emit = (d: StructDef): void => {
        if (done.has(d.name)) return;
        done.add(d.name);
        for (const [, t] of d.fields) if (t.k === 'struct') emit(byName.get(t.name)!);
        if (d.boxed) {
            // Counted, each field eight bytes: a caller outside C finds a field by its place alone. An array
            // or object a field holds is counted by it, and let go of when it is.
            const T = structC(d.name);
            const field = (t: EirType): string => (t.k === 'bool' ? 'int64_t' : t.k === 'f64' ? 'double' : cType(t));
            const fields = d.fields.map(([n, t]) => `    ${field(t)} ${cField(n)}${isRef(t) ? ' __attribute__((aligned(8)))' : ''};`);
            const params = d.fields.map(([n, t], k) => `${t.k === 'bool' ? 'int' : field(t)} es_f${k}_${cField(n)}`);
            const refs = d.fields.filter(([, t]) => isRef(t));
            const drop = refs.length > 0 ? `es_drop_${d.name}` : 'NULL';
            out.push(`struct ${T} {`, '    es_obj es_hdr;', ...fields, '};');
            if (refs.length > 0) {
                out.push(`static void es_drop_${d.name}(void *es_p) {`, `    ${T} *es_o = (${T} *)es_p;`,
                    ...refs.map(([n, t]) => `    ${refFns(t).release}(es_o->${cField(n)});`), '}');
            }
            out.push(`ES_ALLOC_FN ${T} *es_new_${d.name}(${params.join(', ') || 'void'}) {`,
                `    ${T} *es_o = (${T} *)es_obj_alloc(sizeof(${T}), ${drop});`,
                ...d.fields.map(([n, t], k) => `    es_o->${cField(n)} = ${isRef(t) ? `${refFns(t).retain}(es_f${k}_${cField(n)})` : `es_f${k}_${cField(n)}`};`),
                '    return es_o;', '}', '');
            return;
        }
        const fields = d.fields.map(([n, t]) => `    ${t.k === 'struct' ? structC(t.name) : cType(t)} ${cField(n)};`);
        out.push(`typedef struct ${structC(d.name)} {`, ...fields, `} ${structC(d.name)};`, '');
    };
    // Every shape held by reference named first: one may hold another, either way round.
    const named = defs.filter((d) => d.boxed).map((d) => `typedef struct ${structC(d.name)} ${structC(d.name)};`);
    defs.forEach(emit);
    return named.length > 0 ? [...named, '', ...out] : out;
}

/** Convert `text` from one EIR type's representation to another's. */
function coerce(text: string, from: EirType, to: EirType): string {
    const a = repr(from);
    const b = repr(to);
    if (a === b) return text;
    if (a === 'address' || b === 'address') {
        throw new Error('codegen: a component base is an address, not a value to convert');
    }
    if (b === 'double') return `es_i2d(${text})`;
    if (b === 'int') return a === 'double' ? `((${text}) != 0.0)` : `((${text}) != 0u)`;
    return `((uint32_t)(${text}))`;
}

/**
 * A double literal C parses back to the same bits. Two traps: an integer-valued
 * constant printed bare makes `(5 / 3)` INTEGER division in C, and `-0`
 * stringifies as "0" in JS while being a different bit pattern in the image.
 */
function num(v: number): string {
    if (Number.isNaN(v)) return '((double)NAN)';
    if (!Number.isFinite(v)) return v > 0 ? '((double)INFINITY)' : '(-(double)INFINITY)';
    if (Object.is(v, -0)) return '(-0.0)';
    // toString gives the shortest decimal that round-trips, and strtod is
    // correctly rounded, so the bits survive the trip through the source file.
    const s = v.toString();
    return /[.eE]/.test(s) ? s : `${s}.0`;
}

/**
 * One accessor per encoding the subset admits. The integer three are absent
 * because the frontend refuses those leaves; if one reaches here it is a
 * compiler bug, and an undefined index says so louder than a wrong load.
 */
const LOAD: Partial<Record<LeafEnc, string>> = { f32: 'es_f32', f64: 'es_f64', bool8: 'es_bool' };
const STORE: Partial<Record<LeafEnc, string>> = {
    f32: 'es_set_f32', f64: 'es_set_f64', bool8: 'es_set_bool',
};

/** The integer operators, each a helper of the math runtime (`mathRuntime`). */
const BIT_C: Record<BitOp, string> = {
    '|': 'es_or', '&': 'es_and', '^': 'es_xor', '<<': 'es_shl', '>>': 'es_sar', '>>>': 'es_shr',
};

const MATH_C: Record<MathFn, string> = {
    abs: 'es_abs', floor: 'es_floor', ceil: 'es_ceil', round: 'es_round',
    trunc: 'es_trunc', sqrt: 'es_sqrt', sign: 'es_sign', min: 'es_min', max: 'es_max',
    sin: 'es_exact_sin', cos: 'es_exact_cos',
    imul: 'es_imul', clz32: 'es_clz32', fround: 'es_fround',
};

// =============================================================================
// which locals are read — so the output has no variable the compiler warns about
// =============================================================================

function readsOf(stmts: readonly Stmt[], out: Set<number>): void {
    const place = (p: Place): void => {
        if (p.p === 'local') { out.add(p.id); return; }
        place(p.base);
    };
    const expr = (e: Expr): void => {
        switch (e.e) {
            case 'const': case 'str': break;
            case 'read': place(e.place); break;
            case 'neg': case 'not': expr(e.v); break;
            case 'bin': case 'logic': expr(e.l); expr(e.r); break;
            case 'select': expr(e.cond); expr(e.then); expr(e.otherwise); break;
            // The receiver IS read: the bit is at an offset from its base.
            case 'svc': place(e.base); break;
            case 'call': case 'strop': case 'lop': case 'oop': for (const a of e.args) expr(a); break;
            case 'index': place(e.arr); expr(e.index); break;
            case 'len': place(e.arr); break;
            case 'object': for (const [, v] of e.fields) expr(v); break;
        }
    };
    for (const s of stmts) {
        switch (s.s) {
            case 'let': expr(s.value); break;
            case 'store': place(s.arr); expr(s.index); expr(s.value); break;
            case 'do': expr(s.value); break;
            case 'random': place(s.state); break;
            case 'return': if (s.value) expr(s.value); break;
            case 'continue': case 'break': break;
            // A field target READS its base to compute the address; a local
            // target does not, which is exactly the distinction that decides
            // whether a bound row local is dead.
            case 'assign':
                if (s.target.p === 'field') place(s.target.base);
                expr(s.value);
                break;
            case 'emit': place(s.channel); for (const a of s.args) expr(a); break;
            case 'if': expr(s.cond); readsOf(s.then, out); readsOf(s.otherwise, out); break;
            case 'rowLoop': place(s.query); readsOf(s.body, out); break;
            case 'while': expr(s.cond); readsOf(s.body, out); break;
        }
    }
}

/** Locals a rowLoop binds; they are declared per iteration, not per function. */
function loopBound(stmts: readonly Stmt[], out: Set<number>): void {
    for (const s of stmts) {
        if (s.s === 'rowLoop') {
            if (s.entity !== null) out.add(s.entity);
            for (const b of s.binds) out.add(b);
            loopBound(s.body, out);
        } else if (s.s === 'if') {
            loopBound(s.then, out);
            loopBound(s.otherwise, out);
        } else if (s.s === 'while') {
            loopBound(s.body, out);
        }
    }
}

function hasEmit(stmts: readonly Stmt[], only?: (s: Extract<Stmt, { s: 'emit' }>) => boolean): boolean {
    return stmts.some((s) => (s.s === 'emit' && (!only || only(s)))
        || ((s.s === 'rowLoop' || s.s === 'while') && hasEmit(s.body, only))
        || (s.s === 'if' && (hasEmit(s.then, only) || hasEmit(s.otherwise, only))));
}

function zeroOf(t: EirType): string {
    if (t.k === 'string') return 'ES_STR_EMPTY';
    if (t.k === 'list') return 'NULL';
    switch (repr(t)) {
        case 'double': return '0.0';
        case 'int': return '0';
        case 'address': return '0';
        default: return '0u';
    }
}

// =============================================================================
// the emitter
// =============================================================================

class Emitter {
    private readonly lines: string[] = [];
    private readonly byId = new Map<number, Local>();
    private readonly owners = new Map<number, string>();
    private depth = 0;
    /** The counted loops whose fast copy is being emitted, innermost last. */
    private readonly fast: {
        readonly v: number;
        /** The index the frame's accesses use: a uint32_t beside the counter, or an int64 counter itself. */
        readonly k: string;
        /** Set when `k` is the counter (an int64 local, or a parallel loop's own), which its step moves. */
        readonly own: boolean;
        readonly arrays: ReadonlySet<number>;
    }[] = [];
    /** Numbers the per-loop index names, so two loops never declare one twice. */
    private counters = 0;
    /** Emitting the body of a parallel loop, or the serial loop beside it: no loop in it is made parallel. */
    private inParallel = false;
    /** The current statement's own strings and arrays, each with what releases it when it is done. */
    private temps: [string, string][] = [];
    /** What the current statement declares before its first line: those strings, and the values it holds in order. */
    private decls: string[] = [];
    /** The module function's string and array locals, released before it returns. */
    private refLocals: readonly Local[] = [];
    /** The module's functions that may throw: a call to one is followed by a test of es_thrown. */
    throwers: ReadonlySet<string> = new Set();
    /** The module holds arrays of strings: a string may be undefined, and a method of it throws. */
    undefStrings = false;
    /** The module's object shapes, by name. */
    structDefs: ReadonlyMap<string, StructDef> = new Map();
    /** Where a throw in the current lines goes: their handler, which releases their temps; named when first used. */
    private throwLabel: string | null = null;
    /** Every temp the current lines made, released or not: what their handler releases. */
    private scopeTemps: [string, string][] = [];
    private scopes = 0;
    /** String literals by text, as the statics the module defines: shared across its functions. */
    literals: Map<string, string> = new Map();
    /** Emitting a system: the row-loop bodies outlined for a parallel-for, written before it. */
    private outlined: string[] | null = null;
    private sysTag = '';
    /** The module's functions that write nothing a caller sees (parallel.ts). */
    pure: ReadonlySet<string> = new Set();
    /** The shadow loops whose fast copy is being emitted: local -> its int64 shadow. */
    private readonly shadows: Map<number, string>[] = [];
    /** Per shadow loop, the shadows that hold their local's value outright while its fast copy runs. */
    private readonly shadowWriters: Set<string>[] = [];
    /** Locals held as an array element's own type (loops.ts movedLocals). */
    private moved = new Map<number, string>();
    /** The facts the copy being emitted reads: the plain copy's, or the fast copy's (its speculation). */
    private view: { range(e: Expr): Range | null; readonly intLocals: ReadonlySet<number>; readonly insideIndex: ReadonlySet<Expr> } | null = null;
    /** Emitting the fast copy: its speculation, and where each guarded write goes on when its guard fails. */
    private spec: Speculation | null = null;
    private readonly deopts = new Map<Stmt, string>();
    /** Where a failed guard whose value is already exact lands: just after its statement in the plain copy. */
    private readonly deoptsAfter = new Map<Stmt, string>();
    /** Emitting the plain copy behind a fast one: the guarded writes a fast copy jumps to, each labelled. */
    private landings: ReadonlyMap<Stmt, string> | null = null;
    private landingsAfter: ReadonlyMap<Stmt, string> | null = null;

    /** A local held as an int64: every value it holds is a whole number within 2^53. */
    private intLocal(id: number): boolean {
        return !!this.view?.intLocals.has(id) && !this.moved.has(id);
    }

    /** A local's C name: a speculated one has an int64 of its own in the fast copy. */
    private lname(id: number): string {
        const l = this.local(id);
        return this.spec?.speculated.has(id) && this.intLocal(id) ? `${cName(l)}_s` : cName(l);
    }

    /**
     * `e` as an int64 expression, or null. Whole-number constants, int64 locals,
     * and + - * of those whose result the analysis keeps a whole number within
     * 2^53, never -0: there the int64 and the double are the same number.
     */
    private intExpr(e: Expr): string | null {
        if (e.e === 'const') {
            const v = e.value;
            return typeof v === 'number' && Number.isInteger(v) && Math.abs(v) <= 2 ** 53 && !Object.is(v, -0) ? `${v}LL` : null;
        }
        if (e.e === 'read') return e.place.p === 'local' && this.intLocal(e.place.id) ? this.lname(e.place.id) : null;
        if (e.e === 'len') return `es_len64(${this.arrayOf(e.arr).name}_len)`;
        const r = this.view?.range(e);
        if (!r || !wholeRange(r)) return null;
        if (e.e === 'neg') {
            const v = this.intExpr(e.v);
            return v ? `(-${v})` : null;
        }
        if (e.e === 'bin' && (e.op === '+' || e.op === '-' || e.op === '*')) {
            // A product's range may be one a guard assumed: its factors must bound it.
            if (e.op === '*') {
                const small = (x: Expr): boolean => {
                    const xr = this.view?.range(x);
                    return !!xr && xr.lo >= -(2 ** 26) && xr.hi <= 2 ** 26;
                };
                if (!small(e.l) || !small(e.r)) return null;
            }
            const l = this.intExpr(e.l);
            const rr = l ? this.intExpr(e.r) : null;
            return l && rr ? `(${l} ${e.op} ${rr})` : null;
        }
        return null;
    }

    /** A literal's static object. */
    private lit(value: string): string {
        if (value === '') return 'ES_STR_EMPTY';
        let name = this.literals.get(value);
        if (!name) { name = `es_lit${this.literals.size}`; this.literals.set(value, name); }
        return `ES_LIT(${name})`;
    }

    /**
     * A string the current statement made, held until it is done. Made where
     * it stands, so it is made only when JS would make it (not in a branch
     * not taken) and in JS's order; NULL until then, and released if made.
     */
    private tempOwned(owned: string, type: EirType): string {
        const t = `es_s${this.counters++}`;
        this.decls.push(`${cType(type)}${t} = NULL;`);
        this.temps.push([t, refFns(type).made]);
        this.scopeTemps.push([t, refFns(type).made]);
        return `(${t} = ${owned})`;
    }

    /** Where a throw goes from here: the current lines' handler. */
    private throwTo(): string {
        // Outside any statement's lines nothing is made to let go of.
        if (this.scopes === 0) return 'es_unwind';
        if (!this.throwLabel) this.throwLabel = `es_throw${this.counters++}`;
        return this.throwLabel;
    }

    /** `o`, an object of type `t`, tested first: undefined throws (`kind` 1 a read, 2 a write of `field`). */
    private defined(o: string, t: EirType, kind: 1 | 2, field: string): string {
        const v = `es_o${this.counters++}`;
        return `({ ${cType(t)}${v} = ${o}; if ((void *)${v} == (void *)ES_UNDEF) { es_throw(${kind}, ${JSON.stringify(field)}); goto ${this.throwTo()}; } ${v}; })`;
    }

    /** A call `c` to a function of the module: one that may throw is followed by the test, and leaves when it threw. */
    private thrown(c: string, name: string, ret: EirType): string {
        if (!this.throwers.has(name)) return c;
        if (ret.k === 'void' || ret.k === 'struct') return `({ ${c}; if (es_thrown) goto ${this.throwTo()}; })`;
        const r = `es_r${this.counters++}`;
        return `({ ${decl(cType(ret), r)} = ${c}; if (es_thrown) goto ${this.throwTo()}; ${r}; })`;
    }

    /** Whether `e` calls a function that may write memory: an array, an object, the module's state. */
    private writes(e: Expr): boolean {
        let found = false;
        JSON.stringify(e, (_k, v: unknown) => {
            const c = v as { e?: string; target?: { k: string; name?: string } } | null;
            if (c && c.e === 'call' && c.target?.k === 'fn' && !this.pure.has(c.target.name!)) found = true;
            if (c && c.e === 'lop' && MUTATES.has((c as { op: ListOp }).op)) found = true;
            if (c && c.e === 'oop' && (c as { op: string }).op === 'set') found = true;
            return found ? undefined : v;
        });
        return found;
    }

    /** Whether nothing a call does can change `e`'s value: it reads only locals, which no callee reaches. */
    private stable(e: Expr): boolean {
        switch (e.e) {
            case 'const': case 'text': case 'str': case 'len': return true;
            case 'read': return e.place.p === 'local' && e.type.k !== 'struct';
            case 'neg': case 'not': return this.stable(e.v);
            case 'bin': case 'logic': return this.stable(e.l) && this.stable(e.r);
            case 'select': return this.stable(e.cond) && this.stable(e.then) && this.stable(e.otherwise);
            case 'strop': return e.args.every((a) => this.stable(a));
            case 'call': return e.target.k === 'math' && e.args.every((a) => this.stable(a));
            default: return false;
        }
    }

    /**
     * Operands in JS's order. C leaves the order of a call's arguments and of
     * most operators' operands open; when one of them calls something that
     * may write memory, each before the last that it could change, or that
     * could change it, is held in a temp first, by C's comma, in order.
     * `show` gives an operand's C from its own C (or the temp's).
     */
    private ordered(parts: readonly Expr[], show: (c: string, e: Expr, k: number) => string): { pre: string[]; vals: string[] } {
        const pre: string[] = [];
        if (!parts.some((p) => this.writes(p))) return { pre, vals: parts.map((p, k) => show(this.expr(p), p, k)) };
        const vals = parts.map((p, k) => {
            if (k === parts.length - 1 || this.stable(p) || p.type.k === 'array' || p.type.k === 'struct') return show(this.expr(p), p, k);
            const h = `es_h${this.counters++}`;
            this.decls.push(isRef(p.type) ? `${cType(p.type)}${h} = NULL;` : `${decl(cType(p.type), h)} = 0;`);
            pre.push(`${h} = ${this.expr(p)}`);
            return show(h, p, k);
        });
        return { pre, vals };
    }

    private static seq(pre: readonly string[], body: string): string {
        return pre.length === 0 ? body : `(${pre.join(', ')}, ${body})`;
    }

    /** `e`, a string or an array, borrowed until the end of the current statement. */
    private strBorrow(e: Expr): string {
        switch (e.e) {
            case 'text': return this.lit(e.value);
            case 'read': return this.read(e.place, e.type);
            case 'select':
                return `(${coerce(this.expr(e.cond), e.cond.type, BOOL)} ? ${this.strBorrow(e.then)} : ${this.strBorrow(e.otherwise)})`;
            default: return this.tempOwned(this.strOwned(e), e.type);
        }
    }

    /** `e`, a string or an array, as the receiver owns it: one count of its own to release. */
    private strOwned(e: Expr): string {
        switch (e.e) {
            case 'text': return this.lit(e.value);
            case 'read': case 'select': return `${refFns(e.type).retain}(${this.strBorrow(e)})`;
            case 'lop': return this.listOwned(e);
            case 'object': return this.objectMade(e);
            // An array or object a field holds, counted once more for the receiver.
            case 'oop': return `${refFns(e.type).retain}(${this.objValue(e)})`;
            case 'call':
                if (e.target.k !== 'fn') break;
                return this.callOf(e);
            case 'strop': {
                const { pre, vals: a } = this.strArgs(e);
                const n = e.args.length;
                const made = ((): string | null => {
                    switch (e.op) {
                        case 'concat': case 'plus': return `es_concat(${a[0]}, ${a[1]})`;
                        case 'fromNumber': return `es_num_str(${a[0]})`;
                        case 'fromBool': return `es_bool_str(${a[0]})`;
                        case 'show': return `es_retain(es_str_real(${a[0]}))`;
                        case 'fromCharCode': return n === 0 ? 'ES_STR_EMPTY' : `es_from_codes((const double[]){ ${a.join(', ')} }, ${n}u)`;
                        case 'charAt': return `es_char_at(${a[0]}, ${a[1]})`;
                        case 'slice': case 'substring': return `es_${e.op}(${a[0]}, ${a[1]}, ${n > 2 ? 1 : 0}, ${n > 2 ? a[2] : '0.0'})`;
                        default: return null;
                    }
                })();
                if (made) return Emitter.seq(pre, made);
                break;
            }
            default: break;
        }
        throw new Error(`codegen: ${e.e} does not make a string`);
    }

    /** An array operation's arguments in order: arrays and objects borrowed, numbers as doubles. */
    private listArgs(e: Expr & { e: 'lop' }): { pre: string[]; vals: string[] } {
        return this.ordered(e.args, (c, x) => (x.type.k === 'list' || x.type.k === 'string' ? c : x.type.k === 'obj' ? `(es_obj *)${c}` : coerce(c, x.type, F64)));
    }

    /** A new object held by reference: its fields in the order written, then made. */
    private objectMade(e: Expr & { e: 'object' }): string {
        const name = (e.type as { name: string }).name;
        const { pre, vals } = this.ordered(e.fields.map(([, v]) => v), (c, x) => (isRef(x.type) ? c : coerce(c, x.type, x.type.k === 'bool' ? BOOL : F64)));
        const at = new Map(e.fields.map(([f], k) => [f, vals[k]!]));
        const def = this.structDefs.get(name)!;
        return Emitter.seq(pre, `es_new_${name}(${def.fields.map(([f]) => at.get(f)!).join(', ')})`);
    }

    /** `o.f = v` of an array or object: the new one counted, then the old one let go (they may be one). */
    private refFieldSet(e: Expr & { e: 'oop' }): string {
        const [o, v] = [e.args[0]!, e.args[1]!];
        const { pre, vals: [oc, vc] } = this.ordered(e.args, (c) => c);
        const t = `es_o${this.counters++}`;
        const val = `es_w${this.counters++}`;
        const old = `es_w${this.counters++}`;
        const f = refFns(v.type);
        return Emitter.seq(pre, `({ ${cType(o.type)}${t} = ${oc}; ${cType(v.type)}${val} = ${vc}; ${cType(v.type)}${old}; `
            + `if ((void *)${t} == (void *)ES_UNDEF) { es_throw(2, ${JSON.stringify(e.field)}); goto ${this.throwTo()}; } `
            + `${old} = ${t}->${cField(e.field)}; ${t}->${cField(e.field)} = ${f.retain}(${val}); ${f.release}(${old}); })`);
    }

    /** An object operation: a field read or written, two objects compared. */
    private objValue(e: Expr & { e: 'oop' }): string {
        const o = e.args[0]!;
        if (e.op === 'isUndefined') return `((void *)${this.expr(o)} == (void *)ES_UNDEF)`;
        if (e.op === 'same') {
            const { pre, vals: [a, b] } = this.ordered(e.args, (c) => c);
            return Emitter.seq(pre, a === b ? `((void)${a}, 1)` : `((void *)${a} == (void *)${b})`);
        }
        if (e.op === 'get') {
            // An element read for its field alone is borrowed: nothing runs between the read and the field's.
            const base = o.e === 'lop' && o.op === 'get' ? `((${cType(o.type)})${this.listValue(o)})` : this.expr(o);
            return `(${this.defined(base, o.type, 1, e.field)}->${cField(e.field)})`;
        }
        const v = e.args[1]!;
        if (isRef(v.type)) return this.refFieldSet(e);
        const want = v.type.k === 'bool' ? BOOL : F64;
        // An element written borrowed when nothing that runs before the write can let go of it.
        const borrowed = o.e === 'lop' && o.op === 'get' && !this.writes(v) && !this.writes(o);
        const { pre, vals: [oc, vc] } = borrowed
            ? { pre: [], vals: [`((${cType(o.type)})${this.listValue(o)})`, coerce(this.expr(v), v.type, want)] }
            : this.ordered(e.args, (c, x) => (x === v ? coerce(c, x.type, want) : c));
        // The value first, as JS takes it before it finds no object to write it to.
        const t = `es_o${this.counters++}`;
        const val = `es_w${this.counters++}`;
        return Emitter.seq(pre, `({ ${cType(o.type)}${t} = ${oc}; ${decl(cType(want), val)} = ${vc}; `
            + `if ((void *)${t} == (void *)ES_UNDEF) { es_throw(2, ${JSON.stringify(e.field)}); goto ${this.throwTo()}; } ${t}->${cField(e.field)} = ${val}; })`);
    }

    /** An array operation that makes an array, as its receiver owns it. */
    private listOwned(e: Expr & { e: 'lop' }): string {
        const { pre, vals: a } = this.listArgs(e);
        const opt = (i: number): string => (a.length > i ? `1, ${a[i]}` : '0, 0.0');
        const list = e.op === 'make' ? e.type : e.args[0]!.type;
        const L = (op: string): string => listFn(list, op);
        const elem = list.k === 'list' ? list.elem.k : 'f64';
        const body = ((): string => {
            switch (e.op) {
                case 'make': return a.length === 0 ? `${L('new')}(0u)`
                    : `${L('make')}((${elem === 'obj' ? 'es_obj *const' : elem === 'string' ? 'es_str *const' : 'const double'}[]){ ${a.join(', ')} }, ${a.length}u)`;
                case 'slice': return `${L('slice')}(${a[0]}, ${opt(1)}, ${opt(2)})`;
                // The same array back: one more count, for the receiver to own.
                case 'fill': return `${L('retain')}(${L('fill')}(${a[0]}, ${a[1]}, ${opt(2)}, ${opt(3)}))`;
                // An element of an array of objects, counted once more for the receiver; pop hands its count over.
                case 'get': return elem === 'string' ? `es_retain(es_slist_get(${a[0]}, ${a[1]}))`
                    : `((${cType(e.type)})es_obj_retain(es_olist_get(${a[0]}, ${a[1]})))`;
                case 'pop': return elem === 'string' ? `es_slist_pop(${a[0]})` : `((${cType(e.type)})es_olist_pop(${a[0]}))`;
                default: throw new Error(`codegen: list.${e.op} makes no array`);
            }
        })();
        return Emitter.seq(pre, body);
    }

    /** An array operation that answers a number, a boolean, or nothing. */
    private listValue(e: Expr & { e: 'lop' }): string {
        const { pre, vals: a } = this.listArgs(e);
        const opt = (i: number): string => (a.length > i ? `1, ${a[i]}` : '0, 0.0');
        const L = (op: string): string => listFn(e.args[0]!.type, op);
        const body = ((): string => {
            switch (e.op) {
                // An element of an array of objects, borrowed: only an object's field read takes one so.
                case 'get': return `${L('get')}(${a[0]}, ${a[1]})`;
                case 'length': return `${L('length')}(${a[0]})`;
                case 'set': return `${L('set')}(${a[0]}, ${a[1]}, ${a[2]})`;
                case 'setLength': return `${L('set_length')}(${a[0]}, ${a[1]})`;
                case 'push': {
                    if (a.length === 2) return `${L('push')}(${a[0]}, ${a[1]})`;
                    if (a.length === 1) return `${L('length')}(${a[0]})`;
                    // Every value taken before any is pushed, as JS takes them, into the statement's own array.
                    const v = `es_v${this.counters++}`;
                    const k = e.args[1]!.type.k;
                    this.decls.push(`${k === 'obj' ? 'es_obj *' : k === 'string' ? 'es_str *' : 'double '}${v}[${a.length - 1}] = { 0 };`);
                    return `(${a.slice(1).map((x, k) => `${v}[${k}] = ${x}`).join(', ')}, ${L('push_n')}(${a[0]}, ${v}, ${a.length - 1}u))`;
                }
                case 'pop': return `es_list_pop(${a[0]})`;
                case 'indexOf': return `${L('index_of')}(${a[0]}, ${a[1]}, ${opt(2)})`;
                case 'includes': return `${L('includes')}(${a[0]}, ${a[1]}, ${opt(2)})`;
                // An array is itself: said so, as C warns of a comparison with itself.
                case 'same': return a[0] === a[1] ? `((void)${a[0]}, 1)` : `(${a[0]} == ${a[1]})`;
                default: throw new Error(`codegen: list.${e.op} makes an array`);
            }
        })();
        return Emitter.seq(pre, body);
    }

    /** A string operation's arguments in order: strings borrowed, numbers as doubles, booleans as ints. */
    private strArgs(e: Expr & { e: 'strop' }): { pre: string[]; vals: string[] } {
        const r = this.ordered(e.args, (c, x) => (x.type.k === 'string' ? c : x.type.k === 'bool' ? coerce(c, x.type, BOOL) : coerce(c, x.type, F64)));
        // A method of undefined (an array's element that is not there) throws, where the module has such elements.
        if (this.undefStrings && RECEIVES.has(e.op)) {
            const v = `es_u${this.counters++}`;
            r.vals[0] = `({ es_str *${v} = ${r.vals[0]}; if (${v} == ES_STR_UNDEF) { es_throw(1, ${JSON.stringify(e.op)}); goto ${this.throwTo()}; } ${v}; })`;
        }
        return r;
    }

    /** A string operation that answers a number or a boolean. */
    private strValue(e: Expr & { e: 'strop' }): string {
        const { pre, vals: a } = this.strArgs(e);
        const opt = (i: number): string => (a.length > i ? `1, ${a[i]}` : '0, 0.0');
        const body = ((): string => {
            switch (e.op) {
                case 'length': return `es_str_len(${a[0]})`;
                case 'charCodeAt': return `es_char_code_at(${a[0]}, ${a[1]})`;
                case 'indexOf': return `es_index_of(${a[0]}, ${a[1]}, ${opt(2)})`;
                case 'lastIndexOf': return `es_last_index_of(${a[0]}, ${a[1]}, ${opt(2)})`;
                case 'includes': return `(es_index_of(${a[0]}, ${a[1]}, ${opt(2)}) >= 0.0)`;
                case 'startsWith': return `es_starts_with(${a[0]}, ${a[1]}, ${opt(2)})`;
                case 'endsWith': return `es_ends_with(${a[0]}, ${a[1]}, ${opt(2)})`;
                case 'eq': return `es_str_eq(${a[0]}, ${a[1]})`;
                case 'isUndefined': return `(${a[0]} == ES_STR_UNDEF)`;
                case 'ne': return `(!es_str_eq(${a[0]}, ${a[1]}))`;
                // undefined against anything is false every way.
                case 'lt': case 'le': case 'gt': case 'ge': return `es_str_${e.op}(${a[0]}, ${a[1]})`;
                default: throw new Error(`codegen: '${e.op}' makes a string`);
            }
        })();
        return Emitter.seq(pre, body);
    }

    /** Release the current statement's strings, the ones it made, now. */
    private releaseTemps(indent: number): void {
        for (const [t, made] of this.temps) this.line(indent, `${made}(${t});`);
        this.temps = [];
    }

    /** Lines whose strings and held values are their own: declared before them, released after. */
    private scoped(indent: number, emit: () => void): void {
        const outer = [this.temps, this.decls, this.throwLabel, this.scopeTemps] as const;
        this.temps = [];
        this.decls = [];
        this.throwLabel = null;
        this.scopeTemps = [];
        const mark = this.lines.length;
        this.scopes++;
        emit();
        this.scopes--;
        this.releaseTemps(indent);
        // Only the temps the lines use: an expression built and set aside (an index tried one way, then
        // written another) leaves temps nothing reads.
        const body = this.lines.slice(mark).join('\n');
        const uses = (name: string): boolean => new RegExp(`\\b${name}\\b`).test(body);
        const used = this.decls.filter((d) => uses(/(es_[a-z]\d+)(?:\[\d+\])? =/.exec(d)![1]!));
        // A throw in the lines lets go of what they made, then of what the function holds.
        if (this.throwLabel && body.includes(`goto ${this.throwLabel};`)) {
            const release = this.scopeTemps.filter(([t]) => uses(t)).map(([t, made]) => `${made}(${t});`);
            this.line(indent, `if (0) { ${this.throwLabel}: ${[...release, 'goto es_unwind;'].join(' ')} }`);
        }
        if (used.length > 0) this.lines.splice(mark, 0, ...used.map((d) => `${'    '.repeat(indent)}${d}`));
        [this.temps, this.decls, this.throwLabel, this.scopeTemps] = outer;
    }

    /** What a write gives local `l`: an int64 local takes the int64 expression, or the double's exact value. */
    private localValue(l: Local, value: Expr): string {
        if (this.intLocal(l.id)) return this.intExpr(value) ?? `((int64_t)${coerce(this.expr(value), value.type, F64)})`;
        return coerce(this.expr(value), value.type, l.type);
    }

    /**
     * `l = value`. In a fast copy, a guarded write to a speculated local first
     * checks the value is a whole number within ±GUARD_BOUND, never NaN or -0;
     * one that is not hands every speculated local back as a double and goes on
     * at this statement in the plain copy.
     */
    private writeLocal(l: Local, value: Expr, st: Stmt, indent: number): void {
        if (isRef(l.type)) {
            // The new value first (it may be made of the old, or be the old), then the old one let go.
            const t = `es_s${this.counters++}`;
            this.line(indent, `{ ${cType(l.type)}${t} = ${this.strOwned(value)}; ${refFns(l.type).release}(${cName(l)}); ${cName(l)} = ${t}; }`);
            return;
        }
        if (!(this.spec?.guarded.has(st) && this.spec.speculated.has(l.id) && this.intLocal(l.id))) {
            this.line(indent, `${this.lname(l.id)} = ${this.localValue(l, value)};`);
            return;
        }
        const t = `es_t${this.counters++}`;
        // A value that changes memory (a call that writes, an array pushed) is
        // taken once, as a double: run again in the plain copy, it would change
        // memory twice. Taken as a double it is exact, so a failed guard keeps it
        // and goes on after the statement.
        const ie = this.writes(value) ? null : this.intExpr(value);
        const B = `${GUARD_BOUND}LL`;
        // The value first: the strings it makes are the statement's, declared outside the block.
        const dv = ie ? '' : coerce(this.expr(value), value.type, F64);
        this.line(indent, '{');
        if (ie) {
            this.line(indent + 1, `int64_t ${t} = ${ie};`);
            this.line(indent + 1, `if (!(${t} >= -${B} && ${t} <= ${B})) { ${this.deopt(st)} }`);
            this.line(indent + 1, `${this.lname(l.id)} = ${t};`);
        } else {
            this.line(indent + 1, `double ${t} = ${dv};`);
            this.line(indent + 1, `if (!es_guard_whole(${t})) { ${this.deopt(st, `${cName(l)} = ${t};`)} }`);
            this.line(indent + 1, `${this.lname(l.id)} = (int64_t)${t};`);
        }
        this.line(indent, '}');
    }

    /** Hand the speculated locals back as doubles, and go on at `st` in the plain copy. */
    private deopt(st: Stmt, kept?: string): string {
        // With `kept`, the statement's value is written as a double and the plain copy is taken up after it.
        const labels = kept ? this.deoptsAfter : this.deopts;
        let label = labels.get(st);
        if (!label) { label = `es_deopt${this.deopts.size + this.deoptsAfter.size}`; labels.set(st, label); }
        const back = [...this.spec!.speculated].filter((id) => !this.moved.has(id))
            .map((id) => `${cName(this.local(id))} = (double)${cName(this.local(id))}_s;`);
        return `${[...back, ...(kept ? [kept] : []), ...this.temps.map(([t, made]) => `${made}(${t});`)].join(' ')} goto ${label};`;
    }

    /** An access proved inside its array, or indexed by an int64, need not test the index as a double. */
    private proven(index: Expr): boolean {
        return !!this.view?.insideIndex.has(index) || this.intExpr(index) !== null;
    }

    constructor(
        private readonly layout: AbiLayout,
        /** Offset macros this translation unit turned out to need. */
        private readonly offsets: Map<string, number>,
        private readonly plan: SysPlan | null,
    ) {}

    get text(): string { return this.lines.join('\n'); }

    private bind(locals: readonly Local[]): void {
        for (const l of locals) {
            this.byId.set(l.id, l);
            if (l.type.k === 'comp' || l.type.k === 'res') this.owners.set(l.id, l.type.name);
        }
    }

    private line(indent: number, text: string): void {
        this.lines.push(`${'    '.repeat(indent)}${text}`);
    }

    private local(id: number): Local {
        const l = this.byId.get(id);
        if (!l) throw new Error(`codegen: local %${id} is used but never declared`);
        return l;
    }

    /** `base + ES_OFF_Comp_field` — one add against a constant, which is the point. */
    private address(base: Place, path: readonly string[]): { addr: string; leaf: Leaf } {
        if (base.p !== 'local') throw new Error('codegen: a field base must be a local');
        const owner = this.owners.get(base.id);
        if (!owner) throw new Error(`codegen: local %${base.id} owns no fields`);
        const shape: FieldOffsets | undefined =
            this.layout.comps.get(owner) ?? this.layout.resources.get(owner);
        const leaf = shape?.leaves.get(path.join('.'));
        if (!leaf) throw new Error(`codegen: '${owner}' has no field '${path.join('.')}'`);
        const macro = offsetMacro(owner, path);
        this.offsets.set(macro, leaf.byteOffset);
        return { addr: `${cName(this.local(base.id))} + ${macro}`, leaf };
    }

    /** `o->pos.x`: a field of a module function's object, as a C lvalue; null for any other place. */
    private member(p: Place): string | null {
        if (p.p !== 'field' || p.base.p !== 'local') return null;
        const base = this.local(p.base.id);
        return base.type.k === 'struct' ? `${cName(base)}->${p.path.map(cField).join('.')}` : null;
    }

    /** Read a place; the result's C type is `cType(type)`. */
    private read(p: Place, type: EirType): string {
        if (p.p === 'local') {
            const held = this.heldShadow(p.id);
            if (held) return `es_i2d(${held})`;
            return this.intLocal(p.id) ? `es_i2d(${this.lname(p.id)})` : cName(this.local(p.id));
        }
        const member = this.member(p);
        // A field holding an object is read as the object: its address.
        if (member) return type.k === 'struct' ? `(&${member})` : member;
        const { addr, leaf } = this.address(p.base, p.path);
        // The read's C type follows the ENCODING, and the coercion after it
        // follows the EIR type: a bool byte reads as an int and never as 0.0f.
        const read = `${LOAD[leaf.enc]}(${addr})`;
        return coerce(read, leaf.enc === 'bool8' ? BOOL : F64, type);
    }

    /**
     * A loop, and for a counted one (loops.ts) a second copy behind a test made
     * once at its entry, whose array accesses skip their own test and index by
     * a uint32_t kept beside the counter.
     */
    private whileLoop(s: Stmt & { s: 'while' }, indent: number): void {
        if (/"k":"(string|list|obj)"/.test(JSON.stringify(s.cond))) {
            // A test that makes strings is taken inside the loop, each pass,
            // its strings released before the body can break or return.
            const c = `es_c${this.counters++}`;
            this.line(indent, 'while (1) {');
            this.line(indent + 1, `int ${c};`);
            this.scoped(indent + 1, () => this.line(indent + 1, `${c} = ${coerce(this.expr(s.cond), s.cond.type, BOOL)};`));
            this.line(indent + 1, `if (!${c}) break;`);
            this.stmts(s.body, indent + 1);
            this.line(indent, '}');
            return;
        }
        // Independent passes run on several threads; not inside another such
        // loop, and not where a guard's jump leaves or lands in the body: no
        // jump may cross into or out of a parallel region.
        const after = this.landingsAfter;
        const jumps = this.spec?.guarded ?? (this.landings ? { has: (x: Stmt) => this.landings!.has(x) || !!after?.has(x) } : null);
        if (this.view && !this.inParallel && !(jumps && holdsAny(s.body, jumps))) {
            const par = parallelLoop(s, (id) => this.intLocal(id), (fn) => this.pure.has(fn));
            const hi = par ? this.intExpr(par.bound) : null;
            if (par && hi) {
                this.parallelFor(s, par, hi, indent);
                return;
            }
        }
        const cond = `while (${coerce(this.expr(s.cond), s.cond.type, BOOL)}) {`;
        // The plain copy behind a fast one is written once, as it stands: its
        // statements are where a failed guard lands.
        const room = !this.landings && this.fast.length + this.shadows.length < 3;
        // A counted loop still frees an int64-indexed access of its one test;
        // only what is proved inside already needs nothing from it.
        const inside = (index: Expr): boolean => !!this.view?.insideIndex.has(index);
        const ints = new Set(this.view ? [...this.view.intLocals].filter((id) => this.intLocal(id)) : []);
        const loop = room ? countedLoop(s, inside) : null;
        // A fast copy speculates its locals already: a shadow's state would be one more to hand back.
        const shadow = room && !loop && !this.spec ? shadowLoop(s, (index) => this.proven(index), ints) : null;
        if (shadow) {
            this.shadowedLoop(s, shadow, cond, indent);
            return;
        }
        if (!loop) {
            this.line(indent, cond);
            this.stmts(s.body, indent + 1);
            this.line(indent, '}');
            return;
        }
        const i = this.read({ p: 'local', id: loop.v }, F64);
        const bound = coerce(this.expr(loop.bound), loop.bound.type, F64);
        const least = Math.min(...[...loop.uses.values()].map((u) => u.min));
        const tests = [`es_isidx(${i})`];
        if (least < 0) tests.push(`${i} - ${num(-least)} >= 0.0`);
        for (const [id, u] of loop.uses) {
            const a = cName(this.local(id));
            const end = u.max === 0 ? `(${bound})` : `(${bound}) + ${num(u.max)}`;
            tests.push(`${end} ${loop.op === '<' ? '<=' : '<'} (double)${a}_len`);
        }
        // An int64 counter indexes as it is: one induction variable, which a
        // vectorising compiler follows; a double one gets a uint32_t beside it.
        const own = this.intLocal(loop.v);
        const k = own ? this.lname(loop.v) : `${cName(this.local(loop.v))}_k${this.counters++}`;
        this.line(indent, `if (${tests.join(' && ')}) {`);
        if (!own) this.line(indent + 1, `uint32_t ${k} = (uint32_t)${i};`);
        this.line(indent + 1, cond);
        this.fast.push({ v: loop.v, k, own, arrays: new Set(loop.uses.keys()) });
        this.stmts(s.body, indent + 2);
        this.fast.pop();
        this.line(indent + 1, '}');
        this.line(indent, '} else {');
        this.line(indent + 1, cond);
        this.stmts(s.body, indent + 2);
        this.line(indent + 1, '}');
        this.line(indent, '}');
    }

    /**
     * A loop whose index locals move by whole steps (loops.ts): each gets an
     * int64 shadow, and a copy of the loop tests accesses on the shadows. Each
     * pass first checks no shadow can leave the range where it equals the
     * double; if one could, the loop goes on as written from that pass.
     */
    private shadowedLoop(s: Stmt & { s: 'while' }, loop: ReturnType<typeof shadowLoop> & object, cond: string, indent: number): void {
        const n = this.counters++;
        const names = new Map<number, string>();
        const guard: string[] = [];
        // Held in by its own test, a pass moves no shadow past the most all the
        // steps together could, so the entry test is made with that slack once.
        const total = [...loop.vars.values()].reduce((a, b) => a + b, 0);
        this.line(indent, '{');
        const stepped: [string, string][] = [];
        const entry: string[] = [];
        for (const [v, slack] of loop.vars) {
            const x = cName(this.local(v));
            const k = `${x}_s${n}`;
            names.set(v, k);
            // Read through an enclosing loop's shadow, if it has one.
            const now = this.read({ p: 'local', id: v }, F64);
            this.line(indent + 1, `int64_t ${k} = es_shadow(${now});`);
            if (slack > 0) {
                // A stepped local lives in its shadow until the loop is left; the
                // one value an int64 cannot give back is -0, so -0 takes the loop as written.
                stepped.push([x, k]);
                entry.push(`!(${x} == 0.0 && signbit(${x}))`);
            }
            // One unsigned compare for -limit <= k <= limit; ES_FAR is far outside.
            const limit = 9007199254740992 - (loop.bounded ? total : slack);
            guard.push(`(uint64_t)(${k} + ${limit}LL) <= ${2 * limit}ULL`);
        }
        const test = guard.join(' && ');
        const back = stepped.map(([x, k]) => `${x} = (double)${k};`).join(' ');
        const limit = 9007199254740992 - total;
        const fixed = (loop.bounded ?? []).map((b) => {
            const x = coerce(this.expr(b), b.type, F64);
            return `(${x}) >= -${limit}.0 && (${x}) <= ${limit}.0`;
        });
        this.line(indent + 1, `if (${[...entry, test, ...fixed].join(' && ')}) {`);
        // The test as well as the body reads the shadows.
        // Both before the test is written: it reads the locals the shadows hold.
        this.shadows.push(names);
        this.shadowWriters.push(new Set(stepped.map(([, k]) => k)));
        this.line(indent + 2, `while (${coerce(this.expr(s.cond), s.cond.type, BOOL)}) {`);
        if (!loop.bounded) this.line(indent + 3, `if (!(${test})) { ${back}${back ? ' ' : ''}goto es_slow${n}; }`);
        this.stmts(s.body, indent + 3);
        this.shadowWriters.pop();
        this.shadows.pop();
        this.line(indent + 2, '}');
        if (back) this.line(indent + 2, back);
        this.line(indent + 1, '} else {');
        if (!loop.bounded) this.line(indent + 1, `es_slow${n}:`);
        this.line(indent + 2, cond);
        this.stmts(s.body, indent + 3);
        this.line(indent + 2, '}');
        this.line(indent + 1, '}');
        this.line(indent, '}');
    }

    /** The shadow that holds a local's value outright in the fast copy being emitted, or null. */
    private heldShadow(id: number): string | null {
        for (let f = this.shadows.length - 1; f >= 0; f--) {
            const k = this.shadows[f]!.get(id);
            if (k && this.shadowWriters[f]?.has(k)) return k;
        }
        return null;
    }

    /** `x + c` for a shadowed x, or a whole-number constant, as an int64 expression; null otherwise. */
    private shadowOf(e: Expr): string | null {
        if (e.e === 'const' && typeof e.value === 'number' && Number.isInteger(e.value) && Math.abs(e.value) <= 2 ** 52
            && !Object.is(e.value, -0)) {
            return `${e.value}LL`;
        }
        for (let f = this.shadows.length - 1; f >= 0; f--) {
            for (const [v, k] of this.shadows[f]!) {
                const c = offsetOf(e, v);
                if (c !== null) return c === 0 ? k : `(${k} + ${c}LL)`;
            }
        }
        return null;
    }

    /** An element as its own C type: what a store of a NaN would make of an outside read. */
    private rawRead(e: Expr & { e: 'index' }): string {
        const src = this.arrayOf(e.arr);
        const y = this.access(e.arr, e.index);
        return y.mode === 'direct' ? `${src.name}[${y.at}]`
            : y.mode === 'shadow' ? `es_rawk_${src.elem}(${src.name}, ${src.name}_len, ${y.at})`
                : `es_raw_${src.elem}(${src.name}, ${src.name}_len, ${y.at})`;
    }

    /** How an access is indexed: proved inside by a counted loop, by a shadow, or tested as written. */
    private access(arr: Place, index: Expr): { mode: 'direct' | 'shadow' | 'checked'; at: string } {
        const ie = this.intExpr(index);
        // Proved inside wherever it runs: no test at all.
        if (this.view?.insideIndex.has(index)) {
            return { mode: 'direct', at: ie ?? `((int64_t)${coerce(this.expr(index), index.type, F64)})` };
        }
        const direct = this.direct(arr, index);
        if (direct) return { mode: 'direct', at: direct };
        for (let f = this.shadows.length - 1; f >= 0; f--) {
            for (const [v, k] of this.shadows[f]!) {
                const c = offsetOf(index, v);
                if (c !== null) return { mode: 'shadow', at: c === 0 ? k : `(${k} + ${c}LL)` };
            }
        }
        // A whole-number index within 2^53: one unsigned compare tests it, as for a shadow.
        if (ie) return { mode: 'shadow', at: ie };
        return { mode: 'checked', at: coerce(this.expr(index), index.type, F64) };
    }

    /**
     * A loop whose passes are independent (parallel.ts) as an OpenMP loop over
     * the same counts, when it has passes enough and none of the arrays it
     * writes shares memory with another it touches; otherwise as written. The
     * counter ends where the loop as written leaves it.
     */
    private parallelFor(s: Stmt & { s: 'while' }, par: ParallelLoop, hi: string, indent: number): void {
        const n = this.counters++;
        const v = this.lname(par.v);
        const [lo, top, i] = [`es_lo${n}`, `es_hi${n}`, `es_i${n}`];
        const arrays = (id: number): string => cName(this.local(id));
        const disjoint: string[] = [];
        for (const w of par.writes.keys()) {
            for (const x of new Set([...par.writes.keys(), ...par.reads])) {
                if (x === w || (par.writes.has(x) && x < w)) continue;
                const [a, b] = [arrays(w), arrays(x)];
                disjoint.push(`es_disjoint(${a}, (size_t)${a}_len * sizeof *${a}, ${b}, (size_t)${b}_len * sizeof *${b})`);
            }
        }
        // The accesses a counted loop would test at its entry, tested here once
        // for the whole range: inside, the passes index by their own counter.
        const counted = countedLoop(s, (index) => !!this.view?.insideIndex.has(index));
        const ranges: string[] = [];
        if (counted) {
            // Every pass's lowest index is in the array too: a loop may start below 0 (for (i = -6; ...)).
            const least = Math.min(...[...counted.uses.values()].map((u) => u.min));
            if (counted.uses.size > 0) ranges.push(`${lo} + ${least}LL >= 0`);
            for (const [id, u] of counted.uses) ranges.push(`${top} + ${u.max}LL <= (int64_t)${arrays(id)}_len`);
        }
        const min = par.nested ? 'ES_PARALLEL_MIN_NESTED' : 'ES_PARALLEL_MIN';
        const privates = [...par.privates].map((id) => this.lname(id));
        this.line(indent, '{');
        this.line(indent + 1, `int64_t ${lo} = ${v};`);
        this.line(indent + 1, `int64_t ${top} = ${hi}${par.op === '<=' ? ' + 1LL' : ''};`);
        this.line(indent + 1, `if (${[`${top} - ${lo} >= ${min}`, ...disjoint, ...ranges].join(' && ')}) {`);
        this.lines.push('#ifdef _OPENMP');
        this.lines.push(`#pragma omp parallel for schedule(static) private(${privates.join(', ')})`);
        this.lines.push('#endif');
        this.line(indent + 2, `for (int64_t ${i} = ${lo}; ${i} < ${top}; ${i}++) {`);
        this.line(indent + 3, `${v} = ${i};`);
        this.inParallel = true;
        if (counted) this.fast.push({ v: par.v, k: i, own: true, arrays: new Set(counted.uses.keys()) });
        this.stmts(s.body.slice(0, -1), indent + 3);
        if (counted) this.fast.pop();
        this.inParallel = false;
        this.line(indent + 2, '}');
        this.line(indent + 2, `${v} = ${top} > ${lo} ? ${top} : ${lo};`);
        this.line(indent + 1, '} else {');
        // As written: the same loop, with what the serial emitter does for it.
        this.inParallel = true;
        this.whileLoop(s, indent + 2);
        this.inParallel = false;
        this.line(indent + 1, '}');
        this.line(indent, '}');
    }

    /** The C index of an access a counted loop's entry test proved inside its array, or null. */
    private direct(arr: Place, index: Expr): string | null {
        if (arr.p !== 'local') return null;
        for (let f = this.fast.length - 1; f >= 0; f--) {
            const frame = this.fast[f]!;
            if (!frame.arrays.has(arr.id)) continue;
            const c = offsetOf(index, frame.v);
            if (c === null) continue;
            if (frame.own) return c === 0 ? frame.k : `(${frame.k} + ${c}LL)`;
            return c === 0 ? frame.k : c > 0 ? `(${frame.k} + ${c}u)` : `(${frame.k} - ${-c}u)`;
        }
        return null;
    }

    /** `{ .x = 1.0, .pos = { ... } }` — the fields in the shape's order, nested literals as braces. */
    private objectFields(e: Expr & { e: 'object' }): { pre: string[]; braces: string } {
        // The values in the order written, as JS takes them; C's braces take them in any.
        const leaves: Expr[] = [];
        const walk = (o: Expr & { e: 'object' }): void => { for (const [, v] of o.fields) if (v.e === 'object') walk(v); else leaves.push(v); };
        walk(e);
        const { pre, vals } = this.ordered(leaves, (c) => c);
        let k = 0;
        const braces = (o: Expr & { e: 'object' }): string =>
            `{ ${o.fields.map(([f, v]) => `.${cField(f)} = ${v.e === 'object' ? braces(v) : vals[k++]!}`).join(', ')} }`;
        return { pre, braces: braces(e) };
    }

    /** A call's arguments in C: an array is its address and its length; `out` is where an object it makes goes. */

    private callParts(e: Expr & { e: 'call' }): { pre: string[]; vals: string[] } {
        return this.ordered(e.args, (c, a) => (a.type.k === 'array' && a.e === 'read'
            ? `${this.arrayOf(a.place).name}, ${this.arrayOf(a.place).name}_len` : c));
    }

    /** A call to a module function, its arguments in JS's order; `out` is where an object it makes goes. */
    private callOf(e: Expr & { e: 'call' }, out?: string): string {
        const { pre, vals } = this.callParts(e);
        if (out) vals.push(out);
        const name = (e.target as { name: string }).name;
        return Emitter.seq(pre, this.thrown(`${cFn(name)}(${vals.join(', ')})`, name, e.type));
    }

    /** The array local a place names, with its C name; its length is `<name>_len`. */
    private arrayOf(p: Place): { name: string; elem: ArrayElem } {
        if (p.p !== 'local') throw new Error('codegen: an array is a local');
        const l = this.local(p.id);
        if (l.type.k !== 'array') throw new Error(`codegen: '${l.name}' is not an array`);
        return { name: cName(l), elem: l.type.elem };
    }

    /** An expression, parenthesised so composition never needs precedence rules. */
    expr(e: Expr): string {
        // A string value is borrowed for the statement; an operation on one answers a number or a boolean.
        if (isRef(e.type)) return this.strBorrow(e);
        if (e.e === 'strop') return this.strValue(e);
        if (e.e === 'lop') return this.listValue(e);
        if (e.e === 'oop') return this.objValue(e);
        switch (e.e) {
            case 'const':
                return typeof e.value === 'boolean' ? (e.value ? '1' : '0') : num(e.value);
            case 'str': {
                // The id, as a constant: the engine registers the literal under
                // it before the module runs (see CModule.strings).
                const strings = engine().strings;
                if (!strings) throw new Error('codegen: a string literal, and the engine stores no strings');
                return num(strings.id(e.value));
            }
            case 'read':
                return this.read(e.place, e.type);
            case 'index': {
                const a = this.arrayOf(e.arr);
                const x = this.access(e.arr, e.index);
                if (x.mode === 'direct') return `es_lx_${a.elem}(${a.name}, ${x.at})`;
                if (x.mode === 'shadow') return `es_ldk_${a.elem}(${a.name}, ${a.name}_len, ${x.at})`;
                return `es_ld_${a.elem}(${a.name}, ${a.name}_len, ${coerce(this.expr(e.index), e.index.type, F64)})`;
            }
            case 'len':
                return `es_i2d(${this.arrayOf(e.arr).name}_len)`;
            case 'object':
            {
                const { pre, braces } = this.objectFields(e);
                return Emitter.seq(pre, `((${structC((e.type as { name: string }).name)})${braces})`);
            }
            case 'text':
                throw new Error('codegen: a string literal outside strBorrow');
            case 'svc': {
                const at = e.base.p === 'local'
                    ? engine().resources.methodBit(this.owners.get(e.base.id) ?? '', e.method, e.key) : null;
                if (!at) throw new Error(`codegen: '${e.method}' is not a declared service question`);
                if (e.base.p !== 'local') throw new Error('codegen: a service receiver must be a local');
                return `es_bit(${cName(this.local(e.base.id))} + ${at.offset}u, ${at.bit}u)`;
            }
            case 'neg':
                return `(-${coerce(this.expr(e.v), e.v.type, F64)})`;
            case 'not':
                return `(!${coerce(this.expr(e.v), e.v.type, BOOL)})`;
            case 'logic':
                return `(${coerce(this.expr(e.l), e.l.type, BOOL)} ${e.op} `
                    + `${coerce(this.expr(e.r), e.r.type, BOOL)})`;
            case 'select':
                return `(${coerce(this.expr(e.cond), e.cond.type, BOOL)} ? `
                    + `${coerce(this.expr(e.then), e.then.type, e.type)} : `
                    + `${coerce(this.expr(e.otherwise), e.otherwise.type, e.type)})`;
            case 'bin': {
                if (this.writes(e.l) || this.writes(e.r)) {
                    const { pre, vals: [l, r] } = this.ordered([e.l, e.r], (c, x) => coerce(c, x.type, F64));
                    const bit = BIT_C[e.op as BitOp];
                    return Emitter.seq(pre, e.op === '%' ? `es_rem(${l}, ${r})` : bit ? `${bit}(${l}, ${r})` : `(${l} ${e.op} ${r})`);
                }
                if (['<', '<=', '>', '>=', '==', '!='].includes(e.op)) {
                    const il = this.intExpr(e.l);
                    const ir = il ? this.intExpr(e.r) : null;
                    // A whole number compared with itself is a constant; C warns of it as written.
                    // Still read, or a local only it reads is set and never used.
                    if (il && ir && il === ir) return `((void)${il}, ${['==', '<=', '>='].includes(e.op) ? '1' : '0'})`;
                    if (il && ir) return `(${il} ${e.op} ${ir})`;
                }
                // Two shadowed locals compared, each as its int64: the same
                // numbers, so the same answer, without the doubles.
                const sl = ['<', '<=', '>', '>=', '==', '!='].includes(e.op) ? this.shadowOf(e.l) : null;
                const sr = sl ? this.shadowOf(e.r) : null;
                // A shadow is a whole number, never NaN: one compared with itself is a constant.
                if (sl && sr && sl === sr) return `((void)${sl}, ${['==', '<=', '>='].includes(e.op) ? '1' : '0'})`;
                if (sl && sr) return `(${sl} ${e.op} ${sr})`;
                const l = coerce(this.expr(e.l), e.l.type, F64);
                const r = coerce(this.expr(e.r), e.r.type, F64);
                // `%` is a call because C's % is integer-only; JS's is fmod.
                if (e.op === '%') return `es_rem(${l}, ${r})`;
                const bit = BIT_C[e.op as BitOp];
                if (bit) return `${bit}(${l}, ${r})`;
                return `(${l} ${e.op} ${r})`;
            }
            case 'call': {
                if (e.target.k === 'math') {
                    const { pre, vals } = this.ordered(e.args, (c, a) => coerce(c, a.type, F64));
                    return Emitter.seq(pre, `${MATH_C[e.target.fn]}(${vals.join(', ')})`);
                }
                // The frontend matched each argument's type to its parameter's,
                // so a boolean goes over as the int it is and not as a double,
                // and an array as its address and its length.
                return this.callOf(e);
            }
        }
    }

    stmts(list: readonly Stmt[], indent: number): void {
        for (const s of list) this.stmt(s, indent);
    }

    private stmt(s: Stmt, indent: number): void {
        const landing = this.landings?.get(s);
        if (landing) this.line(indent, `${landing}:;`);
        this.scoped(indent, () => this.stmtBody(s, indent));
        const after = this.landingsAfter?.get(s);
        if (after) this.line(indent, `${after}:;`);
    }

    private stmtBody(s: Stmt, indent: number): void {
        switch (s.s) {
            case 'let': {
                const l = this.local(s.id);
                if (this.moved.has(l.id) && s.value.e === 'index') {
                    this.line(indent, `${cName(l)} = ${this.rawRead(s.value)};`);
                    break;
                }
                if (l.type.k === 'struct' && (s.value.e === 'object' || s.value.e === 'call')) {
                    // A new object lives in this function's own storage for it.
                    const store = `${cName(l)}_st`;
                    if (s.value.e === 'object') this.line(indent, `${store} = ${this.expr(s.value)};`);
                    else this.line(indent, `${this.callOf(s.value, `&${store}`)};`);
                    this.line(indent, `${cName(l)} = &${store};`);
                    break;
                }
                this.writeLocal(l, s.value, s, indent);
                break;
            }
            case 'random': {
                if (s.state.p !== 'field') throw new Error('codegen: random state must be a resource field');
                const { addr } = this.address(s.state.base, s.state.path);
                this.line(indent, `${cName(this.local(s.id))} = es_random(${addr});`);
                break;
            }
            case 'return':
                if (s.value?.type.k === 'struct') {
                    // Into the caller's storage: the object is new, so the copy is it.
                    if (s.value.e === 'call') {
                        this.line(indent, `${this.callOf(s.value, 'es_out')};`);
                    } else if (s.value.e === 'object') {
                        this.line(indent, `*es_out = ${this.expr(s.value)};`);
                    } else {
                        this.line(indent, `*es_out = *${this.expr(s.value)};`);
                    }
                    this.line(indent, 'return;');
                    break;
                }
                // The answer first (the strings it makes are made by now), then every string this function holds let go.
                const value = !s.value ? null : isRef(s.value.type) ? this.strOwned(s.value) : this.expr(s.value);
                if (this.refLocals.length > 0 || this.temps.length > 0) {
                    const r = `es_r${this.counters++}`;
                    if (s.value) this.line(indent, `${decl(cType(s.value.type), r)} = ${value};`);
                    this.releaseTemps(indent);
                    for (const l of this.refLocals) this.line(indent, `${refFns(l.type).release}(${cName(l)});`);
                    this.line(indent, s.value ? `return ${r};` : 'return;');
                    break;
                }
                this.line(indent, value !== null ? `return ${value};` : 'return;');
                break;
            // A row loop IS the C for-loop, so these need no translation.
            case 'continue': this.line(indent, 'continue;'); break;
            case 'break': this.line(indent, 'break;'); break;
            case 'assign': {
                const counted = s.target.p === 'local' ? this.fast.find((f) => f.v === (s.target as { id: number }).id) : undefined;
                if (counted) {
                    // The loop's step: a uint32_t index beside the counter moves with it.
                    this.writeLocal(this.local(counted.v), s.value, s, indent);
                    if (!counted.own) this.line(indent, `${counted.k}++;`);
                    break;
                }
                if (s.target.p === 'local') {
                    const id = s.target.id;
                    const k = this.shadows.map((m) => m.get(id)).filter((x): x is string => x !== undefined).pop();
                    const c = k ? stepOf(s, id) : null;
                    if (k && c !== null) {
                        if (this.heldShadow(id) !== k) this.line(indent, `${cName(this.local(id))} = ${this.expr(s.value)};`);
                        this.line(indent, `${k} += ${c}LL;`);
                        break;
                    }
                }
                if (s.target.p === 'local') {
                    const l = this.local(s.target.id);
                    if (this.moved.has(l.id) && s.value.e === 'index') {
                        this.line(indent, `${cName(l)} = ${this.rawRead(s.value)};`);
                        break;
                    }
                    this.writeLocal(l, s.value, s, indent);
                    break;
                }
                const member = this.member(s.target);
                if (member) {
                    this.line(indent, `${member} = ${this.expr(s.value)};`);
                    break;
                }
                const { addr, leaf } = this.address(s.target.base, s.target.path);
                const want = leaf.enc === 'bool8' ? BOOL : F64;
                this.line(indent,
                    `${STORE[leaf.enc]}(${addr}, ${coerce(this.expr(s.value), s.value.type, want)});`);
                break;
            }
            case 'do':
                if (isRef(s.value.type)) this.line(indent, `${refFns(s.value.type).release}(${this.strOwned(s.value)});`);
                else this.line(indent, s.value.type.k === 'void' ? `${this.expr(s.value)};` : `(void)${this.expr(s.value)};`);
                break;
            case 'store': {
                const a = this.arrayOf(s.arr);
                const x = this.access(s.arr, s.index);
                const v = s.value;
                // An element copied between arrays of one type goes over as it is
                // stored: converting it to a double and back gives the same bits.
                const movedFrom = v.e === 'read' && v.place.p === 'local' ? this.moved.get(v.place.id) : undefined;
                if ((v.e === 'index' && this.arrayOf(v.arr).elem === a.elem) || movedFrom === a.elem) {
                    {
                        const raw = v.e === 'index' ? this.rawRead(v) : cName(this.local((v as { place: { id: number } }).place.id));
                        this.line(indent, x.mode === 'direct' ? `${a.name}[${x.at}] = ${raw};`
                            : x.mode === 'shadow' ? `es_wrawk_${a.elem}(${a.name}, ${a.name}_len, ${x.at}, ${raw});`
                                : `es_wraw_${a.elem}(${a.name}, ${a.name}_len, ${x.at}, ${raw});`);
                        break;
                    }
                }
                if (x.mode === 'direct') {
                    this.line(indent, `es_sx_${a.elem}(${a.name}, ${x.at}, ${coerce(this.expr(v), v.type, F64)});`);
                    break;
                }
                if (x.mode === 'shadow') {
                    this.line(indent, `es_stk_${a.elem}(${a.name}, ${a.name}_len, ${x.at}, ${coerce(this.expr(v), v.type, F64)});`);
                    break;
                }
                // JS takes the index before the value: `a[g()] = f()` calls g first.
                const { pre, vals: [at, val] } = this.ordered([s.index, s.value], (c, x) => coerce(c, x.type, F64));
                this.line(indent, `${Emitter.seq(pre, `es_st_${a.elem}(${a.name}, ${a.name}_len, ${at}, ${val})`)};`);
                break;
            }
            case 'if': {
                let cond = coerce(this.expr(s.cond), s.cond.type, BOOL);
                if (this.temps.length > 0) {
                    // Its strings released before a branch can leave by return or break.
                    const c = `es_c${this.counters++}`;
                    this.line(indent, `int ${c} = ${cond};`);
                    this.releaseTemps(indent);
                    cond = c;
                }
                this.line(indent, `if (${cond}) {`);
                this.stmts(s.then, indent + 1);
                if (s.otherwise.length > 0) {
                    this.line(indent, '} else {');
                    this.stmts(s.otherwise, indent + 1);
                }
                this.line(indent, '}');
                break;
            }
            case 'emit':
                this.emitCommand(s, indent);
                break;
            case 'rowLoop':
                this.rowLoop(s, indent);
                break;
            case 'while':
                this.whileLoop(s, indent);
                break;
        }
    }

    /**
     * A command is four words written into the host's buffer and a counter
     * bumped — no call, and nothing read back. The `cap` guard is the
     * contract's: writing past it is forbidden, and the host is what sized it.
     */
    private emitCommand(s: Stmt & { s: 'emit' }, indent: number): void {
        const writer = s.channel.p === 'local'
            ? this.plan!.writers.find((w) => w.slot === this.plan!.slots.get(s.channel.p === 'local'
                ? s.channel.id : -1)?.slot)
            : undefined;
        if (writer) { this.emitEvent(s, writer.slot, indent); return; }
        const kind = s.record === 'despawn' ? 'ES_CMD_DESPAWN' : 'ES_CMD_REMOVE';
        const fields = ['a', 'b', 'c'];
        this.line(indent, 'if (es_cmd_n < es_cmd_cap) {');
        this.line(indent + 1, 'EsCmd *es_at = &es_cmd_buf[es_cmd_n];');
        this.line(indent + 1, `es_at->kind = ${kind}; /* ${s.record} */`);
        for (let i = 0; i < engine().abi.CMD_WORDS - 1; i++) {
            const a = s.args[i];
            const v = a ? coerce(this.expr(a), a.type, { k: 'entity' }) : '0u';
            this.line(indent + 1, `es_at->${fields[i]} = ${v};`);
        }
        this.line(indent + 1, 'es_cmd_n += 1u;');
        this.line(indent, '}');
    }

    /**
     * One payload appended: the writer's slot, then its fields in declared
     * order. Bounds-checked against the capacity the host set, and silent when
     * full for the same reason a command queue is — a system that overran would
     * otherwise write past a buffer it does not own.
     */
    private emitEvent(s: Stmt & { s: 'emit' }, slot: number, indent: number): void {
        const stride = s.args.length + 1;
        this.line(indent, `if (es_ev_n + ${stride}u <= es_ev_cap) {`);
        this.line(indent + 1, `double *es_rec = es_ev_buf + es_ev_n;`);
        this.line(indent + 1, `es_rec[0] = ${slot}.0;`);
        s.args.forEach((a, i) => {
            this.line(indent + 1, `es_rec[${i + 1}] = ${coerce(this.expr(a), a.type, F64)};`);
        });
        this.line(indent + 1, `es_ev_n += ${stride}u;`);
        this.line(indent, '}');
    }

    /**
     * The op EIR exists to keep: a strided walk of a packed row array.
     * One `es_u32` per component per row and no lookup — the host already did
     * the lookup once, in C++, which is where it is cheap.
     */
    private rowLoop(s: Stmt & { s: 'rowLoop' }, indent: number): void {
        if (s.query.p !== 'local') throw new Error('codegen: a rowLoop walks a query local');
        const slot = this.plan?.slots.get(s.query.id);
        if (!slot || slot.table !== 'query') throw new Error('codegen: that local is not a declared query');
        const q = this.plan!.queries[slot.slot]!;
        const d = this.depth++;
        const stride = 1 + q.length;
        const k = slot.slot;
        this.line(indent, '{');
        this.line(indent + 1,
            `const es_addr_t *es_rows${d} = (const es_addr_t *)ES_PTR(es_queries[${k}].rows);`);
        this.line(indent + 1, `const es_addr_t es_n${d} = es_queries[${k}].count;`);
        const par = this.outlined ? parallelRows(s) : null;
        if (par) {
            // Independent rows: the host's parallel-for runs a function of the
            // body over ranges of them, the values it reads carried in a job.
            const job = this.outline(s, par.lets, d, stride);
            this.lines.push('#if !defined(ES_ADDR_BASE)');
            this.line(indent + 1, `if (es_c->parallel != 0 && es_rows_enough((uint32_t)es_n${d}, ES_PARALLEL_MIN_ROWS)) {`);
            this.line(indent + 2, `${job.type} es_j${d};`);
            this.line(indent + 2, `es_j${d}.rows = es_rows${d};`);
            for (const c of job.captures) this.line(indent + 2, `es_j${d}.${c} = ${c};`);
            this.line(indent + 2, `((es_parallel_fn)(uintptr_t)es_c->parallel)(&es_j${d}, (uint32_t)es_n${d}, ${job.fn});`);
            this.line(indent + 1, '} else');
            this.lines.push('#endif');
            this.line(indent + 1, '{');
            this.rows(s, d, stride, 'es_addr_t', '0', `es_n${d}`, indent + 2);
            this.line(indent + 1, '}');
        } else {
            this.rows(s, d, stride, 'es_addr_t', '0', `es_n${d}`, indent + 1);
        }
        this.line(indent, '}');
        this.depth--;
    }

    /** The loop over rows `from` to `to` of `es_rows<d>`, binding each row and running the body. */
    private rows(s: Stmt & { s: 'rowLoop' }, d: number, stride: number, type: string, from: string, to: string, indent: number): void {
        const reads = new Set<number>();
        readsOf(s.body, reads);
        this.line(indent, `for (${type} es_i${d} = ${from}; es_i${d} < ${to}; ++es_i${d}) {`);
        this.line(indent + 1, `const es_addr_t *es_row${d} = es_rows${d} + es_i${d} * ${stride}u;`);
        if (s.entity !== null && reads.has(s.entity)) {
            this.line(indent + 1,
                `const uint32_t ${cName(this.local(s.entity))} = (uint32_t)es_row${d}[0];`);
        }
        s.binds.forEach((id, i) => {
            // A bound component nobody reads is not loaded. The row is still
            // strided past it, because the row's shape is the query's, not the
            // body's — dropping the load is free, dropping the column is not.
            if (!reads.has(id)) return;
            this.line(indent + 1,
                `unsigned char *${cName(this.local(id))} = ES_PTR(es_row${d}[${i + 1}]);`);
        });
        this.stmts(s.body, indent + 1);
        this.line(indent, '}');
    }

    /**
     * A row loop's body as a function a parallel-for calls with a range of rows:
     * a job struct carrying the rows and every value from outside the loop the
     * body reads, by value — the body writes none of them (parallel.ts).
     */
    private outline(s: Stmt & { s: 'rowLoop' }, lets: ReadonlySet<number>, d: number, stride: number): { type: string; fn: string; captures: string[] } {
        const n = this.outlined!.length;
        const type = `es_job_${this.sysTag}_${n}`;
        const fn = `es_body_${this.sysTag}_${n}`;
        const reads = new Set<number>();
        readsOf(s.body, reads);
        const own = new Set<number>([...lets, ...s.binds, ...(s.entity === null ? [] : [s.entity])]);
        const captured = [...reads].filter((id) => !own.has(id)).map((id) => this.local(id));
        const body = new Emitter(this.layout, this.offsets, this.plan);
        body.bind([...this.byId.values()]);
        body.depth = d;
        body.line(0, `typedef struct ${type} {`);
        body.line(1, 'const es_addr_t *rows;');
        for (const l of captured) body.line(1, `${decl(cType(l.type), cName(l))};`);
        body.line(0, `} ${type};`);
        body.line(0, `static void ${fn}(void *es_job, uint32_t es_lo, uint32_t es_hi) {`);
        body.line(1, `const ${type} *es_j = (const ${type} *)es_job;`);
        body.line(1, `const es_addr_t *es_rows${d} = es_j->rows;`);
        for (const l of captured) body.line(1, `${decl(cType(l.type), cName(l))} = es_j->${cName(l)};`);
        const bodyLocals = [...this.byId.values()].filter((l) => lets.has(l.id));
        body.declare(bodyLocals, reads, 1);
        body.rows(s, d, stride, 'uint32_t', 'es_lo', 'es_hi', 1);
        body.line(0, '}');
        body.line(0, '');
        this.outlined!.push(body.text);
        return { type, fn, captures: captured.map(cName) };
    }

    /** A module-level pure function: numbers in, one number out, no world. */
    fn(f: EirFn, facts: FnFacts | null = null): void {
        this.bind([...f.params, ...f.locals]);
        this.line(0, `${fnSignature(f)} {`);
        // An unread parameter or local is a warning, and generated code has none.
        const reads = new Set<number>();
        readsOf(f.body, reads);
        for (const p of f.params) {
            // An array is two C parameters, and code may use only one of them.
            if (p.type.k === 'array') this.line(1, `(void)${cName(p)}; (void)${cName(p)}_len;`);
            else if (!reads.has(p.id)) this.line(1, `(void)${cName(p)};`);
        }
        this.moved = movedLocals(f.body, (id) => {
            const t = this.byId.get(id)?.type;
            return t?.k === 'array' ? t.elem : null;
        });
        this.view = facts;
        this.refLocals = f.locals.filter((l) => isRef(l.type));
        const letGo = (): void => { for (const l of this.refLocals) this.line(1, `${refFns(l.type).release}(${cName(l)});`); };
        this.declare(f.locals, reads, 1);
        for (const id of storedObjects(f.body)) {
            const l = this.local(id);
            this.line(1, `${structC((l.type as { name: string }).name)} ${cName(l)}_st;`);
        }
        const spec = facts?.speculation ?? null;
        const mark = this.lines.length;
        // What a throw ends at: everything the function holds let go, and some value returned that no caller reads.
        const unwind = (): void => {
            if (!this.lines.slice(mark).some((l) => l.includes('goto es_unwind;'))) return;
            if (f.ret.k === 'void' || f.ret.k === 'struct') this.line(1, 'return;');
            this.line(0, 'es_unwind:');
            letGo();
            this.line(1, f.ret.k === 'void' || f.ret.k === 'struct' ? 'return;' : `return ${zeroOf(f.ret)};`);
        };
        if (!spec) {
            this.stmts(f.body, 1);
            if (f.ret.k === 'void') letGo();
            unwind();
            this.line(0, '}');
            this.line(0, '');
            return;
        }
        // The fast copy: speculated locals as int64, each guarded write checked.
        for (const id of spec.speculated) if (!this.moved.has(id)) this.line(1, `int64_t ${cName(this.local(id))}_s = 0;`);
        this.spec = spec;
        this.view = spec;
        this.stmts(f.body, 1);
        if (f.ret.k === 'void') { letGo(); this.line(1, 'return;'); }
        this.spec = null;
        // The plain copy, reached only where a guard failed.
        this.view = facts;
        this.landings = new Map(this.deopts);
        this.landingsAfter = new Map(this.deoptsAfter);
        this.stmts(f.body, 1);
        if (f.ret.k === 'void') letGo();
        unwind();
        this.landings = null;
        this.landingsAfter = null;
        this.line(0, '}');
        this.line(0, '');
    }

    /** `void es_sys_<Name>(uint32_t ctx)` — the one exported symbol. */
    system(sys: EirSystem): void {
        const plan = this.plan!;
        this.bind([...sys.params, ...sys.locals]);
        const reads = new Set<number>();
        readsOf(sys.body, reads);
        const bound = new Set<number>();
        loopBound(sys.body, bound);

        this.outlined = [];
        this.sysTag = cSymbol(sys.name);
        const head = this.lines.length;
        this.line(0, `ES_EXPORT void ${cSymbol(sys.name)}(es_addr_t es_ctx) {`);
        this.line(1, 'const EsSysCtx *es_c = (const EsSysCtx *)ES_PTR(es_ctx);');
        if (plan.queries.length > 0) {
            this.line(1, 'const EsQueryRows *es_queries = (const EsQueryRows *)ES_PTR(es_c->queries);');
        }
        const usesRes = sys.params.some((p) => plan.slots.get(p.id)?.table === 'res' && reads.has(p.id));
        if (usesRes) {
            this.line(1, 'const es_addr_t *es_resources = (const es_addr_t *)ES_PTR(es_c->resources);');
        }
        // A send is an event record (a deferred call is one); anything else on a
        // channel is a command record, and only those need the command buffer.
        const sends = plan.writers.length > 0 && hasEmit(sys.body, (e) => e.record === 'send');
        const emits = plan.channels.length > plan.writers.length && hasEmit(sys.body, (e) => e.record !== 'send');
        if (emits) {
            this.line(1, 'EsCmd *es_cmd_buf = (EsCmd *)ES_PTR(es_c->cmdBuf);');
            this.line(1, 'const uint32_t es_cmd_cap = (uint32_t)es_c->cmdCap;');
            this.line(1, 'uint32_t *es_cmd_at = (uint32_t *)ES_PTR(es_c->cmdCount);');
            this.line(1, 'uint32_t es_cmd_n = *es_cmd_at;');
        }
        if (sends) {
            this.line(1, 'const EsEventOut *es_ev = (const EsEventOut *)ES_PTR(es_c->events);');
            this.line(1, 'double *es_ev_buf = (double *)ES_PTR(es_ev->buf);');
            this.line(1, 'const uint32_t es_ev_cap = (uint32_t)es_ev->cap;');
            this.line(1, 'uint32_t *es_ev_at = (uint32_t *)ES_PTR(es_ev->count);');
            this.line(1, 'uint32_t es_ev_n = *es_ev_at;');
        }
        if (plan.queries.length === 0 && !usesRes && !emits && !sends) this.line(1, '(void)es_c;');
        // A resource base is one indirection, resolved once at entry rather than
        // per row: the host already put the address in the table.
        for (const p of sys.params) {
            const slot = plan.slots.get(p.id);
            if (slot?.table !== 'res' || !reads.has(p.id)) continue;
            this.line(1, `unsigned char *${cName(p)} = ES_PTR(es_resources[${slot.slot}]);`);
        }
        this.declare(sys.locals.filter((l) => !bound.has(l.id)), reads, 1);
        this.stmts(sys.body, 1);
        if (emits) this.line(1, '*es_cmd_at = es_cmd_n;');
        if (sends) this.line(1, '*es_ev_at = es_ev_n;');
        this.line(0, '}');
        this.line(0, '');
        // The outlined bodies before the function that hands them out.
        // Only a host that addresses by pointer hands a loop out, so only it has them.
        if (this.outlined.length > 0) {
            this.lines.splice(head, 0, '#if !defined(ES_ADDR_BASE)', ...this.outlined.flatMap((t) => t.split('\n')), '#endif');
        }
        this.outlined = null;
    }

    /**
     * Function-scope locals. A declared local nobody reads would draw a warning,
     * and a warning in generated code is a warning nobody will ever read — so it
     * is spelled `(void)` here rather than silenced at the compiler.
     */
    private declare(locals: readonly Local[], reads: ReadonlySet<number> | null, indent: number): void {
        for (const l of locals) {
            const moved = this.moved.get(l.id);
            if (moved) {
                this.line(indent, `${ARRAY_C[moved as ArrayElem]} ${cName(l)} = 0;`);
                continue;
            }
            this.line(indent, this.intLocal(l.id) ? `int64_t ${cName(l)} = 0;` : `${decl(cType(l.type), cName(l))} = ${zeroOf(l.type)};`);
            if (reads && !reads.has(l.id)) this.line(indent, `(void)${cName(l)};`);
        }
    }
}

// =============================================================================
// the module
// =============================================================================

/**
 * Emit C for the given systems. The caller decides which — `verifySystem` has to
 * have passed first, because this lowering is total over VALID EIR and its
 * reaction to invalid EIR is to throw, which is the right reaction to a compiler
 * bug and the wrong one to a source file outside the subset.
 */
export function emitC(
    module: EirModule,
    layout: AbiLayout,
    systems: readonly EirSystem[],
    /** `sizeof(es_addr_t)` where this artifact will run: 4 for a host owning one
     *  block it addresses by offset, 8 where an address is a pointer. The machine
     *  and not the contract, so it is mixed into the handshake and not into the
     *  offsets — the digest is what refuses a 32-bit module to a 64-bit host. */
    addressBytes: 4 | 8 = 4,
): CModule {
    const offsets = new Map<string, number>();
    const plans = systems.map((s) => planFor(s));
    const bodies: string[] = [];

    // Module functions first: a system may call one, and C wants it declared
    // before the call. Only the ones still reachable after the inliner ran are
    // emitted, because an unreferenced static would warn.
    const called = calledFns(module, systems);
    // The object shapes they hold by value, then each declared: a helper compiled whole may call another, or itself.
    const shown = JSON.stringify(called.map((name) => module.fns.get(name)!));
    // All held by value, when any is used: one may hold another, and a typedef nothing names costs nothing.
    const shapes = shown.includes('"k":"struct"') ? [...(module.structs?.values() ?? [])].filter((d) => !d.boxed) : [];
    if (shapes.length > 0) bodies.push(...structTypedefs(shapes));
    if (called.length > 0) bodies.push(...called.map((name) => `${fnSignature(module.fns.get(name)!)};`), '');
    // What the range analysis proves of them: int64 locals and untested accesses, as in a module of functions.
    // A helper holding an engine's string (which the SSA does not take) is emitted without them.
    let facts: ReadonlyMap<string, FnFacts> = new Map();
    try {
        facts = moduleFacts(new Map(called.map((name) => [name, module.fns.get(name)!])));
    } catch (e) {
        if (!(e instanceof Error) || !e.message.startsWith('ssa: ')) throw e;
    }
    // Strings and arrays a helper holds run on the language runtime, written into this unit with the literals.
    const counted = /"k":"(string|list|obj)"/.test(shown);
    const literals = new Map<string, string>();
    const helpers: string[] = [];
    for (const name of called) {
        const e = new Emitter(layout, offsets, null);
        e.literals = literals;
        e.structDefs = module.structs ?? new Map();
        e.fn(module.fns.get(name)!, facts.get(name) ?? null);
        helpers.push(e.text);
    }
    if (counted) {
        bodies.unshift(refRuntime(), ...(shown.includes('"k":"string"') ? [stringRuntime()] : []),
            ...(shown.includes('"k":"list","elem":{"k":"f64"}') ? [listRuntime()] : []), '#ifdef ES_REF_COUNT', 'long es_ref_live = 0;', '#endif',
            ...moduleState(literals), '');
    }
    bodies.push(...helpers);
    // The state's size and its writer, and where the loader sets the stack's limits, whose base the state is.
    const moduleExports = counted ? ['es_state_bytes', 'es_state_init', 'emscripten_stack_set_limits'] : [];
    systems.forEach((sys, i) => {
        const e = new Emitter(layout, offsets, plans[i]!);
        e.system(sys);
        bodies.push(e.text);
    });

    const manifest = emitManifest(systems, plans);
    const strings = stringsOf(module, systems);
    const calls = plans.flatMap((p) => p.writers)
        .map((w) => module.calls?.get(w.event))
        .filter((c): c is CallSite => c !== undefined);
    const handshake = abiHandshake(module.comps, plans, addressBytes, strings, calls);
    const contractWords = [
        ['es_module_contract_lo', handshake.moduleContract.slice(8)],
        ['es_module_contract_hi', handshake.moduleContract.slice(0, 8)],
    ] as const;
    const macros = [...offsets].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `#define ${k} ${v}u`);
    const offsetsHeader = [
        '/* GENERATED by @estella/compiler — do not edit. */',
        '/* Field offsets from EHT, for the systems this program compiled. The',
        '   engine side asserts its own offsetof against these: a disagreement is',
        '   a read of a DIFFERENT FIELD, not an error. */',
        '#ifndef ESTELLA_OFFSETS_H',
        '#define ESTELLA_OFFSETS_H',
        '',
        ...macros,
        '',
        '#endif /* ESTELLA_OFFSETS_H */',
        '',
    ].join('\n');
    const source = [
        '/* GENERATED by @estella/compiler — do not edit. */',
        '/* This file calls the engine zero times, and holds no data of its own. */',
        '#include "estella_abi.h"',
        '#include "estella_offsets.h"',
        '',
        // Functions rather than a constant: a module sharing the engine's
        // memory may carry no data section, and both roads compile this file.
        '/* Which BUILD this is, for a loader holding the sidecar written beside',
        '   it. The two digests above answer "is this engine right" and "are the',
        '   project shapes right"; neither answers "are these two the same pair". */',
        ...contractWords.map(([name, hex]) => `ES_EXPORT uint32_t ${name}(void) { return 0x${hex}u; }`),
        '',
        ...bodies,
    ].join('\n');
    const decls = [
        '/* GENERATED by @estella/compiler — do not edit. */',
        '/* The static half: what this module is, for a host that reads it out of',
        '   the artifact rather than out of a manifest beside it. Separate because',
        '   a wasm module sharing the ENGINE\'s memory must carry no data section —',
        '   its bytes would land at a link-time address the engine already owns. */',
        '#include "estella_abi.h"',
        '',
        '/* What this module baked in about the engine it was built for. A',
        '   host compares before it maps anything — a mismatch is not a wrong',
        '   answer, it is a read of a different field. The address width belongs',
        '   to the MACHINE, so it mixes in here rather than in the compiler and a',
        '   32-bit artifact cannot load into a 64-bit host. */',
        `#define ES_ABI_ENGINE_DIGEST 0x${handshake.engineAbi}ULL`,
        'ES_EXPORT const uint64_t es_abi_hash =',
        `    ES_ABI_ENGINE_DIGEST ^ (${ADDR_MIX}ULL * (uint64_t)sizeof(es_addr_t));`,
        '',
        ...systems.map((s) => `ES_EXPORT void ${cSymbol(s.name)}(es_addr_t es_ctx);`),
        '',
        ...manifest,
    ].join('\n');

    return {
        header: runtimeHeader(),
        offsets: offsetsHeader,
        source,
        decls,
        link: LINK_UNIT,
        // With the state's two functions where a helper holds strings or arrays (see moduleState).
        symbols: [...systems.map((s) => cSymbol(s.name)), ...contractWords.map(([name]) => name), ...moduleExports],
        strings,
        calls,
        handshake,
    };
}

/** The string literals the emitted code holds, sorted and once each. */
function stringsOf(module: EirModule, systems: readonly EirSystem[]): string[] {
    const out = new Set<string>();
    const expr = (e: Expr): void => {
        switch (e.e) {
            case 'str': out.add(e.value); break;
            case 'bin': case 'logic': expr(e.l); expr(e.r); break;
            case 'neg': case 'not': expr(e.v); break;
            case 'select': expr(e.cond); expr(e.then); expr(e.otherwise); break;
            case 'call': case 'strop': case 'lop': case 'oop': for (const a of e.args) expr(a); break;
            case 'index': expr(e.index); break;
            case 'object': for (const [, v] of e.fields) expr(v); break;
            default: break;
        }
    };
    const stmts = (list: readonly Stmt[]): void => {
        for (const s of list) {
            switch (s.s) {
                case 'let': expr(s.value); break;
                case 'assign': expr(s.value); break;
                case 'store': expr(s.index); expr(s.value); break;
                case 'do': expr(s.value); break;
                case 'return': if (s.value) expr(s.value); break;
                case 'emit': for (const a of s.args) expr(a); break;
                case 'if': expr(s.cond); stmts(s.then); stmts(s.otherwise); break;
                case 'rowLoop': stmts(s.body); break;
                case 'while': expr(s.cond); stmts(s.body); break;
                default: break;
            }
        }
    };
    for (const name of calledFns(module, systems)) stmts(module.fns.get(name)!.body);
    for (const sys of systems) stmts(sys.body);
    return [...out].sort();
}

/** The link unit: the same for every module, as everything it names is the module's ABI. */
const LINK_UNIT = `/* GENERATED by @estella/compiler — do not edit. */
/* For a host that links this module into the app rather than loading it: the
   symbols a loader would have read out of a library, handed over at load time. */
#include "estella_abi.h"

extern const uint64_t es_abi_hash;
extern const EsSystemDecl es_systems[];
extern const uint32_t es_system_count;
uint32_t es_module_contract_lo(void);
uint32_t es_module_contract_hi(void);

/* Defined by the host. */
void es_aot_register_linked(const uint64_t *hash, const EsSystemDecl *systems, const uint32_t *count,
                            uint32_t (*contract_lo)(void), uint32_t (*contract_hi)(void));

void es_link_systems(void);
void es_link_systems(void) {
    es_aot_register_linked(&es_abi_hash, es_systems, &es_system_count,
                           es_module_contract_lo, es_module_contract_hi);
}

#if defined(__GNUC__) || defined(__clang__)
/* Before main, so before any script asks to install the module. */
__attribute__((constructor)) static void es_link_systems_at_load(void) { es_link_systems(); }
#endif
`;

/**
 * The table a host walks to call these systems: each one's symbol, and the
 * component and resource NAMES its ctx tables have to be filled from. Without it
 * every host writes the same list a second time, and the second list is the one
 * that goes stale.
 */
function emitManifest(systems: readonly EirSystem[], plans: readonly SysPlan[]): string[] {
    const out: string[] = ['/* The systems in this file, and what each one needs filled in. */'];
    const rows: string[] = [];
    systems.forEach((sys, i) => {
        const plan = plans[i]!;
        const tag = cSymbol(sys.name);
        plan.queries.forEach((args, k) => {
            out.push(`static const char *const ${tag}_q${k}_comps[] = { `
                + `${args.map((a) => JSON.stringify(a.comp)).join(', ')} };`);
            out.push(`static const unsigned char ${tag}_q${k}_mut[] = { `
                + `${args.map((a) => (a.mut ? '1u' : '0u')).join(', ')} };`);
        });
        if (plan.queries.length > 0) {
            const entries = plan.queries.map((args, k) =>
                `{ ${tag}_q${k}_comps, ${tag}_q${k}_mut, ${args.length}u }`);
            out.push(`static const EsQueryDecl ${tag}_queries[] = { ${entries.join(', ')} };`);
        }
        if (plan.resources.length > 0) {
            out.push(`static const char *const ${tag}_resources[] = { `
                + `${plan.resources.map((r) => JSON.stringify(r.name)).join(', ')} };`);
            out.push(`static const unsigned char ${tag}_resources_mut[] = { `
                + `${plan.resources.map((r) => (r.mut ? '1u' : '0u')).join(', ')} };`);
        }
        // C has no zero-length array, so an empty table is a null pointer and a
        // count of zero — which is also what a host would check anyway.
        rows.push(`    { ${JSON.stringify(sys.name)}, ${tag}, `
            + `${plan.queries.length > 0 ? `${tag}_queries` : 'NULL'}, `
            + `${plan.resources.length > 0 ? `${tag}_resources` : 'NULL'}, `
            + `${plan.resources.length > 0 ? `${tag}_resources_mut` : 'NULL'}, `
            + `${plan.queries.length}u, ${plan.resources.length}u },`);
    });
    out.push('');
    out.push('ES_EXPORT const EsSystemDecl es_systems[] = {');
    out.push(...rows);
    out.push('};');
    out.push(`ES_EXPORT const uint32_t es_system_count = ${systems.length}u;`);
    out.push('');
    return out;
}

/** Module functions still called after the inliner ran, in declaration order. */
function calledFns(module: EirModule, systems: readonly EirSystem[]): string[] {
    const want = new Set<string>();
    const visitExpr = (e: Expr): void => {
        switch (e.e) {
            case 'call':
                if (e.target.k === 'fn' && !want.has(e.target.name)) {
                    want.add(e.target.name);
                    const def = module.fns.get(e.target.name);
                    if (def) visit(def.body);
                }
                for (const a of e.args) visitExpr(a);
                break;
            case 'bin': case 'logic': visitExpr(e.l); visitExpr(e.r); break;
            case 'neg': case 'not': visitExpr(e.v); break;
            case 'select': visitExpr(e.cond); visitExpr(e.then); visitExpr(e.otherwise); break;
            case 'index': visitExpr(e.index); break;
            case 'object': for (const [, v] of e.fields) visitExpr(v); break;
            default: break;
        }
    };
    const visit = (stmts: readonly Stmt[]): void => {
        for (const s of stmts) {
            switch (s.s) {
                case 'let': case 'assign': visitExpr(s.value); break;
                case 'store': visitExpr(s.index); visitExpr(s.value); break;
                case 'do': visitExpr(s.value); break;
                case 'return': if (s.value) visitExpr(s.value); break;
                case 'emit': for (const a of s.args) visitExpr(a); break;
                case 'if': visitExpr(s.cond); visit(s.then); visit(s.otherwise); break;
                case 'rowLoop': visit(s.body); break;
                case 'while': visitExpr(s.cond); visit(s.body); break;
            }
        }
    };
    for (const sys of systems) visit(sys.body);
    // Declaration order, so a helper that calls a helper is defined first.
    return [...module.fns.keys()].filter((n) => want.has(n));
}


/**
 * What a module DECLARES, as a host or a runtime reads it — one mapping, where
 * there were two. Structurally typed rather than against the SDK's
 * `AotSystemDecl`: naming that type would pull the whole runtime in here.
 */
export interface ModuleDeclaration {
    readonly name: string;
    readonly symbol: string;
    readonly queries: { comp: string; mut: boolean }[][];
    readonly resources: { name: string; mut: boolean; fields?: string[] }[];
    readonly readers: { slot: number; event: string; fields: string[] }[];
    readonly writers: { slot: number; event: string; fields: string[] }[];
    /** Whether the body appends a command record, which a host has to flush. */
    readonly commands: boolean;
}

export function moduleDeclarations(
    module: EirModule,
    systems: readonly EirSystem[],
): ModuleDeclaration[] {
    const fieldsOf = (table: ReadonlyMap<string, CompShape>, name: string): string[] =>
        [...(table.get(name)?.fields.keys() ?? [])];
    return systems.map((sys) => {
        const plan = planFor(sys);
        return {
            name: sys.name,
            symbol: cSymbol(sys.name),
            queries: plan.queries.map((q) => q.map((a) => ({ comp: a.comp, mut: a.mut }))),
            // An ENGINE resource's shape is `engineAbi`'s; only a project's own
            // travels here, because only the build knows its field order.
            resources: plan.resources.map((r) => (module.userResources.has(r.name)
                ? { name: r.name, mut: r.mut, fields: fieldsOf(module.comps, r.name) }
                : { name: r.name, mut: r.mut })),
            readers: plan.readers.map((r) => ({
                slot: r.slot, event: r.event, fields: fieldsOf(module.events, r.event),
            })),
            writers: plan.writers.map((w) => ({
                slot: w.slot, event: w.event, fields: fieldsOf(module.events, w.event),
            })),
            commands: writesCommands(sys, plan),
        };
    });
}

/**
 * Whether this system appends a COMMAND record — an emit that is not an event.
 *
 * The BODY, not the declaration: taking `Commands()` and never despawning
 * writes nothing, and refusing on the channel would send a system back to the
 * interpreter for a promise it does not make.
 */
function writesCommands(sys: EirSystem, plan: SysPlan): boolean {
    const writerSlots = new Set(plan.writers.map((w) => w.slot));
    const isCommand = (channel: Place): boolean => {
        if (channel.p !== 'local') return true;
        const at = plan.slots.get(channel.id);
        return at === undefined || at.table !== 'channel' || !writerSlots.has(at.slot);
    };
    const walk = (body: readonly Stmt[]): boolean => body.some((s) => {
        if (s.s === 'emit') return isCommand(s.channel);
        if (s.s === 'rowLoop' || s.s === 'while') return walk(s.body);
        if (s.s === 'if') return walk(s.then) || walk(s.otherwise);
        return false;
    });
    return walk(sys.body);
}

/** Whether any statement in `list`, at any depth, is one of `set`. */
function holdsAny(list: readonly Stmt[], set: { has(s: Stmt): boolean }): boolean {
    return list.some((st) => set.has(st)
        || (st.s === 'if' && (holdsAny(st.then, set) || holdsAny(st.otherwise, set)))
        || ((st.s === 'while' || st.s === 'rowLoop') && holdsAny(st.body, set)));
}

/** `static double es_fn_name(double a_0, int b_1)` — a module function's C head. */
function fnSignature(f: EirFn): string {
    const params = f.params.map(paramDecl);
    // An object it returns goes into storage the caller hands over.
    if (f.ret.k === 'struct') {
        return `static void ${cFn(f.name)}(${[...params, `${structC(f.ret.name)} *es_out`].join(', ')})`;
    }
    return `static ${cType(f.ret)} ${cFn(f.name)}(${params.join(', ') || 'void'})`;
}

/** The object locals a body makes a new object for, each needing storage of its own. */
function storedObjects(stmts: readonly Stmt[], out: number[] = []): number[] {
    for (const s of stmts) {
        if (s.s === 'let' && s.value.type.k === 'struct' && (s.value.e === 'object' || s.value.e === 'call')) out.push(s.id);
        else if (s.s === 'if') { storedObjects(s.then, out); storedObjects(s.otherwise, out); }
        else if (s.s === 'while' || s.s === 'rowLoop') storedObjects(s.body, out);
    }
    return out;
}

// =============================================================================
// a module of functions — the language layer's backend, with no ECS in it
// =============================================================================

/** A module of plain functions as C: what `lowerModule` lowered. */
export interface CFunctionModule {
    /** `estella_lang.h`: the language runtime, and nothing of an engine's ABI. */
    readonly header: string;
    /** The functions; each export is a symbol of its own name, with C parameters and a C return. */
    readonly source: string;
    /** The exports' prototypes, for a C caller to include. */
    readonly decls: string;
    /** The exported symbols, in the order the exports were given. */
    readonly symbols: readonly string[];
}

/**
 * Names an export may not take as a C symbol: a C keyword, or a name the C
 * library declares in a header the module includes.
 */
const C_RESERVED = new Set([
    'auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do', 'double', 'else', 'enum', 'extern',
    'float', 'for', 'goto', 'if', 'inline', 'int', 'long', 'register', 'restrict', 'return', 'short', 'signed',
    'sizeof', 'static', 'struct', 'switch', 'typedef', 'union', 'unsigned', 'void', 'volatile', 'while',
    'abs', 'acos', 'asin', 'atan', 'atan2', 'cbrt', 'ceil', 'cos', 'cosh', 'exp', 'exp2', 'expm1', 'fabs', 'floor',
    'fma', 'fmax', 'fmin', 'fmod', 'frexp', 'hypot', 'ldexp', 'log', 'log10', 'log1p', 'log2', 'lround', 'modf',
    'nan', 'pow', 'remainder', 'round', 'sin', 'sinh', 'sqrt', 'tan', 'tanh', 'trunc', 'memcpy', 'memset',
    'strlen', 'main',
    // stdio.h, stdlib.h and string.h, which the runtime of strings, arrays and objects includes.
    'printf', 'fprintf', 'sprintf', 'snprintf', 'vprintf', 'vfprintf', 'vsprintf', 'vsnprintf', 'scanf', 'fscanf', 'sscanf',
    'puts', 'fputs', 'gets', 'fgets', 'putchar', 'putc', 'fputc', 'getchar', 'getc', 'fgetc', 'ungetc', 'fopen', 'freopen',
    'fclose', 'fflush', 'fread', 'fwrite', 'fseek', 'ftell', 'rewind', 'fgetpos', 'fsetpos', 'feof', 'ferror', 'clearerr',
    'perror', 'remove', 'rename', 'tmpfile', 'tmpnam', 'setbuf', 'setvbuf',
    'malloc', 'calloc', 'realloc', 'free', 'abort', 'exit', 'atexit', 'quick_exit', 'at_quick_exit', 'getenv', 'system',
    'atoi', 'atol', 'atoll', 'atof', 'strtod', 'strtof', 'strtold', 'strtol', 'strtoll', 'strtoul', 'strtoull', 'rand',
    'srand', 'qsort', 'bsearch', 'labs', 'llabs', 'div', 'ldiv', 'lldiv', 'mblen', 'mbtowc', 'wctomb', 'mbstowcs',
    'wcstombs', 'aligned_alloc', 'strcpy', 'strncpy', 'strcat', 'strncat', 'strcmp', 'strncmp', 'strchr', 'strrchr',
    'strstr', 'strtok', 'strspn', 'strcspn', 'strpbrk', 'strerror', 'strcoll', 'strxfrm', 'memmove', 'memcmp', 'memchr',
]);

/** The header a function module includes: the language runtime and no engine. */
export function moduleHeader(
    exact: EngineExactCoefficients | null = null,
    refs: { strings?: boolean; lists?: boolean; objects?: boolean; objectLists?: boolean; stringLists?: boolean } = {},
): string {
    const counted = refs.strings || refs.lists || refs.objects || refs.objectLists;
    return `/* GENERATED by @estella/compiler — do not edit. */
/* The language runtime: what a module of plain functions needs, and no engine. */
#ifndef ESTELLA_LANG_H
#define ESTELLA_LANG_H

${PRELUDE}${EXPORT_MACRO}
${mathRuntime(exact)}${counted ? refRuntime() : ''}${refs.strings ? stringRuntime() : ''}${refs.lists ? listRuntime() : ''}\
${refs.objects || refs.objectLists || refs.stringLists ? objectRuntime() : ''}${refs.objectLists ? objectListRuntime() : ''}${refs.stringLists ? stringListRuntime() : ''}
#endif /* ESTELLA_LANG_H */
`;
}

/**
 * The module's literals, and its state's two functions. Natively each literal is a static of its own. A module
 * sharing the engine's memory (ES_ENGINE_HEAP) holds no data: its literals are part of the state block its loader
 * puts above its stack, after the runtime's `es_state`, sized by es_state_bytes and written by es_state_init.
 */
function moduleState(literals: ReadonlyMap<string, string>): string[] {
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

/** The functions that may throw: a field of an object read or written, or a call to one that may. */
function throwingFunctions(fns: ReadonlyMap<string, EirFn>, undefStrings: boolean): Set<string> {
    const own = (f: EirFn): { fields: boolean; calls: string[] } => {
        let fields = false;
        const calls: string[] = [];
        JSON.stringify(f.body, (_k, v: unknown) => {
            const c = v as { e?: string; op?: string; target?: { k: string; name?: string } } | null;
            if (c && c.e === 'oop' && c.op !== 'same' && c.op !== 'isUndefined') fields = true;
            if (c && undefStrings && c.e === 'strop' && RECEIVES.has(c.op as StrOp)) fields = true;
            if (c && c.e === 'call' && c.target?.k === 'fn') calls.push(c.target.name!);
            return v;
        });
        return { fields, calls };
    };
    const of = new Map([...fns].map(([n, f]) => [n, own(f)]));
    const out = new Set([...of].filter(([, o]) => o.fields).map(([n]) => n));
    for (let grew = true; grew;) {
        grew = false;
        for (const [n, o] of of) if (!out.has(n) && o.calls.some((c) => out.has(c))) { out.add(n); grew = true; }
    }
    return out;
}

/** The functions `roots` call, transitively, the roots included, in a stable order. */
function reachableFns(fns: ReadonlyMap<string, EirFn>, roots: readonly string[]): EirFn[] {
    const seen = new Set<string>();
    const visit = (name: string): void => {
        if (seen.has(name)) return;
        const f = fns.get(name);
        if (!f) throw new Error(`codegen: no function '${name}'`);
        seen.add(name);
        JSON.stringify(f.body, (_k, v: unknown) => {
            const call = v as { e?: string; target?: { k: string; name?: string } } | null;
            if (call && call.e === 'call' && call.target?.k === 'fn') visit(call.target.name!);
            return v;
        });
    };
    roots.forEach(visit);
    return [...fns.values()].filter((f) => seen.has(f.name));
}

/**
 * C for a module of functions: each export under its own name, as a C function
 * a caller links or loads, every function it calls beside it as a static. No
 * context block, no offsets, no handshake — the parameters are the interface.
 */
export function emitModuleC(
    fns: ReadonlyMap<string, EirFn>,
    exports: readonly string[],
    structs: ReadonlyMap<string, StructDef> = new Map(),
): CFunctionModule {
    return withAnyEngine(() => {
        for (const name of exports) {
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || C_RESERVED.has(name)) {
                throw new Error(`codegen: '${name}' cannot be a C symbol; rename the export`);
            }
        }
        const reached = reachableFns(fns, exports);
        const trig = JSON.stringify(reached.map((f) => f.body)).match(/"fn":"(sin|cos)"/);
        const exact = trig ? engine().exact.coefficients : null;
        const layout: AbiLayout = { comps: new Map(), resources: new Map() };
        const offsets = new Map<string, number>();
        // What the range analysis proves decides int64 locals and untested accesses.
        const facts = moduleFacts(fns);
        const pure = pureFunctions(fns);
        // What the module holds: its functions, and the shapes held by reference, whose fields may be arrays.
        const boxedDefs = [...structs.values()].filter((d) => d.boxed);
        const shown = JSON.stringify([reached, boxedDefs]);
        const strings = shown.includes('"k":"string"');
        const lists = shown.includes('"k":"list","elem":{"k":"f64"}');
        const objectLists = shown.includes('"k":"list","elem":{"k":"obj"');
        const stringLists = shown.includes('"k":"list","elem":{"k":"string"');
        const objects = objectLists || shown.includes('"k":"obj"');
        const counted = strings || lists || objects;
        const throwers = throwingFunctions(fns, stringLists);
        const literals = new Map<string, string>();
        const bodies = reached.map((f) => {
            const e = new Emitter(layout, offsets, null);
            e.pure = pure;
            e.literals = literals;
            e.throwers = throwers;
            e.undefStrings = stringLists;
            e.structDefs = structs;
            e.fn(f, facts.get(f.name) ?? null);
            return e.text;
        });
        const exported = exports.map((name) => {
            const f = fns.get(name)!;
            const params = f.params.map(paramDecl).join(', ');
            const args = f.params.map((p) => (p.type.k === 'array' ? `${cName(p)}, ${cName(p)}_len` : cName(p)));
            // An object comes back by value: the caller's C, not this module's storage.
            if (f.ret.k === 'struct') {
                const T = structC(f.ret.name);
                return {
                    head: `ES_EXPORT ${T} ${name}(${params || 'void'})`,
                    body: `{ ${T} r; ${cFn(f.name)}(${[...args, '&r'].join(', ')}); return r; }`,
                };
            }
            // A throw is the caller's to take with es_take_thrown; what the call returns then is no value.
            const call = `${cFn(f.name)}(${args.join(', ')})`;
            return { head: `ES_EXPORT ${cType(f.ret)} ${name}(${params || 'void'})`, body: f.ret.k === 'void' ? `{ ${call}; }` : `{ return ${call}; }` };
        });
        const typedefs = structTypedefs([...structs.values()]);
        // Literals are statics whose count is never touched: no data a module owns changes.
        const statics = moduleState(literals);
        const source = [
            '/* GENERATED by @estella/compiler — do not edit. */',
            '#include "estella_lang.h"',
            '',
            ...(counted ? ['#ifdef ES_REF_COUNT', 'long es_ref_live = 0;', '#endif', ...statics, ''] : []),
            ...typedefs,
            // Declared first, so one function may call another written after it.
            ...reached.map((f) => `${fnSignature(f)};`),
            '',
            ...bodies,
            ...exported.map((x) => `${x.head} ${x.body}`),
            ...(strings ? ['', STRING_EXPORTS] : []),
            ...(lists ? ['', LIST_EXPORTS] : []),
            ...(objects || stringLists ? ['', objectExports(boxedDefs.map((d) => (d.fields.some(([, t]) => isRef(t)) ? `es_drop_${d.name}` : null)))] : []),
            // An array put in an object's field, counted by it.
            ...(objects && strings ? ['ES_EXPORT void es_obj_put_str(void *o, uint32_t k, es_str *v) { es_str **at = (es_str **)((unsigned char *)o + 16u + 8u * k); es_str *old = *at; *at = es_retain(v); es_release(old); }'] : []),
            ...(objects && lists ? ['ES_EXPORT void es_obj_put_list(void *o, uint32_t k, es_list *v) { es_list **at = (es_list **)((unsigned char *)o + 16u + 8u * k); es_list *old = *at; *at = es_list_retain(v); es_list_release(old); }'] : []),
            ...(objects && stringLists ? ['ES_EXPORT void es_obj_put_slist(void *o, uint32_t k, es_slist *v) { es_slist **at = (es_slist **)((unsigned char *)o + 16u + 8u * k); es_slist *old = *at; *at = es_slist_retain(v); es_slist_release(old); }'] : []),
            ...(objects && objectLists ? ['ES_EXPORT void es_obj_put_olist(void *o, uint32_t k, es_olist *v) { es_olist **at = (es_olist **)((unsigned char *)o + 16u + 8u * k); es_olist *old = *at; *at = es_olist_retain(v); es_olist_release(old); }'] : []),
            ...(objectLists ? ['', OBJECT_LIST_EXPORTS] : []),
            ...(stringLists ? ['', STRING_LIST_EXPORTS] : []),
            '',
        ].join('\n');
        const decls = [
            '/* GENERATED by @estella/compiler — do not edit. */',
            '#include "estella_lang.h"',
            '',
            ...typedefs,
            ...(strings ? [STRING_DECLS] : []),
            ...(lists ? [LIST_DECLS] : []),
            ...(objects || stringLists ? [OBJECT_DECLS] : []),
            ...(stringLists ? [STRING_LIST_DECLS] : []),
            ...(objects && strings ? ['ES_EXPORT void es_obj_put_str(void *o, uint32_t k, es_str *v);'] : []),
            ...(objects && lists ? ['ES_EXPORT void es_obj_put_list(void *o, uint32_t k, es_list *v);'] : []),
            ...(objects && stringLists ? ['ES_EXPORT void es_obj_put_slist(void *o, uint32_t k, es_slist *v);'] : []),
            ...(objects && objectLists ? ['ES_EXPORT void es_obj_put_olist(void *o, uint32_t k, es_olist *v);'] : []),
            ...(objectLists ? [OBJECT_LIST_DECLS] : []),
            ...exported.map((x) => `${x.head};`),
            '',
        ].join('\n');
        return { header: moduleHeader(exact, { strings, lists, objects, objectLists, stringLists }), source, decls, symbols: [...exports] };
    });
}
