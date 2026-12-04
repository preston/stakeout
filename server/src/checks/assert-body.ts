import { JSONPath } from 'jsonpath-plus';
import { DOMParser } from '@xmldom/xmldom';
import { select } from 'xpath';

export const BODY_ASSERT_LIMIT = 2 * 1024 * 1024;
export type BodyAssertKind = 'text' | 'jsonpath' | 'xquery';

export interface BodyAssertResult {
  ok: boolean;
  error: string | null;
}

/** text is a case-sensitive substring. jsonpath optionally string-equals. xquery is XPath 1.0 over XML. */
export function assertBody(kind: BodyAssertKind, expression: string, expected: string | null, body: Buffer): BodyAssertResult {
  const query = expression.trim();
  if (!query) return { ok: false, error: 'assertion failed' };
  try {
    if (kind === 'text') return body.toString('utf8').includes(query) ? { ok: true, error: null } : { ok: false, error: 'assertion failed' };
    if (kind === 'jsonpath') return assertJson(query, expected, body);
    return assertXml(query, body);
  } catch {
    return { ok: false, error: 'assertion failed' };
  }
}

function assertJson(expression: string, expected: string | null, body: Buffer): BodyAssertResult {
  const json = JSON.parse(body.toString('utf8')) as object;
  const matches = JSONPath({ path: expression, json, wrap: true, eval: false }) as unknown[];
  if (!Array.isArray(matches) || matches.length === 0) return { ok: false, error: 'assertion failed' };
  if (expected == null || expected === '') return { ok: true, error: null };
  const value = matches.length === 1 ? matches[0] : matches;
  const actual = typeof value === 'string' ? value : JSON.stringify(value);
  return actual === expected ? { ok: true, error: null } : { ok: false, error: 'assertion failed' };
}

function assertXml(expression: string, body: Buffer): BodyAssertResult {
  let fatal = false;
  const document = new DOMParser({
    onError(level: string) { if (level !== 'warning') fatal = true; },
  }).parseFromString(body.toString('utf8'), 'text/xml');
  if (fatal || !document.documentElement) return { ok: false, error: 'assertion failed' };
  const selected = select(expression, document as never);
  return truthy(selected) ? { ok: true, error: null } : { ok: false, error: 'assertion failed' };
}

function truthy(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value);
  if (typeof value === 'string') return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return value != null;
}
