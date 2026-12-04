#!/usr/bin/env python3
"""Read-only inspection of the `diplomamate` Cloudflare Worker.

Answers: when was it last deployed, how (wrangler / dashboard / api),
and whether it serves static assets (and their config). No writes.
Runs via the Cloudflare connector CLI (`cloudflare execute`).
"""
import json
import subprocess

CODE = """async () => {
  const safe = async (method, path) => {
    try {
      const r = await cloudflare.request({method, path});
      return {ok: r.success, result: r.result, errors: r.errors || [], keys: (r.result && typeof r.result === 'object') ? Object.keys(r.result).slice(0, 10) : null, snippet: JSON.stringify(r.result).slice(0, 600)};
    } catch (e) {
      return {ok: false, error: String(e && e.message ? e.message : e)};
    }
  };
  const list = await safe('GET', '/accounts/' + accountId + '/workers/scripts');
  const mine = (Array.isArray(list.result) ? list.result : []).filter((w) => w.id === 'diplomamate').map((w) => ({id: w.id, created_on: w.created_on, modified_on: w.modified_on, etag: w.etag, assets: w.assets || null}));
  const versions = await safe('GET', '/accounts/' + accountId + '/workers/scripts/diplomamate/versions?per_page=3');
  return {listOk: list.ok, listCount: Array.isArray(list.result) ? list.result.length : 0, diplomamate: mine, versions: {ok: versions.ok, keys: versions.keys, snippet: versions.snippet, errors: versions.errors || versions.error || null}};
}"""

result = subprocess.run(
    ["/opt/hatch/bin/cloudflare", "execute", "--arguments-json", json.dumps({"code": CODE})],
    capture_output=True, text=True, timeout=180,
)
print("STDOUT:", result.stdout[-3000:])
print("STDERR:", result.stderr[-1000:])
print("EXIT:", result.returncode)
