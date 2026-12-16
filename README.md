# Estella compiler core

Compiles a typed subset of TypeScript to C that an engine links in or loads.
The pipeline is: TypeScript (through the real `tsc` checker) → EIR → verifier →
C, with a reference interpreter over the same EIR as the correctness oracle.

## Two layers

**The language** (`@estella/compiler-core/lang`) compiles a module of plain
functions, and needs no engine:

```ts
import { lowerModule, emitModuleC } from '@estella/compiler-core/lang';

const { fns, exports, diagnostics } = lowerModule(['kernels.ts']);
const c = emitModuleC(fns, exports);   // c.header, c.source, c.decls
```

Each exported function becomes a C function of the same name, with C
parameters and a C return (`number` → `double`, `boolean` → `int`), and the
functions it calls beside it. A function the layer does not cover yet is left
out with a diagnostic saying why; the rest still compile. Today that layer is
numbers, booleans, `const`/`let`, `if`/`else`, `return`, calls between the
module's functions and the `Math` operations ECMAScript specifies exactly.
Loops, typed arrays and fixed-shape objects are next.

**The ECS dialect** (the package root) compiles `defineSystem` bodies against an
engine's components, queries and resources, built on the same EIR, verifier,
interpreter and C emitter.

| File | Layer |
|---|---|
| `eir.ts`, `verify.ts`, `interp.ts`, `inline.ts` | the IR and its checks; systems use the same statements and expressions |
| `frontend.ts` | `lowerModule` (language) and `lowerProgram` (ECS) share one lowerer |
| `codegen.ts` | `emitModuleC` (language) and `emitC` (ECS) share one emitter and one math runtime |
| `engine.ts`, `abi.ts`, `builtins.ts`, `moduleState.ts` | ECS dialect only |

## The ECS dialect

The ECS dialect owns no engine data. An engine hands over its facts once,
before anything is lowered:

```ts
import { installEngine, lowerProgram, builtinShapes } from '@estella/compiler-core';

installEngine(myEngineFacts);              // components, resources, ABI, exact trig
const lowered = lowerProgram(files, builtinShapes());
```

`EngineFacts` (in `src/engine.ts`) is everything the compiler asks an engine:

- `components` — each engine component's fields at the offsets its native struct puts them;
- `resources` — resource blocks, their layouts, and where a service question's bit lives;
- `abi` — the struct sizes of the system context, and the digests a loader compares;
- `exact` — the trig polynomial an interpreted and a compiled build must agree on bit for bit.

Estella installs its own facts from its SDK (`compiler/src/engineFacts.ts` in the
engine repository). This repository's tests install the small engine in
`tests/fixtureEngine.ts`.

## Tests

```sh
pnpm install
pnpm test        # needs a host C compiler; ESTELLA_NO_HOST_CC=1 declares there is none
pnpm typecheck
```

- `conformance.test.ts` — every subset feature, run by the interpreter and by node, compared;
- `subset.test.ts` — what falls outside the subset is refused with a line and a reason;
- `codegen.test.ts` — the emitted C, compiled by the host compiler, gives the same memory image as the interpreter.
- `module.test.ts` — the language layer with no engine: each export run as TypeScript, through the interpreter and as C, bit for bit.
