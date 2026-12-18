import dns from 'node:dns/promises';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import type { LookupFunction } from 'node:net';
import { type Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import axios from 'axios';

import { validateOutboundUrl } from '../../../../netlify/functions/music-api.mts';

export const MAX_AUDIO_BYTES = 500 * 1024 * 1024;
export const MAX_COVER_BYTES = 10 * 1024 * 1024;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

async function checkedTarget(raw: string) {
  let addresses: { address: string; family: number }[] = [];
  const url = await validateOutboundUrl(raw, {
    allowAnyPublicHost: true,
    rejectCredentials: true,
    dnsLookup: async host => {
      addresses = await dns.lookup(host, { all: true, verbatim: true });
      return addresses;
    }
  });
  // 连接时只使用该跳已经通过校验的地址，保留域名用于 Host 和 TLS 证书验证。
  const lookup: LookupFunction = (host, options, callback) => {
    if (host !== url.hostname || !addresses.length) {
      return callback(new Error('下载地址与校验结果不符'), '');
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  };
  return { url, lookup };
}

export async function downloadResource(
  raw: string,
  destination: () => Writable,
  options: {
    maxBytes: number;
    timeout: number;
    onProgress?: (loaded: number, total: number) => void;
  }
) {
  const { maxBytes, timeout, onProgress } = options;
  for (let hop = 0; hop <= 5; hop++) {
    const { url, lookup } = await checkedTarget(raw);
    const { status, headers, data } = await axios.get<Readable>(url.href, {
      adapter: 'http',
      responseType: 'stream',
      proxy: false,
      maxRedirects: 0,
      validateStatus: () => true,
      httpAgent: new HttpAgent({ lookup }),
      httpsAgent: new HttpsAgent({ lookup }),
      headers: { 'Accept-Encoding': 'identity' },
      maxContentLength: maxBytes,
      maxBodyLength: maxBytes,
      timeout
    });
    try {
      if (REDIRECTS.has(status) && headers.location) {
        raw = new URL(headers.location, url).href;
        continue;
      }
      if (status !== 200 || headers['content-range'] != null) {
        throw new Error('下载源未返回完整文件');
      }
      const length = headers['content-length'];
      const total = length == null ? 0 : Number(length);
      if (total > maxBytes) throw new Error('下载文件超过大小限制');
      if (length != null && (!Number.isSafeInteger(total) || total <= 0)) {
        throw new Error('下载文件长度无效');
      }
      // 流式响应可能没有 Content-Length。超限的分块绝不传给写入端。
      let loaded = 0;
      const meter = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          loaded += chunk.length;
          if (loaded > maxBytes) return done(new Error('下载文件超过大小限制'));
          if (total && loaded > total) return done(new Error('下载文件长度不符'));
          onProgress?.(loaded, total);
          done(null, chunk);
        }
      });
      await pipeline(data, meter, destination());
      if (!loaded || (total && loaded !== total)) throw new Error('文件下载不完整');
      return loaded;
    } finally {
      data.destroy();
    }
  }
  throw new Error('下载重定向次数过多');
}

export async function downloadCover(url: string) {
  const chunks: Buffer[] = [];
  await downloadResource(url, () => new Writable({
    write(chunk: Buffer, _encoding, done) {
      chunks.push(chunk);
      done();
    }
  }), { maxBytes: MAX_COVER_BYTES, timeout: 10000 });
  return Buffer.concat(chunks);
}
