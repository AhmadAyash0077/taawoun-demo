// Temporary storage check: writes and reads a throwaway file only (no app data).
import { put, get, head } from '@vercel/blob';
export default async function handler(req, res) {
  const P = 'taawoun/selftest.bin', out = {};
  try {
    const w1 = await put(P, Buffer.from('one-' + Date.now()), { access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'application/octet-stream' });
    out.putEtag = w1.etag;
    const h = await head(P); out.headEtag = h.etag;
    const g = await get(P, { access: 'private', useCache: false }); out.getEtag = g.blob.etag; out.getStatus = g.statusCode;
    const body = Buffer.from(await new Response(g.stream).arrayBuffer()); out.getLen = body.length;
    for (const [name, tag] of Object.entries({ put: w1.etag, head: h.etag, get: g.blob.etag })) {
      try { const r = await put(P, Buffer.from('two-' + name), { access: 'private', addRandomSuffix: false, allowOverwrite: true, ifMatch: tag }); out['ifMatch_' + name] = 'ok'; w1.etag = r.etag; h.etag = r.etag; }
      catch (e) { out['ifMatch_' + name] = e.constructor.name + ': ' + e.message.slice(0, 80); }
      const hh = await head(P); out['after_' + name] = hh.etag;
    }
  } catch (e) { out.error = e.constructor.name + ': ' + e.message; }
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json(out);
}
