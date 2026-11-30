/* Storage schema and the two adapters (memory for tests, IndexedDB for the app).
   Contract: reads are get / all / byIndex. Writes go through commit(puts), which is all-or-nothing.
   Immutable stores never accept a second write to the same id: that is how append-only is enforced. */

export const SCHEMA_VERSION = 1;

export const STORES = {
  investigations: { immutable:true,  indexes:[] },
  claims:         { immutable:true,  indexes:[['inv', 'inv']] },
  assumptions:    { immutable:true,  indexes:[['inv', 'inv']] },
  gaps:           { immutable:true,  indexes:[['inv', 'inv']] },
  links:          { immutable:true,  indexes:[['inv', 'inv'], ['from', 'from'], ['to', 'to'], ['inv_type', ['inv', 'type']]] },
  evidence:       { immutable:true,  indexes:[['inv', 'inv'], ['inv_type', ['inv', 'type']], ['hash', 'hash']] },
  runs:           { immutable:true,  indexes:[['inv', 'inv'], ['codeHash', 'codeHash']] },
  experiments:    { immutable:true,  indexes:[['inv', 'inv'], ['claim', 'claim']] },
  decisions:      { immutable:true,  indexes:[['inv', 'inv']] },
  events:         { immutable:true,  indexes:[['inv_ts', ['inv', 'ts']], ['target', 'target']] },
  blobs:          { immutable:true,  indexes:[] },
  legacy:         { immutable:true,  indexes:[['inv', 'inv']] },
  retrievals:     { immutable:true,  indexes:[['inv', 'inv']] },
  status_cache:   { immutable:false, indexes:[['inv_status', ['inv', 'status']]] },
  meta:           { immutable:false, indexes:[] }
};

export class StoreError extends Error {
  constructor(code, msg){ super(msg); this.name = 'StoreError'; this.code = code; }
}

function keyOf(rec, kp){
  return Array.isArray(kp) ? kp.map(function(k){ return rec[k]; }) : rec[kp];
}
function indexPath(store, idx){
  var d = STORES[store].indexes.filter(function(x){ return x[0] === idx; })[0];
  if(!d) throw new StoreError('NO_INDEX', 'No index ' + idx + ' on ' + store);
  return d[1];
}
function checkStore(s){ if(!STORES[s]) throw new StoreError('NO_STORE', 'Unknown store ' + s); }

export function memoryStore(){
  var data = {};
  Object.keys(STORES).forEach(function(s){ data[s] = new Map(); });
  return {
    kind: 'memory',
    async get(s, id){ checkStore(s); var r = data[s].get(id); return r === undefined ? null : structuredClone(r); },
    async all(s){ checkStore(s); return Array.from(data[s].values()).map(function(r){ return structuredClone(r); }); },
    async byIndex(s, idx, key){
      checkStore(s);
      var kp = indexPath(s, idx), want = JSON.stringify(key);
      return Array.from(data[s].values()).filter(function(r){ return JSON.stringify(keyOf(r, kp)) === want; })
        .map(function(r){ return structuredClone(r); });
    },
    async commit(puts){
      var seen = new Set();
      puts.forEach(function(p){
        checkStore(p.store);
        if(!p.rec || typeof p.rec.id !== 'string' || !p.rec.id) throw new StoreError('BAD_RECORD', 'A record needs a string id');
        var k = p.store + '/' + p.rec.id;
        if(STORES[p.store].immutable && (data[p.store].has(p.rec.id) || seen.has(k)))
          throw new StoreError('IMMUTABLE', 'Record already exists and cannot be changed: ' + k);
        seen.add(k);
      });
      puts.forEach(function(p){ data[p.store].set(p.rec.id, structuredClone(p.rec)); });
    }
  };
}

/* IndexedDB adapter. NOT exercised by the automated tests (no IndexedDB in the test environment). */
export function idbStore(dbName, factory){
  dbName = dbName || 'vulcan';
  factory = factory || globalThis.indexedDB;
  var dbp = null;
  function open(){
    if(dbp) return dbp;
    dbp = new Promise(function(res, rej){
      var rq = factory.open(dbName, SCHEMA_VERSION);
      rq.onupgradeneeded = function(){
        var db = rq.result;
        Object.keys(STORES).forEach(function(name){
          if(db.objectStoreNames.contains(name)) return;
          var os = db.createObjectStore(name, { keyPath:'id' });
          STORES[name].indexes.forEach(function(d){ os.createIndex(d[0], d[1]); });
        });
      };
      rq.onsuccess = function(){ res(rq.result); };
      rq.onerror = function(){ dbp = null; rej(rq.error); };
      rq.onblocked = function(){ dbp = null; rej(new StoreError('BLOCKED', 'The database is open in another tab')); };
    });
    return dbp;
  }
  function req(r){ return new Promise(function(res, rej){ r.onsuccess = function(){ res(r.result); }; r.onerror = function(){ rej(r.error); }; }); }
  return {
    kind: 'idb',
    async get(s, id){ checkStore(s); var db = await open(); var r = await req(db.transaction(s).objectStore(s).get(id)); return r === undefined ? null : r; },
    async all(s){ checkStore(s); var db = await open(); return req(db.transaction(s).objectStore(s).getAll()); },
    async byIndex(s, idx, key){ checkStore(s); indexPath(s, idx); var db = await open(); return req(db.transaction(s).objectStore(s).index(idx).getAll(key)); },
    async commit(puts){
      puts.forEach(function(p){ checkStore(p.store); });
      var db = await open();
      var names = Array.from(new Set(puts.map(function(p){ return p.store; })));
      return new Promise(function(res, rej){
        var tx = db.transaction(names, 'readwrite');
        tx.oncomplete = function(){ res(); };
        tx.onerror = function(){ rej(tx.error); };
        tx.onabort = function(){ rej(tx.error || new StoreError('ABORTED', 'The write was aborted')); };
        try{
          puts.forEach(function(p){
            var os = tx.objectStore(p.store);
            if(STORES[p.store].immutable) os.add(p.rec); else os.put(p.rec);
          });
        }catch(e){ try{ tx.abort(); }catch(x){} rej(e); }
      });
    }
  };
}
