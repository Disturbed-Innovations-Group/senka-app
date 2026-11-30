export const OWNER_TEST_TOKEN = 'senka-http-owner-test-fixture';

export function ownerFetch(input: Parameters<typeof fetch>[0], init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${OWNER_TEST_TOKEN}`);
  return fetch(input, { ...init, headers });
}
