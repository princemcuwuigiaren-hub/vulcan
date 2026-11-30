import { hashRecord } from './hash.js';

/* One event per record written, committed in the same batch as the record itself. */
export async function eventFor(o){
  return {
    id: o.newId(),
    inv: o.inv,
    ts: o.now(),
    actor: o.actor,
    action: o.action,
    targetStore: o.store,
    target: o.rec.rid || o.rec.id,
    recordId: o.rec.id,
    hashBefore: o.before ? await hashRecord(o.before) : null,
    hashAfter: await hashRecord(o.rec)
  };
}
