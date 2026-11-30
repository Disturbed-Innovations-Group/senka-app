// The box's ONLY way out: an HTTPS CONNECT proxy that tunnels to an allowlist
// of vendor API hosts and refuses everything else -- the host, the LAN, Senka.
//
// And, when Senka opened one for this run, ONE door: plain HTTP POST /mcp on
// port 3129, relayed to Senka's per-run route. The token for that route lives
// HERE, in the proxy's environment, and is added on the way out -- the box
// never holds it, so a box cannot reuse it anywhere else or after the run.
// Senka's certificate is PINNED by fingerprint: the relay talks to that one
// daemon or to nothing.
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import tls from 'node:tls';
const ALLOW = new Set((process.env.ALLOW ?? 'api.anthropic.com').split(',').map((s) => s.trim()).filter(Boolean));
const server = http.createServer((req, res) => {
  console.log(`DENY plain-http ${req.url}`);
  res.writeHead(403).end('plain HTTP is not allowed out of the box\n');
});
server.on('connect', (req, client, head) => {
  const [host, port] = String(req.url).split(':');
  if (!ALLOW.has(host) || port !== '443') {
    console.log(`DENY ${req.url}`);
    client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    return;
  }
  console.log(`ALLOW ${req.url}`);
  const up = net.connect(443, host, () => {
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    up.write(head);
    up.pipe(client);
    client.pipe(up);
  });
  up.on('error', () => client.destroy());
  client.on('error', () => up.destroy());
});

const DOOR_URL = process.env.DOOR_URL ?? '';
const DOOR_TOKEN = process.env.DOOR_TOKEN ?? '';
const DOOR_PIN = (process.env.DOOR_PIN ?? '').toUpperCase();
const MAX_BODY = 1024 * 1024;
const TIMEOUT_MS = 120_000;
// Checked ONCE, at start-up: a bad address or a missing pin keeps the door
// shut (said in the log), never a crash that would take the vendor tunnel down.
let door = null;
let doorWhy = '';
if (DOOR_URL !== '' && DOOR_TOKEN !== '') {
  try {
    const u = new URL(DOOR_URL);
    if (u.protocol !== 'https:') doorWhy = 'Senka is not https: the token is never sent unpinned';
    else if (!/^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/.test(DOOR_PIN)) doorWhy = 'no valid certificate pin';
    else door = u;
  } catch (e) {
    doorWhy = `bad door URL (${e?.message ?? e})`;
  }
}

/** A socket to Senka proven to be Senka (pinned cert) before a byte of the request -- or the token -- is written. */
function pinnedSocket(u) {
  return new Promise((resolve, reject) => {
    const s = tls.connect({ host: u.hostname, port: Number(u.port || 443), rejectUnauthorized: false }, () => {
      s.setTimeout(0);
      const fp = String(s.getPeerCertificate()?.fingerprint256 ?? '').toUpperCase();
      if (fp === '' || fp !== DOOR_PIN) {
        s.destroy();
        reject(new Error(`Senka's certificate does not match the pin (${fp || 'none'})`));
        return;
      }
      resolve(s);
    });
    s.setTimeout(10_000, () => s.destroy(new Error('Senka did not answer the TLS handshake within 10 s')));
    s.on('error', reject);
  });
}

function relay(req, res) {
  const deny = (code, msg) => {
    console.log(`DOOR ${code} ${msg}`);
    if (res.headersSent) return res.destroy();
    res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: msg } }));
  };
  req.on('error', () => res.destroy());
  res.on('error', () => undefined);
  if (req.method !== 'POST' || req.url !== '/mcp') return deny(405, 'only POST /mcp');
  const chunks = [];
  let size = 0;
  let tooBig = false;
  req.on('data', (c) => {
    size += c.length;
    if (size > MAX_BODY) tooBig = true;
    else chunks.push(c);
  });
  req.on('end', async () => {
    if (tooBig) return deny(413, 'request body too large');
    const body = Buffer.concat(chunks);
    const u = door;
    let sock;
    try {
      sock = await pinnedSocket(u);
    } catch (e) {
      return deny(502, String(e?.message ?? e));
    }
    const up = http.request(
      {
        method: 'POST',
        host: u.hostname,
        port: Number(u.port || 443),
        path: u.pathname,
        headers: {
          'content-type': 'application/json',
          'content-length': body.length,
          accept: 'application/json',
          authorization: `Bearer ${DOOR_TOKEN}`,
          ...(typeof req.headers['mcp-protocol-version'] === 'string' ? { 'mcp-protocol-version': req.headers['mcp-protocol-version'] } : {}),
        },
        createConnection: () => sock,
      },
      (r) => {
        console.log(`DOOR ${r.statusCode}`);
        // Senka dropping mid-answer must end the box's request, not hang it.
        r.on('error', () => res.destroy());
        r.on('aborted', () => res.destroy());
        res.writeHead(r.statusCode ?? 502, { 'content-type': r.headers['content-type'] ?? 'application/json' });
        r.pipe(res);
      },
    );
    // A tool that hangs is answered 504, not left to the box's own timeout.
    up.setTimeout(TIMEOUT_MS, () => up.destroy(new Error(`no answer within ${TIMEOUT_MS / 1000} s`)));
    up.on('error', (e) => deny(e.message.startsWith('no answer') ? 504 : 502, `Senka did not answer: ${e.message}`));
    up.end(body);
  });
}

// The door listens ONLY on the address this container had at start-up: the
// box's internal network, joined first. Docker's default network is connected
// afterwards (for the vendor tunnel), so no other container on the machine can
// reach the door.
const boxSide = Object.values(os.networkInterfaces()).flat().filter((a) => a && a.family === 'IPv4' && !a.internal).map((a) => a.address);
server.listen(3128, () => {
  if (DOOR_URL === '' || DOOR_TOKEN === '') {
    console.log(`box proxy up; allow: ${[...ALLOW].join(', ')}`);
    return;
  }
  if (door === null) {
    console.log(`DOOR not opened: ${doorWhy}`);
    console.log(`box proxy up; allow: ${[...ALLOW].join(', ')}; door CLOSED`);
    return;
  }
  if (boxSide.length !== 1) {
    console.log(`DOOR not opened: expected exactly one box-side address at start-up, saw ${boxSide.length}`);
    console.log(`box proxy up; allow: ${[...ALLOW].join(', ')}; door CLOSED`);
    return;
  }
  http.createServer(relay).listen(3129, boxSide[0], () => console.log(`box proxy up; allow: ${[...ALLOW].join(', ')}; door on ${boxSide[0]}:3129`));
});
