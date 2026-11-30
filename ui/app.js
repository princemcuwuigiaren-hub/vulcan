import { idbStore } from '../core/store.js';
import { createVulcan } from '../core/ops.js';
import { loadView, deriveStatus } from '../core/status.js';
import { importMorpheusBackup } from '../core/importer.js';
import { exportBackup, importBackup } from '../core/backup.js';

var store = idbStore(), ops = createVulcan(store);
var S = { inv: null, tab: 'claims', claim: null, sheet: null, invs: [], view: null, stat: new Map(), persisted: null };
var root = document.getElementById('app');

/* ---------- helpers ---------- */
function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){ return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
function svg(p){ return '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true">' + p + '</svg>'; }
var IC = {
  claims: svg('<path d="M5 6h14M5 12h14M5 18h9"/>'),
  evidence: svg('<path d="M12 3 3 8l9 5 9-5-9-5Z"/><path d="m3 13 9 5 9-5"/>'),
  runs: svg('<path d="m6 4 12 8-12 8V4Z"/>'),
  backup: svg('<path d="M12 4v11m0 0-4-4m4 4 4-4M5 20h14"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  back: svg('<path d="m15 5-7 7 7 7"/>'),
  chev: svg('<path d="m6 9 6 6 6-6"/>')
};
var CLS = [
  { k: 'speculative', n: 'Speculative', g: '<circle cx="12" cy="12" r="8" stroke-dasharray="3 3"/>', d: 'An idea with no support yet.' },
  { k: 'theoretical', n: 'Theoretical', g: '<path d="M12 4 21 19H3L12 4Z"/>', d: 'Argued from listed assumptions and passed a consistency check.' },
  { k: 'established', n: 'Established', g: '<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/>', d: 'Known science, backed by matched sources.' },
  { k: 'simulated', n: 'Simulated', g: '<path d="M12 3 21 12 12 21 3 12 12 3Z"/>', d: 'A saved run, validated on a reference case, under stated assumptions.' },
  { k: 'verified', n: 'Verified', g: '<circle cx="12" cy="12" r="9"/><path d="m8 12.5 3 3 5-6"/>', d: 'Confirmed by an experiment you attested, with criteria set beforehand.' }
];
function badge(k, lg){
  var i = CLS.findIndex(function(c){ return c.k === k; }), c = CLS[i < 0 ? 0 : i];
  return '<span class="badge s' + (i < 0 ? 0 : i) + (lg ? ' lg' : '') + '"><svg viewBox="0 0 24 24" aria-hidden="true">' + c.g + '</svg>' + c.n + '</span>';
}
function ago(t){ var m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : m < 1440 ? Math.round(m / 60) + ' h ago' : Math.round(m / 1440) + ' d ago'; }
function toast(msg){
  var t = document.createElement('div'); t.className = 'toast'; t.setAttribute('role', 'status'); t.textContent = msg;
  document.body.appendChild(t); setTimeout(function(){ t.remove(); }, 3200);
}
function theme(mode){
  try{ if(mode) localStorage.setItem('vulcan-theme', mode); else mode = localStorage.getItem('vulcan-theme') || 'system'; }catch(e){ mode = mode || 'system'; }
  if(mode === 'system') document.documentElement.removeAttribute('data-theme'); else document.documentElement.setAttribute('data-theme', mode);
  return mode;
}

/* ---------- data ---------- */
async function load(){
  S.invs = (await store.all('investigations')).sort(function(a, b){ return b.created - a.created; });
  if(!S.inv || !S.invs.some(function(i){ return i.id === S.inv; })) S.inv = S.invs.length ? S.invs[0].id : null;
  S.stat = new Map();
  if(S.inv){
    S.view = await loadView(store, S.inv);
    S.view.claims.forEach(function(c, rid){ S.stat.set(rid, deriveStatus(S.view, rid)); });   /* the engine, never a stored status */
  }else S.view = null;
}
async function act(fn, okMsg){
  try{ var r = await fn(); await load(); render(); if(okMsg) toast(okMsg); return r; }
  catch(e){ openSheet({ type: 'msg', title: 'That did not work', body: e.message || String(e) }); }
}

/* ---------- history: sheets and claim detail each own one history entry, so back behaves ---------- */
function openSheet(s){ S.sheet = s; history.pushState({ v: 'sheet' }, ''); render(); }
function closeSheet(){ if(S.sheet) history.back(); }
function openClaim(rid){ S.claim = rid; history.pushState({ v: 'claim' }, ''); render(); }
function backClaim(){ if(S.claim) history.back(); }
window.addEventListener('popstate', function(){
  if(S.sheet) S.sheet = null; else if(S.claim) S.claim = null;
  render();
});

/* ---------- views ---------- */
function claimsView(){
  if(!S.view) return '<div class="empty"><b>No investigation yet</b>An investigation holds the claims, evidence and runs for one question.<br><br><button class="btn primary" data-act="new-inv">Create investigation</button></div>';
  var list = Array.from(S.view.claims.values()).sort(function(a, b){ return b.created - a.created; });
  if(!list.length) return '<div class="empty"><b>No claims yet</b>Add the first idea, even a wild one. It starts as Speculative and earns its class through evidence.</div>';
  return '<ul class="list">' + list.map(function(c){
    var d = S.stat.get(c.rid);
    return '<li><button class="row" data-act="claim" data-id="' + esc(c.rid) + '">' + badge(d.status) +
      (d.flags.refuted ? ' <span class="flag">Refuted</span>' : d.flags.contested ? ' <span class="flag">Contested</span>' : '') +
      '<div class="t">' + esc(c.text) + '</div><div class="meta">' + d.counts.supporting + ' supporting, ' + d.counts.contradicting + ' against' +
      (d.counts.legacy ? ', ' + d.counts.legacy + ' imported' : '') + '</div></button></li>';
  }).join('') + '</ul>';
}
function evLine(e, rel){
  var p = e.payload || {}, what = e.type === 'citation' ? (p.title || p.url) : e.type === 'run' || e.type === 'calculation' ? 'Run ' + String(p.runId).slice(0, 8) : e.type === 'experiment_result' ? p.method + ' (' + p.outcome + ')' : (p.text || p.verdict || '');
  var marks = [];
  if(e.attest && e.attest.matchedBy) marks.push('source matched');
  if(e.attest && e.attest.confirmedBy) marks.push('you confirmed');
  if(e.attest && e.attest.attestedBy) marks.push('you attested');
  return '<li class="row static"><div class="meta">' + esc(e.type.replace('_', ' ')) + ' &middot; ' + esc(rel) + ' &middot; by ' + esc(e.creator) + (marks.length ? ' &middot; ' + esc(marks.join(', ')) : '') + '</div><div class="t">' + esc(what) + '</div></li>';
}
function claimView(){
  var c = S.view && S.view.claims.get(S.claim);
  if(!c) return '<div class="empty"><b>Claim not found</b>It may belong to another investigation.</div>';
  var d = S.stat.get(c.rid), idx = CLS.findIndex(function(x){ return x.k === d.status; });
  var h = '<p class="claim">' + esc(c.text) + '</p><div>' + badge(d.status, true) + (d.flags.refuted ? ' <span class="flag">Refuted by an attested result</span>' : d.flags.contested ? ' <span class="flag">Contested</span>' : '') + '</div>' +
    '<p class="meta">' + esc(CLS[idx].d) + ' Status is worked out from the evidence and cannot be set by hand.</p>';
  var need = ['theoretical', 'established', 'simulated', 'verified'].filter(function(k){ return CLS.findIndex(function(x){ return x.k === k; }) > idx || d.missing[k].length; })
    .filter(function(k){ return d.missing[k].length; });
  h += '<h2>What each class still needs</h2>' + need.map(function(k){
    return '<div class="need"><b>' + CLS.find(function(x){ return x.k === k; }).n + '</b><ul>' + d.missing[k].map(function(m){ return '<li>' + esc(m) + '</li>'; }).join('') + '</ul></div>';
  }).join('');
  var items = [];
  S.view.links.forEach(function(l){ if(l.to === c.rid && S.view.evidence.has(l.from)) items.push(evLine(S.view.evidence.get(l.from), l.type)); });
  h += '<h2>Evidence</h2>' + (items.length ? '<ul class="list">' + items.join('') + '</ul>' : '<p class="meta">No evidence linked yet.</p>');
  return h;
}
function evidenceView(){
  if(!S.view) return '';
  var items = [];
  S.view.links.forEach(function(l){
    var e = S.view.evidence.get(l.from), c = S.view.claims.get(l.to);
    if(e && c) items.push(evLine(e, l.type).replace('</div></li>', '</div><div class="meta">About: ' + esc(c.text.slice(0, 90)) + '</div></li>'));
  });
  return items.length ? '<ul class="list">' + items.join('') + '</ul>' : '<div class="empty"><b>No evidence yet</b>Evidence appears here once it is linked to a claim.</div>';
}
var runsCache = [];
function runsView(){
  if(!runsCache.length) return '<div class="empty"><b>No runs yet</b>Calculations and simulations will be saved here with their code, inputs and environment.</div>';
  return '<ul class="list">' + runsCache.map(function(r){
    return '<li class="row static"><div class="meta">' + (r.isReference ? 'Reference case' : 'Run') + ' &middot; ' + (r.exitStatus === 0 ? 'finished' : 'failed (' + r.exitStatus + ')') + ' &middot; ' + ago(r.created) + '</div><div class="hash">code ' + esc(r.codeHash.slice(0, 16)) + '</div></li>';
  }).join('') + '</ul>';
}
function backupView(){
  var mode = theme();
  return '<div class="sec"><h2>Back up</h2><p class="meta">One file with every record and its hash. Importing it elsewhere checks each hash first.</p><button class="btn primary" data-act="export">' + IC.backup + 'Download backup</button></div>' +
    '<div class="sec"><h2>Restore</h2><div class="field"><label for="f-v">Vulcan backup file</label><input id="f-v" type="file" data-act="imp-v"></div>' +
    '<div class="field"><label for="f-m">Morpheus Lab backup file</label><input id="f-m" type="file" data-act="imp-m"></div>' +
    '<p class="meta">Importing never changes the original file. Imported claims start as Speculative.</p></div>' +
    '<div class="sec"><h2>Storage</h2><p class="meta">' + (S.persisted === true ? 'The browser has agreed to keep this data.' : S.persisted === false ? 'The browser may clear this data under storage pressure. Download backups regularly.' : 'Persistence status unavailable here.') + '</p>' +
    (S.persisted === false ? '<button class="btn" data-act="persist">Ask the browser to keep my data</button>' : '') + '</div>' +
    '<div class="sec"><h2>Appearance</h2><div class="seg" role="group" aria-label="Theme">' + ['system', 'light', 'dark'].map(function(m){ return '<button data-act="theme" data-m="' + m + '" aria-pressed="' + (mode === m) + '">' + m[0].toUpperCase() + m.slice(1) + '</button>'; }).join('') + '</div></div>';
}
function sheetView(){
  var s = S.sheet; if(!s) return '';
  var h = '<div class="scrim" data-act="scrim"><div class="sheet" role="dialog" aria-modal="true" aria-label="' + esc(s.title) + '"><h3>' + esc(s.title) + '</h3>';
  if(s.type === 'claim') h += '<div class="field"><label for="c-t">Claim</label><textarea id="c-t" maxlength="3000"></textarea></div><div class="field"><label for="c-k">Kind</label><select id="c-k"><option value="unclassified">Not sure yet</option><option value="existence">Existence</option><option value="mechanism">Mechanism</option><option value="quantity">Quantity</option><option value="design">Design</option><option value="constraint">Constraint</option></select></div><div class="actions"><button class="btn ghost" data-act="close">Discard</button><button class="btn primary" data-act="save-claim">Save claim</button></div>';
  else if(s.type === 'inv') h += '<div class="field"><label for="i-n">Investigation name</label><input id="i-n" maxlength="120"></div><div class="actions">' + (S.invs.length ? '<button class="btn ghost" data-act="close">Cancel</button>' : '') + '<button class="btn primary" data-act="save-inv">Create investigation</button></div>';
  else if(s.type === 'switch') h += '<ul class="list">' + S.invs.map(function(i){ return '<li><button class="row" data-act="pick" data-id="' + esc(i.id) + '"' + (i.id === S.inv ? ' aria-current="true"' : '') + '>' + esc(i.name) + '</button></li>'; }).join('') + '</ul><div class="actions"><button class="btn ghost" data-act="close">Close</button><button class="btn primary" data-act="new-inv">New investigation</button></div>';
  else h += '<p>' + esc(s.body) + '</p><div class="actions"><button class="btn primary" data-act="close">Done</button></div>';
  return h + '</div></div>';
}
function render(){
  var name = S.view ? (S.invs.find(function(i){ return i.id === S.inv; }) || {}).name : '';
  var tabs = [['claims', 'Claims'], ['evidence', 'Evidence'], ['runs', 'Runs'], ['backup', 'Backup']];
  var title = S.claim ? '' : { claims: 'Claims', evidence: 'Evidence', runs: 'Runs', backup: 'Backup' }[S.tab];
  var body = S.claim ? claimView() : S.tab === 'claims' ? claimsView() : S.tab === 'evidence' ? evidenceView() : S.tab === 'runs' ? runsView() : backupView();
  var top = S.claim ? '<button class="btn ghost icon" data-act="back" aria-label="Back">' + IC.back + '</button><h1>Claim</h1>' :
    '<h1>' + title + '</h1>' + (S.invs.length ? '<button class="inv" data-act="switch" aria-label="Switch investigation"><span>' + esc(name) + '</span>' + IC.chev + '</button>' : '') +
    (S.tab === 'claims' && S.inv ? '<button class="btn primary icon" data-act="add" aria-label="Add claim">' + IC.plus + '</button>' : '');
  root.innerHTML = '<header class="top">' + top + '</header><main id="main">' + body + '</main>' +
    '<nav class="tabs" aria-label="Sections">' + tabs.map(function(t){ return '<button class="tab" data-act="tab" data-t="' + t[0] + '"' + (S.tab === t[0] ? ' aria-current="page"' : '') + '>' + IC[t[0]] + t[1] + '</button>'; }).join('') + '</nav>' + sheetView();
  var f = root.querySelector('.sheet textarea, .sheet input:not([type=file])'); if(f) f.focus();
}

/* ---------- events ---------- */
function download(name, text){
  var a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'application/x-ndjson' })); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(function(){ URL.revokeObjectURL(a.href); }, 4000);
}
async function readFile(inp){ var f = inp.files && inp.files[0]; return f ? await f.text() : null; }
root.addEventListener('click', function(ev){
  var el = ev.target.closest('[data-act]'); if(!el) return;
  var a = el.dataset.act;
  if(a === 'scrim'){ if(ev.target === el) closeSheet(); return; }
  if(a === 'tab'){ if(S.claim){ S.claim = null; history.back(); } S.tab = el.dataset.t; if(S.tab === 'runs') loadRuns().then(render); else render(); return; }
  if(a === 'claim') openClaim(el.dataset.id);
  else if(a === 'back') backClaim();
  else if(a === 'add') openSheet({ type: 'claim', title: 'Add a claim' });
  else if(a === 'switch') openSheet({ type: 'switch', title: 'Investigations' });
  else if(a === 'new-inv'){
    if(S.sheet){ history.back(); setTimeout(function(){ openSheet({ type: 'inv', title: 'New investigation' }); }, 60); }
    else openSheet({ type: 'inv', title: 'New investigation' });
  }
  else if(a === 'pick'){ S.inv = el.dataset.id; S.claim = null; closeSheet(); act(function(){ return Promise.resolve(); }); }
  else if(a === 'close') closeSheet();
  else if(a === 'save-claim'){
    var t = document.getElementById('c-t').value, k = document.getElementById('c-k').value;
    if(!t.trim()){ toast('Write the claim first.'); return; }
    closeSheet(); setTimeout(function(){ act(function(){ return ops.createClaim('user', { inv: S.inv, text: t, kind: k }); }, 'Claim saved. It starts as Speculative.'); }, 60);
  }else if(a === 'save-inv'){
    var n = document.getElementById('i-n').value;
    if(!n.trim()){ toast('Give the investigation a name.'); return; }
    S.sheet = null; if(history.state && history.state.v === 'sheet') history.back();
    act(async function(){ var r = await ops.createInvestigation('user', { name: n }); S.inv = r.id; }, 'Investigation created.');
  }else if(a === 'export') act(async function(){ download('vulcan-backup-' + new Date().toISOString().slice(0, 10) + '.jsonl', await exportBackup(store)); }, 'Backup downloaded.');
  else if(a === 'persist') act(async function(){ S.persisted = navigator.storage && navigator.storage.persist ? await navigator.storage.persist() : null; });
  else if(a === 'theme'){ theme(el.dataset.m); render(); }
});
root.addEventListener('change', async function(ev){
  var el = ev.target; if(!el.dataset || !String(el.dataset.act).startsWith('imp-')) return;
  var text = await readFile(el); el.value = '';
  if(text === null) return;
  if(el.dataset.act === 'imp-v') act(async function(){
    var r = await importBackup(store, text);
    for(var inv of (await store.all('investigations'))) await ops.recompute(inv.id);
    openSheet({ type: 'msg', title: 'Backup restored', body: r.added + ' records added, ' + r.skipped + ' already present.' });
  });
  else act(async function(){
    var r = await importMorpheusBackup(store, text);
    for(var id of r.invIds) await ops.recompute(id);
    openSheet({ type: 'msg', title: 'Morpheus Lab backup imported', body: r.investigations + ' investigations, ' + r.claims + ' claims, ' + r.evidence + ' evidence items, ' + r.gaps + ' open questions. ' + r.skipped + ' already present, ' + r.unmapped.length + ' not mapped. All imported claims are Speculative.' });
  });
});
document.addEventListener('keydown', function(e){ if(e.key === 'Escape') closeSheet(); });
async function loadRuns(){ runsCache = S.inv ? (await store.byIndex('runs', 'inv', S.inv)).sort(function(a, b){ return b.created - a.created; }) : []; }

/* ---------- start ---------- */
(async function(){
  theme();
  try{ S.persisted = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted() : null; }catch(e){}
  try{ await load(); }
  catch(e){ root.innerHTML = '<div class="empty"><b>Storage is unavailable</b>' + esc(e.message || e) + '. Vulcan cannot save anything in this browser session.</div>'; return; }
  render();
  if(!S.invs.length) openSheet({ type: 'inv', title: 'Name your first investigation' });
  if('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(function(){});
})();
