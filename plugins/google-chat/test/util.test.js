// Config parsing (service account key, subscription, space) and Google
// errors → clear, secret-free reasons.

import { describe, it, expect } from 'vitest';
import {
  credentialsKey,
  describeGoogleError,
  isMessageOf,
  isThreadOf,
  normalizeSpace,
  parseServiceAccount,
  userIdOf,
} from '../lib/util.js';
import { parseConfig } from '../lib/provider.js';
import { SA_A, SUB_A, grantError, grpcError, grpcTokenError, httpError } from './fakes.js';
import { isAuthError } from '../lib/util.js';

describe('parseServiceAccount', () => {
  it('reads the JSON key, also pasted on one line or base64-encoded', () => {
    const r = parseServiceAccount(SA_A);
    expect(r.ok).toBe(true);
    expect(r.credentials.client_email).toBe('swarm-bot@proj-a.iam.gserviceaccount.com');
    expect(r.credentials.private_key).toContain('\n');
    expect(parseServiceAccount(SA_A.replace(/\n/g, '')).ok).toBe(true);
    expect(parseServiceAccount(Buffer.from(SA_A).toString('base64')).ok).toBe(true);
  });

  it('accepts a key whose newlines were escaped twice', () => {
    const doubled = SA_A.replace(/\\n/g, '\\\\n');
    const r = parseServiceAccount(doubled);
    expect(r.ok).toBe(true);
    expect(r.credentials.private_key).toMatch(/-----\n/);
  });

  it('refuses what is not a service account key, without echoing it', () => {
    const secret = 'xoxb-not-a-key-1234';
    for (const v of [secret, '{"type":"authorized_user"}', '{"type":"service_account","client_email":"a@b"}', '']) {
      const r = parseServiceAccount(v);
      expect(r.ok).toBe(false);
      expect(r.error).not.toContain(secret);
    }
  });

  it('credentialsKey names the account and the key id, never the key', () => {
    const r = parseServiceAccount(SA_A);
    expect(credentialsKey(r.credentials)).toBe('swarm-bot@proj-a.iam.gserviceaccount.com#kA');
  });
});

describe('ids', () => {
  it('normalizes a space from its name, id or URL', () => {
    expect(normalizeSpace('spaces/AAAAbcd123')).toBe('spaces/AAAAbcd123');
    expect(normalizeSpace('AAAAbcd123')).toBe('spaces/AAAAbcd123');
    expect(normalizeSpace('https://chat.google.com/room/AAAAbcd123?cls=7')).toBe('spaces/AAAAbcd123');
    expect(normalizeSpace('https://chat.google.com/dm/xyzDM12345')).toBe('spaces/xyzDM12345');
    expect(normalizeSpace('https://mail.google.com/chat/u/0/#chat/space/AAAAbcd123')).toBe('spaces/AAAAbcd123');
    expect(normalizeSpace('https://chat.google.com/app/chat/AAQAWma4eBM')).toBe('spaces/AAQAWma4eBM');
    expect(normalizeSpace('https://evil.test/x y')).toBeNull();
    expect(normalizeSpace('spaces/../x')).toBeNull();
  });

  it('a message / thread name belongs to ONE space', () => {
    expect(isMessageOf('spaces/AAAA1', 'spaces/AAAA1/messages/abc.def')).toBe(true);
    expect(isMessageOf('spaces/AAAA1', 'spaces/AAAA12/messages/abc')).toBe(false);
    expect(isMessageOf('spaces/AAAA1', 'spaces/AAAA1/messages/../x')).toBe(false);
    expect(isThreadOf('spaces/AAAA1', 'spaces/AAAA1/threads/t1')).toBe(true);
    expect(isThreadOf('spaces/AAAA1', 'spaces/AAAA1')).toBe(false);
    expect(isThreadOf('spaces/AAAA1', 'spaces/AAAA2/threads/t1')).toBe(false);
  });

  it('a Google user id is the number of users/<id>', () => {
    expect(userIdOf('users/111111111111111111111')).toBe('111111111111111111111');
    expect(userIdOf('users/app')).toBeNull();
    expect(userIdOf('users/alice@acme.test')).toBeNull();
  });
});

describe('parseConfig', () => {
  it('needs all three fields, validates each, echoes no value', () => {
    expect(parseConfig({}).ok).toBe(false);
    expect(parseConfig({ serviceAccountJson: SA_A, subscription: 'chat-events', space: 'spaces/AAAA1' }).error).toMatch(/projects\/<project>/);
    const leak = parseConfig({ serviceAccountJson: SA_A, subscription: SUB_A, space: SA_A });
    expect(leak.ok).toBe(false);
    expect(leak.error).not.toContain('PRIVATE KEY');
    const ok = parseConfig({ serviceAccountJson: SA_A, subscription: SUB_A, space: 'https://chat.google.com/room/AAAAbcd123' });
    expect(ok).toMatchObject({ ok: true, space: 'spaces/AAAAbcd123', subscription: SUB_A });
  });
});

describe('describeGoogleError', () => {
  it('names the cause the operator can act on', () => {
    expect(describeGoogleError(grantError(), { account: 'a@b' })).toMatch(/key \(a@b\) was rejected \(invalid_grant/);
    expect(describeGoogleError(httpError(404, 'Requested entity was not found.'), { space: 'spaces/X1234' })).toMatch(
      /not a member of it — add the app/,
    );
    expect(describeGoogleError(httpError(403, 'Google Chat app not found. To create a Chat app, you must turn on the Chat API'))).toMatch(
      /no Chat app is configured/,
    );
    expect(describeGoogleError(httpError(429, 'quota'))).toMatch(/rate limited/);
    expect(describeGoogleError(grpcError(5, 'Resource not found'), { subscription: SUB_A })).toMatch(/subscription .* not found/);
    expect(describeGoogleError(grpcError(7, 'denied'))).toMatch(/Pub\/Sub Subscriber/);
    expect(describeGoogleError(grpcError(16, 'Request had invalid authentication credentials'))).toMatch(/not accepted/);
    // What grpc-js really reports for a deleted key (status 2).
    expect(isAuthError(grpcTokenError())).toBe(true);
    expect(describeGoogleError(grpcTokenError(), { account: 'a@b' })).toMatch(/key \(a@b\) was rejected \(invalid_grant/);
    expect(describeGoogleError(Object.assign(new Error('error:1E08010C:DECODER routines::unsupported'), { code: 'ERR_OSSL_UNSUPPORTED' }))).toMatch(
      /private_key .* cannot be read/,
    );
  });
});
