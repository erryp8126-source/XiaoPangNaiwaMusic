import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns/promises';
import { isIP } from 'node:net';

type Addresses = Array<{ address: string; family: number }>;
type Resolve = (host: string) => Promise<Addresses>;

// One instance per probe. safeFetchWithRedirects validates every record returned
// by dnsLookup before invoking fetchImpl, including each redirect's destination.
export function probeTransport(resolve: Resolve = host => dns.lookup(host, { all: true, verbatim: true }),
  request = (url: URL, options: https.RequestOptions, receive: (res: http.IncomingMessage) => void) =>
    (url.protocol === 'https:' ? https : http).request(url, options, receive)) {
  let snapshot: { host: string; records: Addresses } | undefined;
  return {
    async dnsLookup(host: string) {
      const records = (await resolve(host)).map(({ address }) => ({ address, family: isIP(address) }));
      if (!records.length || records.some(r => !r.family)) throw new Error('Invalid probe addresses');
      snapshot = { host, records };
      return records;
    },
    fetchImpl: (async (raw: string, init: RequestInit) => {
      const url = new URL(raw);
      const pinned = snapshot;
      snapshot = undefined;
      const host = url.hostname.replace(/^\[|\]$/g, '');
      if (!isIP(host) && pinned?.host !== host) throw new Error('Missing validated address');
      return new Promise<Response>((resolveResponse, reject) => {
        const req = request(url, {
          method: 'GET', agent: false, signal: init.signal ?? undefined,
          headers: Object.fromEntries(new Headers(init.headers)),
          // The original URL supplies Host, SNI and certificate verification.
          lookup(name, opts, callback) {
            if (!pinned || name !== pinned.host) {
              callback(new Error('Unexpected probe host'), '', 0);
              return;
            }
            const records = pinned.records.filter(r => !opts.family || opts.family === r.family);
            if (!records.length) callback(new Error('No validated address for this family'), '', 0);
            else if (opts.all) callback(null, records);
            else callback(null, records[0].address, records[0].family);
          }
        }, res => {
          try {
            const headers = new Headers();
            for (const [name, value] of Object.entries(res.headers)) {
              if (value !== undefined) headers.set(name, String(value));
            }
            resolveResponse(new Response(null, { status: res.statusCode ?? 502, headers }));
          } catch (error) { reject(error); }
          finally { res.destroy(); }
        });
        req.once('error', reject);
        req.end();
      });
    }) as typeof fetch
  };
}
