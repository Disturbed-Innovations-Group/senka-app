/**
 * The daemon over HTTP/2, with HTTP/1.1 kept for every other client.
 *
 * Why: a browser opens at most six HTTP/1.1 connections to one host, and the
 * Senka app is a browser. Measured 2026-10-15: six held connections (event
 * streams, long POSTs) and the next click on a session waited inside the app
 * for 20 s while the daemon answered in about one. HTTP/2 carries every
 * request over ONE connection as separate streams (a hundred or more at once),
 * so that ceiling is gone. Browsers speak HTTP/2 only over TLS, which is why
 * this applies only when the daemon has a certificate; scripts, tests and
 * node clients still speak HTTP/1.1 to the same port (`allowHTTP1`).
 *
 * The request handler was written against node:http, and the compatibility
 * objects node:http2 hands it differ in two ways that matter here, both
 * corrected in this one place:
 *
 *  - No `host` header: HTTP/2 sends `:authority` instead. Owner trust on
 *    loopback (auth.ts), the MCP origin check and the pages origin check all
 *    read `host`; without it every panel call from the app would be a 401.
 *
 *  - `req.socket` is a new proxy object for every REQUEST, not one per
 *    connection. peer-process.ts remembers who is calling per socket object,
 *    so on that proxy it would run netstat and tasklist again for every
 *    request (1-3 s each under load). `connSocket` gives the connection's own
 *    socket, which is one object for the life of the connection.
 */

import type { IncomingMessage } from 'node:http';
import type { Http2SecureServer, Http2ServerRequest, ServerHttp2Session } from 'node:http2';

import type { Socket } from 'node:net';

/** An HTTP/2 request as the node:http handler expects it: with a `host` header. */
export function asHttp1Request(req: Http2ServerRequest): IncomingMessage {
  const authority = req.headers[':authority'];
  if (req.headers['host'] === undefined && typeof authority === 'string' && authority !== '') {
    req.headers['host'] = authority;
  }
  return req as unknown as IncomingMessage;
}

/**
 * The socket of the CONNECTION a request came over -- for HTTP/2 the session's,
 * stable across all its streams; for HTTP/1.1 the request's own.
 *
 * Read its fields before any await: an HTTP/2 session's socket THROWS
 * (ERR_HTTP2_SOCKET_UNBOUND) when read after its connection is gone, where a
 * plain socket would answer undefined.
 */
export function connSocket(req: IncomingMessage): Socket {
  const session = (req as unknown as { stream?: { session?: { socket?: Socket } } }).stream?.session;
  return session?.socket ?? req.socket;
}

/**
 * Connection-level trouble said in the daemon log. Node handles these itself
 * (no crash), but silently: a session reset under load reached the panel as
 * "the daemon did not answer" while the daemon looked idle -- the very symptom
 * HTTP/2 is here to end. Closing needs nothing here: Node 24's close() closes
 * every session gracefully, and the daemon ends its event streams first.
 */
export function logSessionTrouble(server: Http2SecureServer): void {
  server.on('sessionError', (e: Error, s: ServerHttp2Session) => {
    console.error(`http2: session error from ${peerOf(s)}: ${String(e)}`);
  });
  server.on('session', (s: ServerHttp2Session) => {
    const who = peerOf(s);
    s.on('goaway', (code: number) => {
      if (code !== 0) console.error(`http2: ${who} ended the connection with error code ${code}`);
    });
    s.on('frameError', (type: number, code: number) => {
      console.error(`http2: frame ${type} to ${who} failed with code ${code}`);
    });
  });
}

function peerOf(s: ServerHttp2Session): string {
  try {
    return `${s.socket.remoteAddress ?? '?'}:${s.socket.remotePort ?? '?'}`;
  } catch {
    // The socket is unbound once the session is gone; the log line still lands.
    return 'a closed connection';
  }
}
