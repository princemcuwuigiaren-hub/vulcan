/* Vulcan backup: JSON lines. Line 1 is a header, every other line is one record with its SHA-256.
   Import checks every hash and refuses the whole file on any problem, leaving existing data untouched.
   status_cache is not exported: it is derived and is rebuilt after import. */
import { STORES } from './store.js';
import { sha256, hashRecord, canonical } from './hash.js';

export class BackupError extends Error {
  constructor(code, msg){ super(msg); this.name = 'BackupError'; this.code = code; }
}
export const MAX_BACKUP_BYTES = 200 * 1024 * 1024;
const SKIP = ['status_cache', 'meta'];

export async function exportBackup(store, now){
  var lines = [], counts = {};
  var names = Object.keys(STORES).filter(function(s){ return SKIP.indexOf(s) < 0; });
  for(var i = 0; i < names.length; i++){
    var recs = (await store.all(names[i])).sort(function(a, b){ return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; });
    counts[names[i]] = recs.length;
    for(var j = 0; j < recs.length; j++) lines.push(canonical({ s: names[i], h: await hashRecord(recs[j]), r: recs[j] }));
  }
  var header = canonical({ app: 'vulcan', format: 1, exported: new Date((now || Date.now)()).toISOString(), counts: counts });
  return header + '\n' + lines.join('\n') + (lines.length ? '\n' : '');
}

export async function importBackup(store, text){
  if(typeof text !== 'string' || !text.length) throw new BackupError('EMPTY', 'The file is empty.');
  if(text.length > MAX_BACKUP_BYTES) throw new BackupError('TOO_BIG', 'The file is too large.');
  var lines = text.split('\n').filter(function(l){ return l.length; });
  var head;
  try{ head = JSON.parse(lines[0]); }catch(e){ throw new BackupError('NOT_BACKUP', 'The first line is not a Vulcan header.'); }
  if(!head || head.app !== 'vulcan') throw new BackupError('WRONG_APP', 'This is not a Vulcan backup.');
  if(head.format !== 1) throw new BackupError('WRONG_VERSION', 'Unsupported backup format: ' + head.format + '.');
  var puts = [], seen = new Set(), skipped = 0, added = 0;
  for(var i = 1; i < lines.length; i++){
    var o;
    try{ o = JSON.parse(lines[i]); }catch(e){ throw new BackupError('BAD_LINE', 'Line ' + (i + 1) + ' is not valid JSON.'); }
    if(!o || !STORES[o.s] || SKIP.indexOf(o.s) >= 0 || !o.r || typeof o.r.id !== 'string') throw new BackupError('BAD_LINE', 'Line ' + (i + 1) + ' is not a valid record.');
    if(await hashRecord(o.r) !== o.h) throw new BackupError('HASH_MISMATCH', 'Line ' + (i + 1) + ' does not match its hash. The file was changed or damaged.');
    var key = o.s + '/' + o.r.id;
    if(seen.has(key)) throw new BackupError('DUPLICATE', 'Line ' + (i + 1) + ' repeats a record.');
    seen.add(key);
    var have = await store.get(o.s, o.r.id);
    if(have){
      if(await hashRecord(have) === o.h){ skipped++; continue; }
      throw new BackupError('CONFLICT', 'Record ' + key + ' already exists with different content. Nothing was imported.');
    }
    puts.push({ store: o.s, rec: o.r }); added++;
  }
  if(puts.length) await store.commit(puts);
  return { added: added, skipped: skipped };
}
