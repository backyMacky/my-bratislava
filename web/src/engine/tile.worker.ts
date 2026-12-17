/** Fetches and decodes tiles off the main thread. */
import { decodeTile, extractTileTransferables } from './codec.ts';
const post = postMessage as unknown as (m: unknown, t?: Transferable[]) => void;
onmessage = async (e: MessageEvent<{ id: number; url: string }>) => {
  const { id, url } = e.data;
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error(String(r.status));
    const { head, s } = decodeTile(await r.arrayBuffer());
    const { transfer, bytes } = extractTileTransferables(s);
    post({ id, head, s, bytes }, transfer);
  } catch (err) {
    post({ id, error: String(err) });
  }
};
