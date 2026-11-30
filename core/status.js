/* The status engine. Pure logic: given the records of one investigation, derive each claim's class.
   Nothing here writes anything. Status is never typed in by anyone; it is only derived.

   Class order (spec 1.1): speculative < theoretical < established < simulated < verified.
   The highest class whose requirements are fully met applies. */

export const CLASS_ORDER = ['speculative', 'theoretical', 'established', 'simulated', 'verified'];
/* Order for novel claims only (spec 1.5). Established claims are background and never raise a section. */
const NOVEL_RANK = { speculative:0, theoretical:1, simulated:2, verified:3 };

/* Latest version of every record, grouped by root id (rid). A record is superseded when another points at it. */
export function latest(records){
  var gone = new Set();
  records.forEach(function(r){ if(r.supersedes) gone.add(r.supersedes); });
  var out = new Map();
  records.forEach(function(r){ if(!gone.has(r.id)) out.set(r.rid || r.id, r); });
  return out;
}

export async function loadView(store, inv){
  async function active(s){ return latest(await store.byIndex(s, 'inv', inv)); }
  var claims = await active('claims'), assumptions = await active('assumptions');
  var links = await active('links'), evidence = await active('evidence'), experiments = await active('experiments');
  var runs = new Map();
  (await store.byIndex('runs', 'inv', inv)).forEach(function(r){ runs.set(r.id, r); });
  function live(m){ var o = new Map(); m.forEach(function(r, k){ if(!r.retracted) o.set(k, r); }); return o; }
  var ev = live(evidence);
  return {
    inv: inv,
    claims: claims,
    assumptions: live(assumptions),
    evidence: ev,
    experiments: experiments,
    runs: runs,
    links: Array.from(live(links).values())
  };
}

function norm(u){ return String(u || '').toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/[?#].*$/, '').replace(/\/+$/, ''); }
function nonEmpty(s){ return typeof s === 'string' && s.trim().length > 0; }

function linked(view, claimRid, type){
  var out = [];
  view.links.forEach(function(l){
    if(l.type === type && l.to === claimRid && view.evidence.has(l.from)) out.push(view.evidence.get(l.from));
  });
  return out;
}

function checkTheoretical(view, supports){
  var miss = [];
  var args = supports.filter(function(e){ return e.type === 'argument' && nonEmpty(e.payload.text); });
  if(!args.length) miss.push('A derivation or argument record is needed.');
  else {
    var okArg = args.some(function(e){
      var ids = e.payload.assumptionIds;
      return Array.isArray(ids) && ids.length > 0 && ids.every(function(id){ return view.assumptions.has(id); });
    });
    if(!okArg) miss.push('The argument must list the assumptions it relies on, and each must exist.');
  }
  var calc = supports.some(function(e){
    var run = view.runs.get(e.payload.runId);
    return e.type === 'calculation' && e.creator === 'system' && e.payload.passed === true && run && run.exitStatus === 0;
  });
  if(!calc) miss.push('A consistency check (units or order of magnitude) must have run and passed.');
  return miss;
}

function checkEstablished(view, supports, claimRid){
  var miss = [];
  var cites = supports.filter(function(e){
    return e.type === 'citation' && e.attest && e.attest.matchedBy === 'system' && e.payload.retrievalRef;
  });
  var seen = new Set();
  cites.forEach(function(e){ seen.add(norm(e.payload.url) || String(e.payload.title || '').trim().toLowerCase()); });
  if(seen.size < 2) miss.push('Two distinct sources, each matched to a logged search result, are needed (have ' + seen.size + ').');
  var dependents = view.links.filter(function(l){ return l.type === 'depends on' && l.to === claimRid && view.claims.has(l.from); }).length;
  if(dependents > 0 && !cites.some(function(e){ return e.attest.confirmedBy === 'user'; }))
    miss.push('Other claims depend on this one, so you must confirm that a source supports it as worded.');
  return miss;
}

function checkSimulated(view, supports){
  var miss = [];
  var ok = supports.some(function(e){
    if(e.type !== 'run' || e.creator !== 'system') return false;
    var p = e.payload, run = view.runs.get(p.runId), ref = view.runs.get(p.referenceRunId);
    return !!run && !!ref && run.exitStatus === 0 && ref.exitStatus === 0 &&
      ref.isReference === true && ref.codeHash === run.codeHash &&
      p.referencePassed === true && typeof p.tolerance === 'number' && p.tolerance > 0 &&
      nonEmpty(p.assumptionsText);
  });
  if(!ok) miss.push('A saved run is needed with a passing reference case on the same code, a tolerance, and a written list of model assumptions.');
  return miss;
}

/* A result counts as verified evidence only under the spec 1.1 rules. Used for support and for refutation. */
function attestedResult(view, e, claimRid){
  if(e.type !== 'experiment_result' || e.creator !== 'user') return false;
  var p = e.payload, x = view.experiments.get(p.experimentId);
  return !!x && x.claim === claimRid && !x.legacyNoCriteria && nonEmpty(x.successCriteria) &&
    typeof x.criteriaLockedAt === 'number' && x.criteriaLockedAt < e.created &&
    nonEmpty(p.method) && nonEmpty(p.dataHash) && p.attested === true &&
    !!e.attest && e.attest.attestedBy === 'user';
}

function checkVerified(view, supports, claimRid){
  var ok = supports.some(function(e){ return e.payload.outcome === 'supports' && attestedResult(view, e, claimRid); });
  return ok ? [] : ['A user-attested experiment result is needed: criteria locked before the result, a method, and raw data by hash.'];
}

export function deriveStatus(view, claimRid){
  var supports = linked(view, claimRid, 'supports');
  var contra = linked(view, claimRid, 'contradicts');
  var checks = {
    theoretical: checkTheoretical(view, supports),
    established: checkEstablished(view, supports, claimRid),
    simulated:   checkSimulated(view, supports),
    verified:    checkVerified(view, supports, claimRid)
  };
  var status = 'speculative';
  ['theoretical', 'established', 'simulated', 'verified'].forEach(function(c){ if(!checks[c].length) status = c; });

  /* Implementation choice (flagged for approval): a valid, user-attested refuting result caps the claim at speculative. */
  var refuted = contra.some(function(e){ return attestedResult(view, e, claimRid) && e.payload.outcome === 'refutes'; });
  if(refuted) status = 'speculative';

  var legacy = 0;
  view.links.forEach(function(l){
    if(l.to === claimRid && view.evidence.has(l.from) && view.evidence.get(l.from).type === 'legacy_result') legacy++;
  });
  var counted = function(list){ return list.filter(function(e){ return e.type !== 'legacy_result'; }).length; };
  return {
    status: status,
    flags: { contested: contra.length > 0, refuted: refuted },
    counts: { supporting: counted(supports), contradicting: counted(contra), legacy: legacy },
    missing: checks
  };
}

/* Spec 1.5: a blueprint section shows the weakest novel claim it rests on. Established claims are background. */
export function sectionClass(statuses, rids){
  var weakest = null, background = [];
  rids.forEach(function(rid){
    var d = statuses.get(rid);
    if(!d) return;
    if(d.status === 'established'){ background.push(rid); return; }
    if(weakest === null || NOVEL_RANK[d.status] < NOVEL_RANK[weakest]) weakest = d.status;
  });
  return { weakest: weakest, background: background };
}
