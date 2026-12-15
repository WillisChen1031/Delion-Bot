import { expect, it } from 'vitest';
import { serverRetryDelayMs } from '../../../src/core/agent/retry-hint';

const now = Date.parse('2026-12-15T00:00:00Z');
const delay = (status: number, headers: Record<string, string>) =>
  serverRetryDelayMs(status, headers, 120_000, now);

it('按服务端提示算出重试等待时间，限流重置时间只在 429 时采用，不超过上限', () => {
  expect(delay(503, { 'Retry-After-Ms': '250' })).toBe(250);
  expect(delay(429, { 'retry-after': '3' })).toBe(3_000);
  expect(delay(503, { 'retry-after': 'Tue, 15 Dec 2026 00:00:05 GMT' })).toBe(5_000);
  expect(delay(429, { 'x-ratelimit-reset-requests': '1m30s' })).toBe(90_000);
  expect(delay(429, { 'x-ratelimit-reset': String(now / 1000 + 7) })).toBe(7_000);
  expect(delay(503, { 'x-ratelimit-reset-requests': '1s' })).toBeUndefined();
  expect(delay(429, { 'retry-after': '3600' })).toBe(120_000);
  expect(delay(429, {})).toBeUndefined();
  expect(delay(200, { 'retry-after': '3' })).toBeUndefined();
});
