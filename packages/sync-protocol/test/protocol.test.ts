import { expect, test } from 'bun:test';
import fixture from '../fixtures/v2/frames.json';
import rest from '../fixtures/v2/rest.json';
import {
  API_ERROR_CODES,
  decodeFrame,
  EMAIL_OTP_PATTERN,
  encodeFrame,
  type Frame,
  formatInviteCode,
  INVITE_CODE_ALPHABET,
  INVITE_CODE_LENGTH,
  INVITE_CODE_TTL_MS,
  normalizeInviteCode,
  routes,
  routeTemplates,
} from '../src/index.js';

const bytes = (value: string) =>
  Uint8Array.from(atob(value), (char) => char.charCodeAt(0));

for (const { base64, decoded } of fixture.vectors) {
  test(`v2 conformance: ${decoded.type}`, () => {
    const wire = bytes(base64);
    const frame = (
      'payload' in decoded && decoded.payload
        ? { ...decoded, payload: bytes(decoded.payload) }
        : decoded
    ) as Frame;
    expect(decodeFrame(wire)).toEqual(frame);
    expect(encodeFrame(frame)).toEqual(wire);
    for (let end = 0; end < wire.length; end++) {
      expect(() => decodeFrame(wire.subarray(0, end))).toThrow();
    }
    expect(() => decodeFrame(wire, wire.length - 1)).toThrow('Oversized');
    expect(() => encodeFrame(frame, wire.length - 1)).toThrow();
    expect(decodeFrame(wire, wire.length)).toEqual(frame);
  });
}

for (const vector of fixture.negatives) {
  test(`rejects ${vector.name}`, () =>
    expect(() => decodeFrame(bytes(vector.base64))).toThrow());
}

test('rejects invalid UTF-8, unsafe numbers, wrong versions, tags and flags', () => {
  const revoked = encodeFrame({ type: 'revoked', reason: 'é' });
  revoked[revoked.length - 1] = 255;
  expect(() => decodeFrame(revoked)).toThrow();
  expect(() => encodeFrame({ type: 'revoked', reason: '\ud800' })).toThrow();
  const ping = encodeFrame({ type: 'ping', ts: Number.MAX_SAFE_INTEGER });
  for (const [offset, value] of [
    [3, 1],
    [4, 255],
    [5, 255],
  ]) {
    const malformed = ping.slice();
    malformed[offset] = value;
    expect(() => decodeFrame(malformed)).toThrow();
  }
  const ack = encodeFrame({
    type: 'ack',
    docId: 'a',
    clientOpId: 'op',
    seq: 1,
    duplicate: false,
  });
  ack[ack.length - 1] = 2;
  expect(() => decodeFrame(ack)).toThrow();
  expect(() => encodeFrame({ type: 'ping', ts: -1 })).toThrow();
});

test('REST fixtures cover auth, workspaces, membership, invitations and blob endpoints', () => {
  const id = 'workspace-1';
  const expected = [
    routes.otpRequest,
    routes.otpVerify,
    routes.emailChangeRequest,
    routes.emailChangeVerify,
    routes.passkeyHandoff,
    routes.passkeyExchange,
    routes.me,
    routes.billingCheckout,
    routes.billingPortal,
    routes.wsTicket,
    routes.logout,
    routes.workspaces,
    routes.workspace(id),
    routes.members(id),
    routes.member(id, 'user-2'),
    routes.leave(id),
    routes.invites(id),
    routes.invite(id, 'invite-1'),
    routes.invitePreview('example-invite'),
    routes.inviteRedeem('example-invite'),
    routes.blob(id, 'a'.repeat(64)),
  ];
  expect(new Set(rest.cases.map((item) => item.path))).toEqual(
    new Set(expected),
  );
  const otp = rest.cases.find((item) => item.path === routes.otpVerify)?.request
    ?.code;
  expect(otp).toBe('010203');
  expect(EMAIL_OTP_PATTERN.test(otp ?? '')).toBe(true);
  const emailChangeOtp = rest.cases.find(
    (item) => item.path === routes.emailChangeVerify,
  )?.request?.code;
  expect(emailChangeOtp).toBe('040506');
  expect(EMAIL_OTP_PATTERN.test(emailChangeOtp ?? '')).toBe(true);
  expect(EMAIL_OTP_PATTERN.test('123456\n')).toBe(false);
  expect(
    rest.cases
      .filter((item) => item.status === 401 || item.status === 402)
      .every((item) =>
        API_ERROR_CODES.includes(item.response?.code as 'unauthenticated'),
      ),
  ).toBe(true);
  expect(routes.member('x/y', 'user?')).toBe(
    '/v1/workspaces/x%2Fy/members/user%3F',
  );
  expect(() => routes.workspace('..')).toThrow();
  expect(routeTemplates.inviteRedeem.replace(':token', 'example-invite')).toBe(
    routes.inviteRedeem('example-invite'),
  );
});

test('Crockford Base32 short invite code normalization and formatting', () => {
  expect(INVITE_CODE_ALPHABET).toHaveLength(32);
  expect(INVITE_CODE_LENGTH).toBe(8);
  expect(INVITE_CODE_TTL_MS).toBe(600_000);
  expect(normalizeInviteCode('k7m4-px9r')).toBe('K7M4PX9R');
  expect(normalizeInviteCode('  o1iL - 2345 ')).toBe('01112345');
  expect(formatInviteCode('o1il2345')).toBe('0111-2345');
  expect(normalizeInviteCode('K7M4UX9R')).toBeNull();
  expect(normalizeInviteCode('K7M4PX9')).toBeNull();
  expect(normalizeInviteCode('K7M4PX9R9')).toBeNull();
  expect(normalizeInviteCode('K7M4_X9R')).toBeNull();
});
