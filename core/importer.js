/* Imports a Morpheus Lab backup file into Vulcan. Read-only with respect to the backup: nothing in it is
   changed, and the Lab's settings block (which holds AI provider details) is never read.
   Imported records are always Speculative. Old anchors arrive as unverified citations, old results as
   legacy evidence that counts toward no class, and old methods as experiments that can never lead to Verified.
   The import is repeatable: ids come from the source ids, and anything already imported is skipped. */
import { sha256 } from './hash.js';
import { eventFor } from './events.js';

export class ImportError extends Error {
  constructor(code, msg){ super(msg); this.name = 'ImportError'; this.code = code; }
}
export const MAX_IMPORT_BYTES = 50 * 1024 * 1024;

function nonEmpty(s){ return typeof s === 'string' && s.trim().length > 0; }
function clip(s, n){ s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) : s; }

export function parseBackup(text){
  if(typeof text !== 'string' || !text.length) throw new ImportError('EMPTY', 'The file is empty.');
  if(text.length > MAX_IMPORT_BYTES) throw new ImportError('TOO_BIG', 'The file is too large to import.');
  var o;
  try{ o = JSON.parse(text); }catch(e){ throw new ImportError('NOT_JSON', 'The file is not valid JSON.'); }
  if(!o || typeof o !== 'object' || o.app !== 'morpheus-lab') throw new ImportError('WRONG_APP', 'This is not a Morpheus Lab backup.');
  if(o.format !== 1) throw new ImportError('WRONG_VERSION', 'Unsupported backup format: ' + o.format + '. Only format 1 is supported.');
  if(!Array.isArray(o.projects)) throw new ImportError('BAD_SHAPE', 'The backup has no project list.');
  if(!o.projects.length) throw new ImportError('NO_PROJECTS', 'The backup contains no projects.');
  o.projects.forEach(function(p){
    if(!p || typeof p.id !== 'string' || !p.id) throw new ImportError('BAD_SHAPE', 'A project in the backup has no id.');
  });
  return o;
}

export async function importMorpheusBackup(store, text, opts){
  opts = opts || {};
  var now = opts.now || function(){ return Date.now(); };
  var newId = opts.newId || function(){ return crypto.randomUUID(); };
  var backup = parseBackup(text);
  var report = { invIds: [], investigations: 0, claims: 0, gaps: 0, assumptions: 0, experiments: 0, decisions: 0, evidence: 0, legacy: 0, skipped: 0, unmapped: [] };
  var puts = [], seen = new Set();

  async function idFor(key){ return (await sha256('morpheus-lab-import:' + key)).slice(0, 32); }
  async function exists(s, id){ return seen.has(s + '/' + id) || !!(await store.get(s, id)); }
  async function add(inv, s, rec, kind){
    if(await exists(s, rec.id)){ report.skipped++; return false; }
    seen.add(s + '/' + rec.id);
    puts.push({ store: s, rec: rec });
    puts.push({ store: 'events', rec: await eventFor({ newId: newId, now: now, inv: inv, actor: 'system', action: 'import', store: s, rec: rec, before: null }) });
    if(kind) report[kind]++;
    return true;
  }
  function common(inv, id, extra){
    return Object.assign({ id: id, rid: id, v: 1, inv: inv, creator: 'system', created: now(), supersedes: null, imported: true }, extra);
  }

  for(var pi = 0; pi < backup.projects.length; pi++){
    var p = backup.projects[pi];
    var inv = await idFor('project:' + p.id);
    var invRec = { id: inv, rid: inv, v: 1, inv: inv, name: clip(p.name || 'Imported project', 200), creator: 'system', created: now(), supersedes: null, imported: true, source: { app: 'morpheus-lab', projectId: p.id } };
    await add(inv, 'investigations', invRec, 'investigations');   /* if already imported, the rest below still fills in anything new */
    report.invIds.push(inv);

    var rids = {};   /* journal entry id -> { kind, rid } */
    var journal = Array.isArray(p.journal) ? p.journal.filter(function(e){ return e && typeof e.id === 'string'; }) : [];

    /* keep every original journal entry verbatim and read-only */
    for(var li = 0; li < journal.length; li++){
      var le = journal[li];
      await add(inv, 'legacy', { id: await idFor('legacy:' + p.id + ':' + le.id), inv: inv, kind: 'morpheus-journal', source: { projectId: p.id, entryId: le.id }, raw: le, created: now() }, 'legacy');
    }

    /* first pass: things that can be claimed, asked or assumed */
    for(var ji = 0; ji < journal.length; ji++){
      var e = journal[ji], text = clip(e.title && e.text && e.text !== e.title ? e.title + '. ' + e.text : (e.text || e.title), 3200);
      var id = await idFor('entry:' + p.id + ':' + e.id);
      if(['hypothesis', 'idea', 'observation', 'insight'].indexOf(e.type) >= 0){
        await add(inv, 'claims', common(inv, id, { text: text, kind: 'unclassified', legacyType: e.type }), 'claims'); rids[e.id] = { kind: 'claim', rid: id };
      }else if(e.type === 'question'){
        await add(inv, 'gaps', common(inv, id, { text: text, state: 'open' }), 'gaps'); rids[e.id] = { kind: 'gap', rid: id };
      }else if(e.type === 'assumption'){
        await add(inv, 'assumptions', common(inv, id, { text: text, regime: '', failsIf: '', tested: 'untested', retracted: false }), 'assumptions'); rids[e.id] = { kind: 'assumption', rid: id };
      }else if(e.type === 'decision'){
        await add(inv, 'decisions', common(inv, id, { choice: clip(e.title || e.text, 300), reasons: clip(e.text, 3000), rejected: [] }), 'decisions'); rids[e.id] = { kind: 'decision', rid: id };
      }else if(['method', 'result'].indexOf(e.type) < 0){
        report.unmapped.push(e.type + ':' + e.id);
      }
    }
    /* second pass: methods become experiments, results become legacy evidence linked through "of" */
    for(var mi = 0; mi < journal.length; mi++){
      var m = journal[mi];
      if(m.type !== 'method') continue;
      var tgt = rids[m.of], mid = await idFor('entry:' + p.id + ':' + m.id);
      var exp = common(inv, mid, { claim: tgt && tgt.kind === 'claim' ? tgt.rid : null, plan: clip(m.text || m.title, 3200), successCriteria: '', failureCriteria: '', criteriaLockedAt: null, legacyNoCriteria: true, state: 'legacy' });
      await add(inv, 'experiments', exp, 'experiments'); rids[m.id] = { kind: 'experiment', rid: mid, claim: exp.claim };
    }
    for(var ri = 0; ri < journal.length; ri++){
      var r = journal[ri];
      if(r.type !== 'result') continue;
      var parent = rids[r.of];
      var claimRid = parent ? (parent.kind === 'claim' ? parent.rid : parent.kind === 'experiment' ? parent.claim : null) : null;
      if(!claimRid){ report.unmapped.push('result:' + r.id); continue; }
      var evId = await idFor('entry:' + p.id + ':' + r.id);
      var evRec = common(inv, evId, { type: 'legacy_result', payload: { text: clip(r.text, 3000), evidence: clip(r.evidence, 600), verdict: clip(r.verdict, 20) }, attest: {}, retracted: false, hash: await sha256(clip(r.text, 3000)) });
      var made = await add(inv, 'evidence', evRec, 'evidence');
      if(made){
        var lt = r.verdict === 'supports' ? 'supports' : r.verdict === 'refutes' ? 'contradicts' : 'relates to';
        var lkId = await idFor('link:' + p.id + ':' + r.id);
        await add(inv, 'links', common(inv, lkId, { from: evId, to: claimRid, type: lt, retracted: false }), null);
      }
    }

    /* dissections: claims stay Speculative; old anchors are unverified citations; old verdicts stay in legacy only */
    var dz = Array.isArray(p.dz) ? p.dz : [];
    for(var di = 0; di < dz.length; di++){
      var d = dz[di];
      if(!d || !Array.isArray(d.claims)) continue;
      var dKey = String(d.ts || di);
      await add(inv, 'legacy', { id: await idFor('legacy:dz:' + p.id + ':' + dKey), inv: inv, kind: 'morpheus-dissection', source: { projectId: p.id, ts: d.ts || null }, raw: { idea: d.idea, claims: d.claims, summary: d.summary, fiction: d.fiction }, created: now() }, 'legacy');
      for(var ci = 0; ci < d.claims.length; ci++){
        var c = d.claims[ci];
        if(!c || !nonEmpty(c.text)) continue;
        var cid = await idFor('dzclaim:' + p.id + ':' + dKey + ':' + (c.id || ci));
        await add(inv, 'claims', common(inv, cid, { text: clip(c.text, 3200), kind: 'unclassified', legacyType: 'dissection' }), 'claims');
        var anchors = Array.isArray(c.anchors) ? c.anchors : [];
        for(var ai = 0; ai < anchors.length; ai++){
          var an = anchors[ai];
          if(!an || (!nonEmpty(an.what) && !nonEmpty(an.source))) continue;
          var aid = await idFor('dzanchor:' + p.id + ':' + dKey + ':' + (c.id || ci) + ':' + ai);
          var ae = common(inv, aid, { type: 'citation', payload: { title: clip(an.what, 300), url: clip(an.url, 500), source: clip(an.source, 300), retrievalRef: null, author: 'ai' }, attest: {}, retracted: false, hash: await sha256(clip(an.what, 300) + '|' + clip(an.url, 500)) });
          if(await add(inv, 'evidence', ae, 'evidence'))
            await add(inv, 'links', common(inv, await idFor('dzlink:' + aid), { from: aid, to: cid, type: 'supports', retracted: false }), null);
        }
      }
    }
  }
  if(puts.length) await store.commit(puts);   /* everything or nothing */
  return report;
}
