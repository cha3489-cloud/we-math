// Idempotency-key reuse for user-submitted forms: a retry keeps its request id only while the
// request content is byte-for-byte identical; edited content gets a fresh id, so the server never
// sees one id with two payloads. A restored id whose content is unknown (fingerprint null, e.g.
// from sessionStorage after a reload) is adopted once and bound to the content it is sent with.
export function requestIdFor(pending, content, newId) {
  const fingerprint = JSON.stringify(content);
  if (pending && pending.fingerprint === fingerprint) return pending;
  if (pending && pending.fingerprint === null) return { id: pending.id, fingerprint };
  return { id: newId(), fingerprint };
}
