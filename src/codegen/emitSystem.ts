// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    codegen/emitSystem.ts
 * @brief   A system: its row loops over the host's packed rows, the commands and events it appends, the context
 *          block it is called with.
 */
import { engine } from '../engine';
import { parallelRows } from '../parallel';
import type { SysPlan } from '../abi';
import { F64, type EirSystem, type Stmt } from '../eir';
import { cName, coerce, cSymbol, cType, decl, isRef, refFns } from './ctypes';
import { hasEmit, loopBound, readsOf } from './walk';
import type { Unit } from './emitState';
import { FnEmitter } from './emitFn';

/** The emitter of one system: `void es_sys_<Name>(es_addr_t ctx)`, and the row-loop bodies it hands out. */
export class SystemEmitter extends FnEmitter {
    protected depth = 0;
    /** The row-loop bodies outlined for a parallel-for, written before the system. */
    protected outlined: string[] | null = null;
    protected sysTag = '';

    constructor(unit: Unit, protected readonly plan: SysPlan) {
        super(unit);
    }

    /**
     * A command is four words appended to the call's records and a counter bumped. Where the host's buffer is full
     * the records move to one of the module's own (records.h), so none is dropped.
     */
    protected emitCommand(s: Stmt & { s: 'emit' }, indent: number): void {
        const writer = s.channel.p === 'local'
            ? this.plan.writers.find((w) => w.slot === this.plan.slots.get(s.channel.p === 'local'
                ? s.channel.id : -1)?.slot)
            : undefined;
        if (writer) { this.emitEvent(s, writer.slot, indent); return; }
        const kind = s.record === 'despawn' ? 'ES_CMD_DESPAWN' : 'ES_CMD_REMOVE';
        const fields = ['a', 'b', 'c'];
        this.line(indent, '{');
        this.line(indent + 1, 'EsCmd *es_at = (EsCmd *)es_records_at((void **)&es_cmd_buf, &es_cmd_cap, es_cmd_n, 1u, sizeof(EsCmd), &es_cmd_grown);');
        this.line(indent + 1, 'if (es_at) {');
        this.line(indent + 2, `es_at->kind = ${kind}; /* ${s.record} */`);
        for (let i = 0; i < engine().abi.CMD_WORDS - 1; i++) {
            const a = s.args[i];
            const v = a ? coerce(this.expr(a), a.type, { k: 'entity' }) : '0u';
            this.line(indent + 2, `es_at->${fields[i]} = ${v};`);
        }
        this.line(indent + 1, '}');
        this.line(indent + 1, 'es_cmd_n += 1u;');
        this.line(indent, '}');
    }

    /** One payload appended: the writer's slot, then its fields in declared order, in records that grow as a
     *  command's do. */
    protected emitEvent(s: Stmt & { s: 'emit' }, slot: number, indent: number): void {
        const stride = s.args.length + 1;
        this.line(indent, '{');
        this.line(indent + 1, `double *es_rec = (double *)es_records_at((void **)&es_ev_buf, &es_ev_cap, es_ev_n, ${stride}u, sizeof(double), &es_ev_grown);`);
        this.line(indent + 1, 'if (es_rec) {');
        this.line(indent + 2, `es_rec[0] = ${slot}.0;`);
        s.args.forEach((a, i) => {
            this.line(indent + 2, `es_rec[${i + 1}] = ${coerce(this.expr(a), a.type, F64)};`);
        });
        this.line(indent + 1, '}');
        this.line(indent + 1, `es_ev_n += ${stride}u;`);
        this.line(indent, '}');
    }

    /**
     * The op EIR exists to keep: a strided walk of a packed row array.
     * One `es_u32` per component per row and no lookup — the host already did
     * the lookup once, in C++, which is where it is cheap.
     */
    protected rowLoop(s: Stmt & { s: 'rowLoop' }, indent: number): void {
        if (s.query.p !== 'local') throw new Error('codegen: a rowLoop walks a query local');
        const slot = this.plan.slots.get(s.query.id);
        if (!slot || slot.table !== 'query') throw new Error('codegen: that local is not a declared query');
        const q = this.plan.queries[slot.slot]!;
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
    protected rows(s: Stmt & { s: 'rowLoop' }, d: number, stride: number, type: string, from: string, to: string, indent: number): void {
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
    protected outline(s: Stmt & { s: 'rowLoop' }, lets: ReadonlySet<number>, d: number, stride: number): { type: string; fn: string; captures: string[] } {
        const n = this.outlined!.length;
        const type = `es_job_${this.sysTag}_${n}`;
        const fn = `es_body_${this.sysTag}_${n}`;
        const reads = new Set<number>();
        readsOf(s.body, reads);
        const own = new Set<number>([...lets, ...s.binds, ...(s.entity === null ? [] : [s.entity])]);
        const captured = [...reads].filter((id) => !own.has(id)).map((id) => this.local(id));
        const body = new SystemEmitter(this.unit, this.plan);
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

    /** `void es_sys_<Name>(uint32_t ctx)` — the one exported symbol. */
    system(sys: EirSystem): void {
        const plan = this.plan;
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
            this.line(1, 'uint32_t es_cmd_cap = (uint32_t)es_c->cmdCap;');
            this.line(1, 'int es_cmd_grown = 0;');
            this.line(1, 'uint32_t *es_cmd_at = (uint32_t *)ES_PTR(es_c->cmdCount);');
            this.line(1, 'uint32_t es_cmd_n = *es_cmd_at;');
        }
        if (sends) {
            this.line(1, 'const EsEventOut *es_ev = (const EsEventOut *)ES_PTR(es_c->events);');
            this.line(1, 'double *es_ev_buf = (double *)ES_PTR(es_ev->buf);');
            this.line(1, 'uint32_t es_ev_cap = (uint32_t)es_ev->cap;');
            this.line(1, 'int es_ev_grown = 0;');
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
        // What the body holds on the heap, released at its one exit, which every return goes to.
        this.refLocals = sys.locals.filter((l) => isRef(l.type) && !bound.has(l.id));
        this.exitLabel = 'es_done';
        this.stmts(sys.body, 1);
        this.exitLabel = null;
        if (this.lines.slice(head).some((l) => l.includes('goto es_done;'))) this.line(0, 'es_done:;');
        // Where a helper's throw ends the call (es_thrown set): what was appended is handed over first, as the
        // interpreter's Commands and events are flushed when a system throws, and the host throws after.
        if (this.lines.slice(head).some((l) => l.includes('goto es_unwind;'))) this.line(0, 'es_unwind:;');
        for (const l of this.refLocals) this.line(1, `${refFns(l.type).release}(${cName(l)});`);
        this.refLocals = [];
        // The count, and where the records went if they outgrew the host's buffer: the header is written back.
        if (emits) {
            this.line(1, '*es_cmd_at = es_cmd_n;');
            this.line(1, 'if (es_cmd_grown) { ((EsSysCtx *)(uintptr_t)es_c)->cmdBuf = ES_ADDR(es_cmd_buf); ((EsSysCtx *)(uintptr_t)es_c)->cmdCap = es_cmd_cap; }');
        }
        if (sends) {
            this.line(1, '*es_ev_at = es_ev_n;');
            this.line(1, 'if (es_ev_grown) { ((EsEventOut *)(uintptr_t)es_ev)->buf = ES_ADDR(es_ev_buf); ((EsEventOut *)(uintptr_t)es_ev)->cap = es_ev_cap; }');
        }
        this.line(0, '}');
        this.line(0, '');
        // The outlined bodies before the function that hands them out.
        // Only a host that addresses by pointer hands a loop out, so only it has them.
        if (this.outlined.length > 0) {
            this.lines.splice(head, 0, '#if !defined(ES_ADDR_BASE)', ...this.outlined.flatMap((t) => t.split('\n')), '#endif');
        }
        this.outlined = null;
    }
}
