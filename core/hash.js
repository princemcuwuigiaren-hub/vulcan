/* Canonical JSON and SHA-256. Uses the platform crypto API (browser or Node 20+). */

/* Stable JSON: object keys sorted, undefined dropped, so the same data always hashes the same. */
export function canonical(v){
  if(v === undefined) return 'null';
  if(v === null || typeof v !== 'object') return JSON.stringify(v);
  if(Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  return '{' + Object.keys(v).filter(function(k){ return v[k] !== undefined; }).sort()
    .map(function(k){ return JSON.stringify(k) + ':' + canonical(v[k]); }).join(',') + '}';
}

export async function sha256(text){
  var buf = new TextEncoder().encode(String(text));
  var d = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(d)).map(function(b){ return b.toString(16).padStart(2, '0'); }).join('');
}

export function hashRecord(rec){ return sha256(canonical(rec)); }
