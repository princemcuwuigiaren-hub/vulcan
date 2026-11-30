/* Operations: the only way records are written. Every operation names an actor (ai, user or system)
   and the permission rules live here, not in the prompt. There is deliberately no delete and no setStatus. */
import { sha256, canonical } from './hash.js';
import { eventFor } from './events.js';
import { loadView, deriveStatus, latest } from './status.js';

export class VulcanError extends Error {
  constructor(code, msg){ super(msg); this.name = 'VulcanError'; this.code = code; }
}

export const ACTORS = ['ai', 'user', 'system'];
export const CLAIM_KINDS = ['existence', 'mechanism', 'quantity', 'design', 'constraint', 'unclassified'];
/* 'relates to' is a small addition to the spec so inconclusive results are kept, not dropped. */
export const LINK_TYPES = ['supports', 'contradicts', 'depends on', 'derived from', 'supersedes', 'alternative to', 'relates to'];
/* who may create each evidence type */
const EVIDENCE_ACTORS = {
  argument: ['ai', 'user'], citation: ['ai', 'user'], calculation: ['system'], run: ['system'],
  experiment_result: ['user'], expert_review: ['user']
};
const AI_LINKS = ['depends on', 'derived from', 'alternative to', 'relates to'];
const OUTPUT_INLINE_MAX = 100000;

function nonEmpty(s){ return typeof s === 'string' && s.trim().length > 0; }
function str(s){ return typeof s === 'string' ? s.trim() : ''; }

export function createVulcan(store, opts){
  opts = opts || {};
  var now = opts.now || function(){ return Date.now(); };
  var newId = opts.newId || function(){ return crypto.randomUUID(); };
  var chain = Promise.resolve();
  /* one operation at a time inside this tab, so two writes never interleave */
  function serial(fn){
    return function(){
      var a = arguments, self = this;
      var p = chain.then(function(){ return fn.apply(self, a); });
      chain = p.catch(function(){});
      return p;
    };
  }
  function actorOk(actor){ if(ACTORS.indexOf(actor) < 0) throw new VulcanError('BAD_ACTOR', 'Unknown actor: ' + actor); }
  function allow(actor, list, what){
    actorOk(actor);
    if(list.indexOf(actor) < 0) throw new VulcanError('PERMISSION', 'The ' + actor + ' cannot ' + what + '.');
  }

  async function write(inv, actor, action, items){
    var puts = [];
    for(var i = 0; i < items.length; i++){
      var it = items[i];
      puts.push({ store: it.store, rec: it.rec });
      puts.push({ store: 'events', rec: await eventFor({ newId: newId, now: now, inv: inv, actor: actor, action: action, store: it.store, rec: it.rec, before: it.before || null }) });
    }
    await store.commit(puts);
  }
  async function activeOf(s, inv, rid){
    var m = latest(await store.byIndex(s, 'inv', inv));
    var r = m.get(rid);
    return r && !r.retracted ? r : null;
  }
  async function needInv(inv){
    var r = await store.get('investigations', inv);
    if(!r) throw new VulcanError('NO_INVESTIGATION', 'No such investigation.');
    return r;
  }
  function base(inv, actor){ var id = newId(); return { id: id, rid: id, v: 1, inv: inv, creator: actor, created: now(), supersedes: null }; }
  function next(old, patch){
    var r = Object.assign({}, old, patch, { id: newId(), v: old.v + 1, supersedes: old.id, created: now() });
    return r;
  }

  /* ---- status ---- */
  async function recompute(inv){
    var view = await loadView(store, inv), out = new Map(), puts = [];
    for(var [rid] of view.claims){
      var d = deriveStatus(view, rid);
      out.set(rid, d);
      var old = await store.get('status_cache', rid);
      var rec = { id: rid, inv: inv, status: d.status, flags: d.flags, counts: d.counts, at: now() };
      var same = old && old.status === rec.status && canonical(old.flags) === canonical(rec.flags) && canonical(old.counts) === canonical(rec.counts);
      if(!same){
        puts.push({ store: 'status_cache', rec: rec });
        puts.push({ store: 'events', rec: await eventFor({ newId: newId, now: now, inv: inv, actor: 'system', action: old ? 'status_changed' : 'status_set', store: 'status_cache', rec: rec, before: old }) });
      }
    }
    if(puts.length) await store.commit(puts);
    return out;
  }
  /* the engine always wins: a stale or tampered cache is corrected and the correction is logged */
  async function statusOf(inv, rid){
    var view = await loadView(store, inv);
    if(!view.claims.has(rid)) throw new VulcanError('NO_CLAIM', 'No such claim.');
    var d = deriveStatus(view, rid), old = await store.get('status_cache', rid);
    var rec = { id: rid, inv: inv, status: d.status, flags: d.flags, counts: d.counts, at: now() };
    var same = old && old.status === rec.status && canonical(old.flags) === canonical(rec.flags) && canonical(old.counts) === canonical(rec.counts);
    if(!same){
      await store.commit([
        { store: 'status_cache', rec: rec },
        { store: 'events', rec: await eventFor({ newId: newId, now: now, inv: inv, actor: 'system', action: old ? 'status_corrected' : 'status_set', store: 'status_cache', rec: rec, before: old }) }
      ]);
    }
    return d;
  }

  var api = {};

  api.createInvestigation = serial(async function(actor, a){
    actorOk(actor);
    if(!nonEmpty(a && a.name)) throw new VulcanError('BAD_INPUT', 'An investigation needs a name.');
    var id = newId();
    var rec = { id: id, rid: id, v: 1, inv: id, name: str(a.name), creator: actor, created: now(), supersedes: null };
    await write(id, actor, 'create', [{ store: 'investigations', rec: rec }]);
    return rec;
  });

  api.createClaim = serial(async function(actor, a){
    actorOk(actor); await needInv(a.inv);
    if(!nonEmpty(a.text)) throw new VulcanError('BAD_INPUT', 'A claim needs text.');
    var kind = a.kind || 'unclassified';
    if(CLAIM_KINDS.indexOf(kind) < 0) throw new VulcanError('BAD_INPUT', 'Unknown claim kind.');
    /* the record is built field by field, so nothing a caller passes (a status, say) can reach it */
    var rec = Object.assign(base(a.inv, actor), { text: str(a.text), kind: kind });
    await write(a.inv, actor, 'create', [{ store: 'claims', rec: rec }]);
    await recompute(a.inv);
    return rec;
  });

  api.reviseClaim = serial(async function(actor, a){
    actorOk(actor);
    var old = await activeOf('claims', a.inv, a.rid);
    if(!old) throw new VulcanError('NO_CLAIM', 'No such claim.');
    if(!nonEmpty(a.text)) throw new VulcanError('BAD_INPUT', 'A claim needs text.');
    var rec = next(old, { text: str(a.text), creator: actor });
    await write(a.inv, actor, 'revise', [{ store: 'claims', rec: rec, before: old }]);
    await recompute(a.inv);
    return rec;
  });

  api.addAssumption = serial(async function(actor, a){
    actorOk(actor); await needInv(a.inv);
    if(!nonEmpty(a.text)) throw new VulcanError('BAD_INPUT', 'An assumption needs text.');
    var rec = Object.assign(base(a.inv, actor), { text: str(a.text), regime: str(a.regime), failsIf: str(a.failsIf), tested: 'untested', retracted: false });
    await write(a.inv, actor, 'create', [{ store: 'assumptions', rec: rec }]);
    return rec;
  });

  api.addGap = serial(async function(actor, a){
    actorOk(actor); await needInv(a.inv);
    if(!nonEmpty(a.text)) throw new VulcanError('BAD_INPUT', 'A gap needs text.');
    var rec = Object.assign(base(a.inv, actor), { text: str(a.text), state: 'open' });
    await write(a.inv, actor, 'create', [{ store: 'gaps', rec: rec }]);
    return rec;
  });

  api.addDecision = serial(async function(actor, a){
    actorOk(actor); await needInv(a.inv);
    if(!nonEmpty(a.choice)) throw new VulcanError('BAD_INPUT', 'A decision needs a choice.');
    var rec = Object.assign(base(a.inv, actor), { choice: str(a.choice), reasons: str(a.reasons), rejected: Array.isArray(a.rejected) ? a.rejected.map(str) : [] });
    await write(a.inv, actor, 'create', [{ store: 'decisions', rec: rec }]);
    return rec;
  });

  api.recordRetrieval = serial(async function(actor, a){
    allow(actor, ['system'], 'record a search result');
    await needInv(a.inv);
    var results = (Array.isArray(a.results) ? a.results : []).map(function(r){ return { title: str(r.title), url: str(r.url) }; });
    var id = newId();
    var rec = { id: id, rid: id, inv: a.inv, query: str(a.query), provider: str(a.provider), results: results, created: now(), creator: 'system', supersedes: null };
    await write(a.inv, actor, 'retrieve', [{ store: 'retrievals', rec: rec }]);
    return rec;
  });

  api.recordRun = serial(async function(actor, a){
    allow(actor, ['system'], 'record a run');
    await needInv(a.inv);
    if(!nonEmpty(a.code)) throw new VulcanError('BAD_INPUT', 'A run needs its code.');
    if(!Number.isInteger(a.exitStatus)) throw new VulcanError('BAD_INPUT', 'A run needs an integer exit status.');
    var out = typeof a.output === 'string' ? a.output : '';
    var id = newId(), items = [];
    var rec = {
      id: id, rid: id, inv: a.inv, creator: 'system', created: now(), supersedes: null,
      code: a.code, codeHash: await sha256(a.code),
      inputs: a.inputs === undefined ? null : a.inputs, inputsHash: await sha256(canonical(a.inputs === undefined ? null : a.inputs)),
      env: a.env || {}, startedAt: a.startedAt || now(), durationMs: a.durationMs || 0, exitStatus: a.exitStatus,
      outputsHash: await sha256(out), isReference: !!a.isReference
    };
    if(out.length > OUTPUT_INLINE_MAX){
      rec.output = out.slice(0, 2000); rec.outputBlob = rec.outputsHash;
      if(!(await store.get('blobs', rec.outputsHash))) items.push({ store: 'blobs', rec: { id: rec.outputsHash, data: out } });
    }else rec.output = out;
    items.push({ store: 'runs', rec: rec });
    await write(a.inv, actor, 'run', items);
    return rec;
  });

  api.createExperiment = serial(async function(actor, a){
    actorOk(actor);
    if(!(await activeOf('claims', a.inv, a.claim))) throw new VulcanError('NO_CLAIM', 'An experiment must test an existing claim.');
    if(!nonEmpty(a.plan)) throw new VulcanError('BAD_INPUT', 'An experiment needs a plan.');
    var rec = Object.assign(base(a.inv, actor), { claim: a.claim, plan: str(a.plan), successCriteria: str(a.successCriteria), failureCriteria: str(a.failureCriteria), criteriaLockedAt: null, legacyNoCriteria: false, state: 'planned' });
    await write(a.inv, actor, 'create', [{ store: 'experiments', rec: rec }]);
    return rec;
  });

  api.lockCriteria = serial(async function(actor, a){
    allow(actor, ['user'], 'lock experiment criteria');
    var old = await activeOf('experiments', a.inv, a.rid);
    if(!old) throw new VulcanError('NO_EXPERIMENT', 'No such experiment.');
    if(old.legacyNoCriteria) throw new VulcanError('LEGACY', 'An imported experiment has no predeclared criteria and cannot be locked.');
    if(old.criteriaLockedAt !== null) throw new VulcanError('LOCKED', 'The criteria are already locked.');
    if(!nonEmpty(old.successCriteria)) throw new VulcanError('BAD_INPUT', 'Write the success criteria before locking.');
    var rec = next(old, { criteriaLockedAt: now(), state: 'locked' });
    await write(a.inv, actor, 'lock_criteria', [{ store: 'experiments', rec: rec, before: old }]);
    return rec;
  });

  api.addEvidence = serial(async function(actor, a){
    var type = a.type;
    if(!EVIDENCE_ACTORS[type]) throw new VulcanError('BAD_INPUT', 'Unknown evidence type.');
    allow(actor, EVIDENCE_ACTORS[type], 'create ' + type + ' evidence');
    await needInv(a.inv);
    if(!(await activeOf('claims', a.inv, a.claim))) throw new VulcanError('NO_CLAIM', 'Evidence must be about an existing claim.');
    var p = a.payload || {}, payload, link = 'supports', attest = {};
    if(type === 'argument'){
      if(!nonEmpty(p.text)) throw new VulcanError('BAD_INPUT', 'An argument needs text.');
      var ids = Array.isArray(p.assumptionIds) ? p.assumptionIds : [];
      for(var i = 0; i < ids.length; i++) if(!(await activeOf('assumptions', a.inv, ids[i]))) throw new VulcanError('NO_ASSUMPTION', 'Unknown assumption: ' + ids[i]);
      payload = { text: str(p.text), assumptionIds: ids.slice() };
    }else if(type === 'citation'){
      if(!nonEmpty(p.title) && !nonEmpty(p.url)) throw new VulcanError('BAD_INPUT', 'A citation needs a title or a link.');
      payload = { title: str(p.title), url: str(p.url), source: str(p.source), retrievalRef: null, author: actor };
    }else if(type === 'calculation'){
      var cr = await store.get('runs', p.runId);
      if(!cr) throw new VulcanError('NO_RUN', 'A calculation must point at a saved run.');
      payload = { runId: p.runId, passed: p.passed === true };
    }else if(type === 'run'){
      if(!(await store.get('runs', p.runId))) throw new VulcanError('NO_RUN', 'Unknown run.');
      payload = { runId: p.runId, referenceRunId: p.referenceRunId || null, tolerance: p.tolerance, referencePassed: p.referencePassed === true, assumptionsText: str(p.assumptionsText) };
    }else if(type === 'experiment_result'){
      if(a.attest !== true) throw new VulcanError('NOT_ATTESTED', 'An experiment result must be explicitly attested.');
      var x = await activeOf('experiments', a.inv, p.experimentId);
      if(!x || x.claim !== a.claim) throw new VulcanError('NO_EXPERIMENT', 'The experiment must exist and test this claim.');
      if(['supports', 'refutes', 'inconclusive'].indexOf(p.outcome) < 0) throw new VulcanError('BAD_INPUT', 'The outcome must be supports, refutes or inconclusive.');
      payload = { experimentId: p.experimentId, method: str(p.method), dataHash: str(p.dataHash), outcome: p.outcome, attested: true };
      attest = { attestedBy: 'user', attestedAt: now() };
      link = p.outcome === 'supports' ? 'supports' : p.outcome === 'refutes' ? 'contradicts' : 'relates to';
    }else{
      if(!nonEmpty(p.text)) throw new VulcanError('BAD_INPUT', 'A review needs text.');
      payload = { text: str(p.text), reviewer: str(p.reviewer) };
    }
    if(type !== 'experiment_result' && a.link){
      if(['supports', 'contradicts', 'relates to'].indexOf(a.link) < 0) throw new VulcanError('BAD_INPUT', 'Evidence can support, contradict or relate to a claim.');
      link = a.link;
    }
    var ev = Object.assign(base(a.inv, actor), { type: type, payload: payload, attest: attest, retracted: false, hash: await sha256(canonical(payload)) });
    var lk = Object.assign(base(a.inv, actor), { from: ev.rid, to: a.claim, type: link, retracted: false });
    await write(a.inv, actor, 'add_evidence', [{ store: 'evidence', rec: ev }, { store: 'links', rec: lk }]);
    await recompute(a.inv);
    return { evidence: ev, link: lk };
  });

  api.link = serial(async function(actor, a){
    actorOk(actor);
    if(LINK_TYPES.indexOf(a.type) < 0) throw new VulcanError('BAD_INPUT', 'Unknown link type.');
    if(['supports', 'contradicts'].indexOf(a.type) >= 0) allow(actor, ['user'], 'link evidence as ' + a.type + ' directly');
    else if(actor === 'ai' && AI_LINKS.indexOf(a.type) < 0) throw new VulcanError('PERMISSION', 'The ai cannot create this link.');
    async function exists(rid){
      for(var s of ['claims', 'assumptions', 'evidence']) if(await activeOf(s, a.inv, rid)) return true;
      return false;
    }
    var found = await exists(a.from), found2 = await exists(a.to);
    if(!found || !found2) throw new VulcanError('NO_TARGET', 'Both ends of a link must exist.');
    var lk = Object.assign(base(a.inv, actor), { from: a.from, to: a.to, type: a.type, retracted: false });
    await write(a.inv, actor, 'link', [{ store: 'links', rec: lk }]);
    await recompute(a.inv);
    return lk;
  });

  /* retraction writes a new version marked retracted; the old record stays */
  api.retract = serial(async function(actor, a){
    allow(actor, ['user', 'system'], 'retract a record');
    if(['evidence', 'links'].indexOf(a.store) < 0) throw new VulcanError('BAD_INPUT', 'Only evidence and links can be retracted.');
    var old = await activeOf(a.store, a.inv, a.rid);
    if(!old) throw new VulcanError('NOT_FOUND', 'No such record.');
    var rec = next(old, { retracted: true, creator: actor });
    await write(a.inv, actor, 'retract', [{ store: a.store, rec: rec, before: old }]);
    await recompute(a.inv);
    return rec;
  });

  function citeMatch(c, results){
    function n(u){ return String(u || '').toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/[?#].*$/, '').replace(/\/+$/, ''); }
    var u = n(c.url), t = String(c.title || '').trim().toLowerCase();
    return results.some(function(r){
      var su = n(r.url), st = String(r.title || '').toLowerCase();
      if(u && su && (su === u || su.indexOf(u) === 0 || u.indexOf(su) === 0)) return true;
      return t.length >= 12 && st.length >= 12 && (st.indexOf(t) >= 0 || t.indexOf(st) >= 0);
    });
  }
  api.verifyCitation = serial(async function(actor, a){
    allow(actor, ['system'], 'verify a citation');
    var old = await activeOf('evidence', a.inv, a.evidence);
    if(!old || old.type !== 'citation') throw new VulcanError('NOT_FOUND', 'No such citation.');
    var rt = await store.get('retrievals', a.retrieval);
    if(!rt || rt.inv !== a.inv) throw new VulcanError('NO_RETRIEVAL', 'No such logged search result.');
    if(!citeMatch(old.payload, rt.results)) return { matched: false };
    var rec = next(old, { creator: 'system', payload: Object.assign({}, old.payload, { retrievalRef: rt.id }), attest: Object.assign({}, old.attest, { matchedBy: 'system', matchedAt: now() }) });
    await write(a.inv, actor, 'verify_citation', [{ store: 'evidence', rec: rec, before: old }]);
    await recompute(a.inv);
    return { matched: true, evidence: rec };
  });

  api.confirmCitation = serial(async function(actor, a){
    allow(actor, ['user'], 'confirm that a source supports a claim');
    var old = await activeOf('evidence', a.inv, a.evidence);
    if(!old || old.type !== 'citation') throw new VulcanError('NOT_FOUND', 'No such citation.');
    if(!old.attest || old.attest.matchedBy !== 'system') throw new VulcanError('NOT_MATCHED', 'The citation has not been matched to a logged search result yet.');
    var rec = next(old, { attest: Object.assign({}, old.attest, { confirmedBy: 'user', confirmedAt: now() }) });
    await write(a.inv, actor, 'confirm_citation', [{ store: 'evidence', rec: rec, before: old }]);
    await recompute(a.inv);
    return rec;
  });

  api.recompute = serial(recompute);
  api.status = serial(statusOf);
  api.view = function(inv){ return loadView(store, inv); };
  api.store = store;
  return api;
}
