/**
 * Hard offline gate. Loaded with NODE_OPTIONS="--import ./test/deny-net.mjs"
 * so it also applies to forked children (tesseract worker).
 * Any attempt to open a socket, resolve DNS or fetch throws.
 */
import net from 'node:net';
import dns from 'node:dns';
import tls from 'node:tls';
import dgram from 'node:dgram';

const boom = (what) => () => {
  throw new Error(`NETWORK ACCESS ATTEMPTED (${what}) — localpdf-mcp must run offline`);
};

net.Socket.prototype.connect = boom('net.connect');
net.connect = boom('net.connect');
net.createConnection = boom('net.createConnection');
tls.connect = boom('tls.connect');
dgram.createSocket = boom('dgram.createSocket');
dns.lookup = boom('dns.lookup');
dns.resolve = boom('dns.resolve');
globalThis.fetch = boom('fetch');

if (typeof globalThis.WebSocket !== 'undefined') globalThis.WebSocket = boom('WebSocket');

globalThis.__NET_DENIED__ = true;
console.error('[deny-net] network blocked');
