# Estella compiler core

Compiles a typed subset of TypeScript to C that an engine links in or loads.
The pipeline is: TypeScript (through the real `tsc` checker) → EIR → verifier →
C, with a reference interpreter over the same EIR as the correctness oracle.

## Use it

```sh
npm install                      # builds dist/cli.mjs
npx estella-compile kernels.ts --out dist/kernels            # WebAssembly + a JS wrapper
npx estella-compile kernels.ts --out native --target c       # C and a header
```

The wasm target writes `kernels.wasm` beside `kernels.js` and `kernels.d.ts`.
Import the wrapper as you imported `kernels.ts`: it has the same exports and
types. Each function the compiler covers runs as wasm, its typed arrays copied
into wasm memory, and back where it may have written one, so what it writes is
in your arrays, and its
strings copied in and out by code unit, and its `number[]` arrays copied in
and back out into your own arrays (length, holes and keys that are not
indices included; an array passed twice is one copy, and one handed back is
your array, not a new one), and its objects kept in arrays copied in once each
and written back into your own objects, what their fields hold included
(one returned is yours where you passed it in, two objects holding one array
still hold one, and a field of undefined throws JS's TypeError); every other
export is the original, compiled to JS beside it (`js/`). A call whose arrays
are not the typed arrays it was compiled for, whose arrays share bytes (two
views of one buffer, which copying would split), whose `number[]` holds
something other than numbers and holes, or whose objects have fields their
shape does not, runs the JS function, so the answer
is the same either way. The wrapper loads in Node and in browsers.

```ts
import { blend } from './dist/kernels/kernels.js';
blend(out, a, b, 0.25);                           // runs as wasm
```

The C target writes `kernels.c`, `kernels.h` and `estella_lang.h`: each export
a C function of its own name (an array is a pointer and a length, an object a
pointer to a struct the header declares). Build it with `CFLAGS` and
`compilerFlags(cc)`, and `openmpFlags(cc)` for parallel loops. The same is a
library call: `build({ files, out, target })` in `@estella/compiler-core/lang`.
The wasm target needs emcc: `--emcc`, `$EMCC`, `emcc` on `PATH`, or `$EMSDK`.

## Two layers

**The language** (`@estella/compiler-core/lang`) compiles a module of plain
functions, and needs no engine:

```ts
import { lowerModule, emitModuleC } from '@estella/compiler-core/lang';

const { fns, exports, diagnostics } = lowerModule(['kernels.ts']);
const c = emitModuleC(fns, exports);   // c.header, c.source, c.decls
```

Each exported function becomes a C function of the same name, and the
functions it calls beside it. A function the layer does not cover yet is left
out with a diagnostic saying why; the rest still compile. The layer covers:

- `number` (`double`), `boolean` (`int`), and functions that return nothing (`void`);
- `const`/`let`, one declared `let x: T;` and given its value later included, `if`/`else`, `for`, `while`, `do`/`while`, `break`, `continue`, `return`;
- the integer operators (`| & ^ ~ << >> >>>`) with JS's ToInt32 wrapping, and
  `Math.imul`, `Math.clz32`, `Math.fround` beside the other `Math` operations
  ECMAScript specifies exactly; `Math.min`/`max` with any number of arguments. The
  rest (`sin`, `hypot`, `pow`, `log`, ...) each JS answers its own way: a wasm build
  imports them from the JS it runs beside, to the bit what that JS answers, and C,
  which has none to ask, refuses them (`lowerModule`'s `besideJs`). `Math.max(...xs)`;
- `enum`, `const enum` and those of texts: a member is its value where it stands, and
  may name a field (`{ [Side.Left]: 3 }`, `by[side]`). The enum itself, as a value, is
  not there;
- typed array parameters (`Float64Array` … `Uint8ClampedArray`, passed as a
  pointer and a length): reads, writes and `.length`, an index outside the array
  reading NaN (JS: undefined) and writing nothing, a store converting as the
  constructor does. The two agree everywhere but in `===`/`!==` (undefined
  equals itself, NaN does not), so comparing two values that may both be such a
  read — as the range analysis decides, a parameter included when some call
  passes it one — is refused, and so is a string operation that may write one
  (JS writes "undefined") or take one as `slice`'s, `substring`'s or
  `endsWith`'s end (JS reads no end); a function that returns one returns NaN;
- objects of numbers, booleans and such objects, held by reference as JS holds
  them. In C, a shape a module holds nowhere longer than a call (in no array, no
  `let`, no union, made for no argument) is a plain struct, a parameter `Shape *`:
  a new one stands only where nothing else can hold it yet — a `const`'s value, a
  `return`, a field of another new object — and a function returns only an object it
  made, so the copy C makes is the object. A wasm build holds every shape by
  reference. A method written in an object (`{ run(x) { ... } }`) is a field that
  holds a function; one that uses `this` is refused, as are getters;
- `string`, as JS has it: UTF-16 code units (a lone surrogate stays one),
  immutable, `es_str *` in C and counted by reference. Literals, template
  strings, `+` and `+=` with numbers and booleans written as `String(x)` writes
  them (the shortest digits that read back, then JS's plain, fraction or
  exponent form), `.length`, `charCodeAt`, `charAt`, `s[i]`, `slice`, `substring`,
  `indexOf`, `lastIndexOf`, `includes`, `startsWith`, `endsWith`,
  `String.fromCharCode`, `codePointAt`, `fromCodePoint`, `for (const ch of s)` and
  `[...s]` by code point, and `=== !== < <= > >=` by code unit, each with
  ECMAScript's index rules. A parameter is borrowed unless the function writes it, a returned string is the
  caller's; a caller outside C makes one with `es_str_make`/`es_str_data` and
  lets go of one with `es_str_drop`. `at`, `split`, `replace` and
  `replaceAll` of a string, `trim`, `padStart`, `repeat` and their like are
  written in the language itself (`lib/text.ts`). `toUpperCase` and `toLowerCase`
  are Unicode's, letters that become several and a last sigma included: C has
  the tables (`runtime/case_tables.h`, `node tools/gen-case.mjs`), a wasm module
  asks its JS for what is not ASCII. The `toLocale` ones, which depend on whoever
  runs them, are refused; regular expressions are not there yet; a parallel loop takes no string.
  A string is built where it is: `s += x` adds to s's own units, with room for as
  many again, when nothing else holds that string, and makes a new one when
  something does; `a + b + c` is made once. A part of a string that is only read
  (`s[i] === ','`, `w = s.slice(a, b)` compared or joined, a number's text) is no
  string at all but a span: where its units are and how many. A number is written
  by the shortest-digits algorithm (Schubfach), bit for bit as `String(x)`;
- **Numbers from text and back**: `Number(x)` and `+x` of a number, a boolean, a
  string or nothing, `parseFloat`, `parseInt`, `x.toFixed(d)`, `x.toString(radix)`
  (`runtime/strnum.h`), to the bit what V8 answers. Where ECMAScript leaves the
  digits open (`parseInt` past 2^53 in a radix that is neither ten nor a power of
  two, `toString` past the point or past 2^53) another engine may differ in the last;
- `number[]`, as JS has it: `es_list *` in C, counted by reference and held
  by reference (two names for one array see each other's writes). Literals,
  `a[k]` read and written, `.length` read and written, `push`, `pop`,
  `slice`, `indexOf`, `includes`, `fill`, `new Array(n)`. A write past the end leaves holes,
  a key that is not an index (`a[-1]`, `a[1.5]`) is kept beside the elements
  as JS keeps it, and a compound write (`a[f()] += 1`) takes its array and
  key once. Undefined (a hole, a missing key, `pop` of an empty array) reads
  as NaN; writing at a key that may be NaN, and an end that may be one, are refused; a length that is
  none throws a RangeError. An element that may not be there is stored, or
  looked for, where TypeScript says it is: where it is not that throws a TypeError
  (`ModuleLowering.guarded`), as JS would put undefined among the numbers. Another
  difference: a write far past the end
  allocates every element in between, where JS keeps the array sparse. A
  caller outside C makes one with `es_list_alloc`/`es_list_data` and lets go
  of one with `es_list_drop`; a parallel loop takes no array;
- `string[]`, as JS has it (`es_slist *`): the array rules above, `indexOf`
  and `includes` by code unit. An element that is not there is undefined,
  held as one static string whose units are "undefined": joined, in a
  template, through `String()` or searched for it is the string
  "undefined", as JS makes it; compared it is itself only (`===` true only
  against undefined, `<` and the rest false); `s === undefined` asks for it;
  and a method of it (`.length`, `.charAt`, `.slice`, ...) throws JS's
  TypeError. `a + b` where neither side is surely a string (a number, or a
  string that may be undefined) is refused: JS adds those as numbers. A module
  without arrays of strings tests no string for it;
- **Functions as values**: arrow functions, function expressions, functions
  declared inside others and a module's own, kept in variables, fields, arrays and
  Maps, called, `f?.()`. What one takes from around it is shared as JS shares it, a
  loop's variable one a pass. `forEach`, `map`, `filter`, `some`, `every`, `find`,
  `findIndex`, `reduce` (with an initial value) and `sort`: stable, and where a
  comparison contradicts itself in an order of its own, as ECMAScript allows. Not
  yet: rest parameters, overloaded functions, a generic one or a method taken as a value;
  one does not cross to JS;
- **Types that hold themselves**, and values that hold each other: counted, and what
  only holds itself is found and let go of now and then (`runtime/cycle.h`), in a
  module whose types allow it. `es_module_collect()` does so at once;
- **Tuples and patterns**: `[number, string]` and the like, each element of its
  own type and there: held as an object of as many fields, an array again to JS.
  `const [a, , b] = t`, `{ x, y: z = 1 }`, a parameter written as a pattern,
  `[x, y] = [y, x]`, `[...t, 1]`. An element written, and one read of a tuple of
  several types, is at an index known in the source;
- **Typed arrays as values**: `new Float32Array(n)`, of an array or another typed
  array, kept in a field or a variable, returned, `set`, `fill`, `slice`,
  `subarray` (which shares its elements) and `for...of`. A parameter only read and
  written stays a pointer and a length; a `const` of one is read as fast. A length
  or an offset that is none throws a RangeError. Not a view of an `ArrayBuffer`;
- **Module variables**: `let` and `const` at the top of a file, of any type held
  here, read and written by functions; each is given its first
  value before the first call that needs one. `es_module_end()` puts them back
  and lets go of what they held. What statements at the top of a file change
  (`register('stone', 2)`) is changed here by running them too, in their order
  (`moduleNames.ts` changers); a variable one that does not compile may change is refused. In a wasm build they are apart from the JS module's, so the
  functions reaching a variable are compiled all together or not at all;
- **Exceptions**: `throw`, `try`, `catch` and `finally`, with a `return` or a jump out
  of any of them. What is thrown is a number, a string, a boolean or an `Error`
  (`TypeError`, `RangeError`, ...) with its `name` and `message`; what the language
  itself throws is caught as JS's error is, its message in words of its own. One
  that leaves the module reaches JS as JS would have it. A class that
  extends `Error` is caught, tested and thrown to JS as itself, where it is exported.
  Not yet: an error's `stack` and `cause`;
- **Generic functions and classes**: compiled once for each set of types they are
  used with (`uses.ts`), each as if written for those (`bound.ts`). Not from JS,
  which says no types, and not one that uses itself with an ever larger type;
- **Labels**: `break outer`, `continue outer`, and `break` out of a block by name;
- **Inheritance**: `extends`, `super(...)`, `super.m()`, `override`, `abstract`,
  `instanceof`, a generic class extended with its types said. Classes that extend one
  another are one shape with every field any has and the number of the one an object
  is of; a method more than one of them gives a body is picked by that number. An
  object is not to be used whole before its own fields have values. Not yet: a class
  that extends one from outside the module or an expression, and a generic one that
  extends another;
- **`WeakMap` and `WeakSet`** keyed by objects: what is kept for an object goes with it.
  One whose value holds its own key keeps both, as long as the map is there;
- **Classes**: fields, initializers, a
  constructor (its parameters that are fields too), methods, static methods,
  accessors and `#private` names. An instance is one object, counted. A
  constructor may use `this` whole once every field has its value. An
  instance does not cross to JS;
- **Unions**: objects of several types (`Circle | Box`), told apart by a field
  (`s.kind === 'box'`, `switch`), by `in`, or by any test TypeScript narrows by;
  and values of several kinds (`number | string | Point | null`), told apart by
  `typeof`, `Array.isArray`, `instanceof`, `===` and truth. All the object types of
  one union are one struct holding every field and which type it is, so a value is
  the same object however narrowly it is typed. A value of several kinds is eight
  bytes, a number held as itself (`runtime/any.h`). TypeScript is trusted about
  which one a value is: where a call has since put another there, reading it as an
  array, a string or an object throws a TypeError, and as a number is NaN.
  A field two of the types have under one name is one place, whatever objects each
  keeps there, or a place each where no one place could say which it holds
  (`bindings: number[]` in one, `bindings: Gear[]` in another). Not yet: a value of two shapes nothing but their methods tells apart,
  `x as Box` with no test before it;
- **`unknown` and `object`**: a value of any type, told apart by `typeof`,
  `Array.isArray`, `instanceof` and `===`, kept in arrays, tables and fields. `x as T`
  takes it for a `T`: where it is another type of thing, reading it throws a TypeError.
  A function is refused where the module puts something in an `unknown` that JS would
  read as a `T` and that is held here as another type: an object with more fields, a
  table, an array of other elements. From JS a number, a string, a boolean, undefined
  or null crosses as one; given an object the call runs as JS. Not yet: one made a
  string, `any`;
- **Objects JS holds** (`host.ts`): one of a type this layer cannot hold (a class with a
  `Function` in it, `console`, a promise) stays in JS, and compiled code has something
  that stands for it, one for each. Its fields are read and written, its methods and it
  called, with numbers, booleans, strings, nothing and such objects; `typeof`,
  `Array.isArray`, `===`. What it answers is held to its type: another kind of value is a
  TypeError. What it throws is caught as an Error, and leaves the module as it was.
  A variable JS holds is read where the module exports it. Asking costs: a number some
  5 ns, an object 30, a string 140, being called with one 90. So a build leaves to JS what
  asks in a loop, and with it whatever does little (no loop, or a few passes known here):
  a call costs more than that wins; and what goes once over arrays of objects or numbers
  it is handed, which are copied one by one; and what does little but ask for `Math.sin`
  and its like (`all: true` compiles all of these); and
  what asks while it has copies of JS's own arrays and objects. Not yet: a function, an
  array or an object of the module's own handed over; a loop over one; `instanceof` and
  `in` of one; one kept in an object or an array of the module's;
- **Collections of anything**: `number[][]`, `boolean[]`, `(number | null)[]`,
  `Map<string, Set<P>>`, a Map keyed by objects or by several kinds. An array holds
  numbers, strings and objects as they are and anything else boxed, in eight bytes
  (`runtime/any.h`), and a Map its keys and values alike;
- **`switch`**, falling through included, of numbers, strings and `typeof`;
- **Spreads**: `{ ...o, x: 1 }`, `...(c ? { a } : {})`, `[...xs, 1]`, `xs.push(...ys)`;
- **Objects used as tables**: `Record<string, number>`, `{ [id: number]: P }`:
  read, written, `delete`, `in`, `??=`, `for...in`, `Object.keys`, `values`,
  `entries` and `hasOwn`, listed as JS lists an object's keys: the array indices
  by size, then the rest as they were added. A Map (`runtime/collection.h`) that
  crosses to JS as a plain object. It has its own keys alone: `t['toString']`,
  where none was put, is undefined, not `Object.prototype`'s.
- **Sets and Maps** made of another, an array or `[k, v]` pairs; `keys()`,
  `values()` and `entries()` in a `for...of`, a spread or `Array.from`;
- **More of arrays**: `join`, `concat`, `reverse`, `splice`, `shift`, `unshift`,
  `at`, `Array.from({ length: n }, (_, i) => ...)`. Copied so, a hole is undefined,
  which an array of numbers cannot hold: a TypeError. A `for...of` walks an array
  written there (`['x', 'y'] as const`) or a tuple, and `xs.entries()` as `[i, x]`;
- **`o[k]`** of an object with fields, `k` of a type that names some of them;
- **`x ** 2`** and constant powers of two; ECMAScript leaves the last bit of any
  other to the engine, so it is asked of JS or refused, as `Math.pow` is;
- **Assignments as values**: `i++`, `x = y = 0`, `(o.f += v)`;
- **`undefined` and `null`**: any number, boolean, string, array, object, `Set`
  or `Map` may be typed `| undefined`, `| null` or both, a field or a parameter
  may be optional (`f?`) and a parameter may have a default. `??`, `?.`, `==`,
  `===`, `!`, truth and narrowing answer as JS does, each nothing told from the
  other and from NaN and `false`; read as a number, undefined is NaN and null 0.
  Only a value typed so carries the test: other code is what it was. Not yet: an
  array whose elements are numbers that may be nothing.
- arrays of objects, and objects holding arrays and objects, as JS has them:
  a shape the module keeps in an array, or one with a field that is an array
  (`number[]`, `P[]`) or a string, is held by reference wherever it appears, as is every
  shape such a shape holds and every shape holding one. Counted in C
  (`es_s_P *`, each field eight bytes after a 16-byte head that also says how
  to let go of what its fields hold), so a name for an element is the element,
  one object may sit in two arrays, and two objects may hold one array. Object literals anywhere, fields read and written (`a[i].x += 1`
  takes the element once), `let` locals pointed elsewhere, `===` by identity,
  and the array operations above, with `indexOf` and `includes` by identity.
  A string field is counted as the field holds it, and joined (`o.s += x`)
  as JS joins: the field read first, then the value.
  A field of undefined (an element that is not there) throws a TypeError as
  JS does: the function sets `es_thrown` and returns, letting go of what it
  holds, and each caller does the same; a caller outside C takes it with
  `es_take_thrown`. A field given a number that may be undefined is refused. A caller
  outside C makes objects with `es_obj_new` (fields holding strings, arrays
  or objects set with `es_obj_put_*`) and arrays of them with `es_olist_alloc`/
  `es_olist_put`; a parallel loop takes none;
- `x!`, `x satisfies T`, and `x as T` where `T` is already `x`'s type.

Operands are taken in JS's order, left to right. C leaves most of that order
open, so where an operand calls a function that may write an array, an object
or the module's state, the operands before it are held in temps first; a
string is made only where JS makes it, never in a branch not taken.


What the range analysis proves (`src/facts.ts`) the C uses first, and how each
number is computed is one decision (`src/reprs.ts`): a bitwise result is an
`int32_t` (`>>>` a `uint32_t`), a local whose every value is a whole number
within 2^53, never NaN or -0, is an integer (32 bits when every value written to
it is a 32-bit result already, else an `int64_t`), + - * and comparisons of
such values are integer operations, and a double is made only where one is
wanted. An access whose index is proved a whole number from 0 to the array's
length - 1 (`i < a.length`, `Math.min(a.length, b.length)`, `i + 1` below
`a.length - 1`) has no test, an integer index has one unsigned compare, and an
element of an integer typed array read there is an integer.

Where a loop's numbers are whole by what it does but the analysis cannot rule
out a fraction, NaN or growth past 2^53 where they come from (a parameter, a
bound, a stride), the loop is a region (`facts.ts`, `Region`): a fast copy holds
them as `int64_t`, behind one check at its entry that each comes in whole; each
write in it the analysis could not prove is checked first, and a value that
fails hands the loop's speculated locals back as doubles and goes on at that
same statement in the loop as written, which is also what runs when the entry
check fails — a deoptimisation, decided and laid out at compile time. The
region's facts come from the function analysed again under its assumptions,
which reach no other function. The loop as written is the loop as written, so
the answer never changes. The entry may also ask that what a loop only reads be
small enough (within 2^26, 2^24 or 2^17): then `y * w + x` is a whole number below
2^53 all along, and is worked out as one.

A small function of numbers alone (no loop, no write, nothing that throws) is
written where it is called (`src/inlineFns.ts`): its arguments and answer stay the
integers they are, where a call hands doubles over. An argument given as nothing
is taken as such, so `noise(x, y, seed)` leaves out what it does with a fourth.
One that only reads the fields of objects and makes new ones is written in place
as well, where the rest of its statement writes nothing; and an object that is
then only ever read and written by one local is no object but its fields
(`src/scalars.ts`): `p = add(p, scale(v, k))` allocates nothing.

A counted loop whose passes are independent (`src/parallel.ts`: each array it
writes is written and read only at `i + c`, every local it writes is declared in
its body, it calls only functions that write nothing, and it never leaves early)
becomes an OpenMP loop: `#pragma omp parallel for`, inside `#ifdef _OPENMP`, so
a build without OpenMP runs it serially with the same answers. It runs on
threads only when it has passes enough (`ES_PARALLEL_MIN`, `_NESTED` when each
pass loops) and no array it writes shares memory with another it touches — JS
lets two parameters be views of one buffer, and then it runs as written. A sum
is never split across threads: in another order its additions are another
number. `openmpFlags(cc)` turns OpenMP on where the compiler has it.

Element-wise loops are written for a vectorising compiler: an int64 counter
indexes as it is, one induction variable, and GCC gets
`-fvect-cost-model=dynamic` (`compilerFlags`), which clang's `-O2` has already.
Lane by lane each element is the same number, so vectorising changes nothing;
a reduction is not vectorised, for the same reason a sum is not threaded.

Where the analysis cannot prove it, loops over typed arrays are still made fast
without changing a result (`src/loops.ts`):

- a counted loop (`for (i = a; i < X; i++)`, `X` unchanged in it) tests once at
  entry that every `arr[i + c]` is inside its array, and runs a copy whose
  accesses skip their own test, indexed by a `uint32_t`. So with a step and with
  what the loop does not change, `arr[(row + i) * 4 + c]`, also through a `const`
  of the body: the entry tests that each such part is whole and within 2^32;
- a local that only carries an element between arrays of one type is held as
  that element's C type (`reprs.ts`).

Each takes the loop as written whenever its entry test fails, so the answer is
the same bit for bit; `module.test.ts` covers the edges (a -0 or fractional
start, NaN bounds, reads outside the array).

**The ECS dialect** (the package root) compiles `defineSystem` bodies against an
engine's components, queries and resources, built on the same EIR, verifier,
interpreter and C emitter.

| File | Layer |
|---|---|
| `eir.ts`, `verify.ts`, `interp.ts`, `inline.ts` | the IR and its checks; systems use the same statements and expressions |
| `frontend.ts` | `lowerModule` (language) and `lowerProgram` (ECS) share one lowerer |
| `uses.ts`, `bound.ts` | each set of types a generic function or class is used with, and the checker answering with its type parameters bound to them |
| `host.ts`, `codegen/hostC.ts` | what compiled code asks of an object JS holds: each thing asked is a function of its own, a call that may do anything to every analysis, and an import in C |
| `inlineFns.ts` | calls of small functions of numbers become what those do, before the C is written; the interpreters run them as they were, so the differential checks it |
| `scalars.ts` | a local object nothing else holds becomes its fields, after `inlineFns.ts` |
| `ssa.ts` | a module function as a control-flow graph in SSA form, with `pi` copies where branches compare, and `defined` ones where a field or a method has checked its object or string |
| `ranges.ts` | range analysis over the SSA: each value's interval, whether it may be a fraction, NaN, -0 or a read from outside an array, and bounds against array lengths |
| `facts.ts` | what the analysis proves, as the emitter asks it: locals held as integers, accesses that need no test, and the loops worth speculating in (a fast copy holding numbers that come in whole as int64, guarded, the loop as written behind it) |
| `reprs.ts` | representation inference: whether each number is computed as an int32, a uint32, an int64 or a double, and how each local is held; the emitter converts only at the edges |
| `codegen/` | `emitModuleC` (language, `functions.ts`) and `emitC` (ECS, `systems.ts`) share one emitter and one runtime. The emitter is layered, each layer a class over the one before: `emitState.ts` (lines, locals, temps, throws), `emitPlaces.ts` (numbers, fields, array elements, operand order, calls), `emitRefs.ts` (strings, arrays, objects, borrowed or owned), `emitLoops.ts` (fast copies, speculated regions, parallel loops), `emitFn.ts` (expressions, statements, a module function), `emitSystem.ts` (row loops, commands, events); `ctypes.ts` names EIR types in C, `walk.ts` asks questions of statements |
| `ownership.ts` | which locals of strings, arrays and objects borrow what they hold (no count), and which string locals are only a span of another: ones that take only what something else holds, live across nothing that could let go of it (liveness over the SSA, by type) |
| `effects.ts` | what each function may write or throw, and which are pure: one answer the emitter and the parallel loops both ask; which array parameters are only read, and which fields and kinds of array a function may write: what the wrapper copies back |
| `lib/text.ts`, `lib.ts` | methods of strings and arrays written in the language, kept lowered in `src/lib.generated.ts`: `ESTELLA_LIB_WRITE=1` with `tests/lib.test.ts` writes it again |
| `runtime/*.h`, `runtime.ts` | the runtime the emitted C runs on (Math, strings, arrays, objects), as C files; `runtime.ts` puts the parts a module needs together, from the copy `node tools/embed-runtime.mjs` writes into `src/runtime.generated.ts` |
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
- `ssa.test.ts` — the SSA, run by its own interpreter, answers as the EIR interpreter does;
- `ranges.test.ts` — every value a run makes lies in the range the analysis gave it;
- `fuzz.test.ts` — random programs (`tests/fuzz/generate.ts`), half of them with strings and some with arrays of numbers or of objects, every function run the three ways, no string or array left alive; a failure names a seed, and `ESTELLA_FUZZ_SEED`, `_ROUNDS`, `_PROGRAMS`, `_CALLS` run it again or run more (a round costs one C build, so 200 functions in one is far quicker than eight of 25);
- `text.test.ts` — strings, the three ways by code unit over inputs with surrogate pairs, lone halves and CJK, with no string left alive (`-DES_REF_COUNT`), and `String(x)` digit for digit over every power of two, random doubles and the ties where printf's rounding does not read back;
- `lists.test.ts` — `number[]`, the three ways element by element with holes and keys that are not indices, no array left alive, and the refusals;
- `closures.test.ts`, `cycles.test.ts` — functions as values, and values that hold each other with nothing left alive, the three ways;
- `tuples.test.ts`, `bufs.test.ts` — tuples and patterns, and typed arrays held by reference, the three ways;
- `classes.test.ts` — module variables and classes through a sequence of calls, the three ways;
- `nested.test.ts` — collections of anything, the three ways; `constants.test.ts` — which module constants code run as the module loads may read too;
- `forms.test.ts` — enums, a `let` given its value later, numbers from text and back (held to JS's own over thousands of each), objects made for an argument, arrays walked where they are written, `Math.max(...xs)`, methods in an object, `new Array(n)`;
- `tables.test.ts`, `lib.test.ts` — objects used as tables, spreads, and the methods written in the language, the three ways and beside JS's own;
- `errors.test.ts` — `throw`, `try`, `finally` and labels, what leaves the module compared; `generics.test.ts` — generic functions and classes, the three ways;
- `hosts.test.ts` — objects JS holds: as TypeScript, interpreted, over the SSA and as WebAssembly, comparing answers, throws and what the objects saw in turn, with nothing left standing;
- `inherit.test.ts`, `weak.test.ts` — classes that extend others, WeakMaps; `loading.test.ts` — variables that code run as the module loads changes, the three ways;
- `unknowns.test.ts` — values of any type, the three ways, and the casts refused;
- `unions.test.ts` — unions, `switch` and spreads, the three ways;
- `nil.test.ts` — undefined and null in every kind of value, the three ways;
- `words.test.ts` — `string[]`, the three ways with undefined joined, compared, searched for and its methods throwing;
- `objects.test.ts` — arrays of objects and objects holding arrays, the three ways with each call's objects and arrays numbered where first seen (so an alias and a copy differ), throws compared, no object left alive (one let go is kept and marked dead, so a count one short shows), and the refusals;
- `order.test.ts` — operands, arguments, object fields and a store's index and value taken in JS's order when a call writes what the others read;
- `parallel.test.ts` — a parallel loop over two overlapping views of one buffer answers as JS does, and one starting below 0 writes nothing before its array;
- `build.test.ts` — `estella-compile`: the C builds clean, and the wasm wrapper answers as the TypeScript for every export (`$EMCC` or emcc on `PATH`);
- `bits.test.ts` — numbers computed as integers: bitwise operators, `>>>` past 2^31, imul, clz32, sums and indices of them, the three ways, and the C taking a bitwise operand of an integer by a cast;
- `borrow.test.ts` — locals that borrow and ones that must own: each owning case lets go of what the local holds while it is still needed (pop, a replaced element, a rewritten field, a call that writes, a length set to 0), the three ways with nothing left alive; and which locals the analysis lets borrow;
- `defined.test.ts` — objects and strings known not to be undefined: a field or a method checks its object or string once, a later statement reads on without, and within one expression (whose order C does not keep) or after a check on one path each still checks; the three ways;
- `case.test.ts` — the other case of every letter, and a last sigma among all that decides it, the three ways; and the tables against the JS that runs them, where it is of their Unicode version;
- `spans.test.ts` — strings added to in place while something else holds the old one, parts of strings read after it changed, the three ways; and 30,000 numbers written as `String` writes them;
- `scalars.test.ts` — small functions of objects, objects kept as their fields, chains and pairs read without a count, each beside ones that do escape, the three ways;
- `speed.test.ts` — what is made faster, the three ways: small functions of every shape written where they are called, and indices of pictures of any size, none, negative or a part;
- `regions.test.ts` — loops speculated in, the three ways: whole or fractional at the entry and partway through, left by break and return, two in one function, one in a function that calls itself;
- `runtime.test.ts` — the embedded runtime is the files as they are, and every header a module can get compiles alone with `-Wall -Wextra -Werror`, natively, counting what is alive and on the engine's heap;
- `bench.test.ts` — n-body, spectral-norm and fannkuch-redux as kernels, C against node bit for bit; `ESTELLA_BENCH=1` times them at full size.
