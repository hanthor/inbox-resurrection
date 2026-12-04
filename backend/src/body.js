// Reads a JSON request body for the inbox API. Caps the size and rejects
// malformed JSON instead of treating it as an empty object.
export const MAX_BODY_BYTES = 64 * 1024;

export async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > maxBytes) throw Object.assign(new Error('request body too large'), { status: 413 });
    chunks.push(c);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString() || '{}');
  } catch {
    throw Object.assign(new Error('invalid JSON body'), { status: 400 });
  }
}
