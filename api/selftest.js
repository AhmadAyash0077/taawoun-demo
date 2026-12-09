// Temporary storage check on a throwaway file (no app data). Removed after testing.
import { put, get, head } from '@vercel/blob';
const rd = async (r) => r ? Buffer.from(await new Response(r.stream).arrayBuffer()).toString() : null;
export default async function handler(req, res) {
  const P = 'taawoun/selftest2.bin', out = {};
  try {
    const a = await put(P, 'A-' + Date.now(), { access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'text/plain' });
    out.putA = a.etag;
    out.getA = await rd(await get(P, { access: 'private', useCache: false }));
    const b = await put(P, 'B-' + Date.now(), { access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'text/plain', ifMatch: a.etag });
    out.putB = b.etag;
    const g1 = await get(P, { access: 'private', useCache: false }); out.getB_nocache = { etag: g1.blob.etag, body: await rd(g1) };
    const g2 = await get(P, { access: 'private' }); out.getB_cache = { etag: g2.blob.etag, body: await rd(g2) };
    const h = await head(P); out.headB = h.etag;
    const g3 = await get(h.url + '?v=' + Date.now(), { access: 'private', useCache: false }); out.getB_bust = { etag: g3.blob.etag, body: await rd(g3) };
    try { await put(P, 'C', { access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'text/plain', ifMatch: g1.blob.etag }); out.ifMatchWithGetEtag = 'ok'; } catch (e) { out.ifMatchWithGetEtag = e.message.slice(0, 60); }
    const h2 = await head(P);
    try { await put(P, 'D', { access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'text/plain', ifMatch: h2.etag }); out.ifMatchWithHeadEtag = 'ok'; } catch (e) { out.ifMatchWithHeadEtag = e.message.slice(0, 60); }
    const st = await head('taawoun/state.bin'); out.state_head = st.etag;
    const sg = await get('taawoun/state.bin', { access: 'private', useCache: false }); out.state_get = sg.blob.etag;
  } catch (e) { out.error = e.constructor.name + ': ' + e.message; }
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json(out);
}
