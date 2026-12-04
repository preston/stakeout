const EXPIRED = new Set(['CERT_HAS_EXPIRED']);
const INVALID = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_SIGNATURE_FAILURE',
  'CERT_NOT_YET_VALID',
  'CERT_REJECTED',
  'CERT_UNTRUSTED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

export function describeTransportError(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  if (EXPIRED.has(code)) return 'certificate expired';
  if (INVALID.has(code) || code.startsWith('CERT_') || code.startsWith('ERR_TLS_CERT')) return 'certificate invalid';
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 1000);
}
