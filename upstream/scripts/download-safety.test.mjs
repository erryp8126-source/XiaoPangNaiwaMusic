import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import test from 'node:test';
import axios from 'axios';

import {
  downloadCover, downloadResource, MAX_AUDIO_BYTES, MAX_COVER_BYTES
} from '../src/main/modules/downloadResource.ts';
import {
  downloadFileState, existingDownloadResult, findDownloadedSong
} from '../src/main/modules/downloadQueue.ts';
import {
  createDownloadClient, downloadBatch, preferDownloadedTrack, prepareDownload
} from '../src/renderer/services/downloadClient.ts';

const publicRecord = { address: '1.1.1.1', family: 4 };
const privateRecord = { address: '10.0.0.1', family: 4 };
const options = { timeout: 30000, maxBytes: MAX_AUDIO_BYTES };
const stream = (...chunks) => Readable.from(chunks.map(chunk => Buffer.from(chunk)));

test('拒绝非 HTTP、带凭据、私网、链路本地和混合 DNS 结果，发送请求前停止', async t => {
  const lookup = t.mock.method(dns, 'lookup', async () => [publicRecord, privateRecord]);
  const request = t.mock.method(axios, 'get', assert.fail);
  for (const url of [
    'file:///tmp/a', 'http://user:pass@1.1.1.1/song', 'http://localhost./',
    'http://127.0.0.1/', 'http://10.1.2.3/', 'http://169.254.1.1/',
    'https://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[fe80::1]/',
    'https://mix.example/song'
  ]) {
    await assert.rejects(downloadResource(url, assert.fail, options), /blocked/i);
  }
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(request.mock.callCount(), 0);
});

test('封面和音频逐跳验证，连接使用已验证的解析结果，拒绝重定向到内网', async t => {
  const lookup = t.mock.method(dns, 'lookup', async host =>
    host === 'private.example' ? [privateRecord] : [publicRecord]);
  const streams = [];
  const request = t.mock.method(axios, 'get', async (url, config) => {
    assert.equal(config.proxy, false);
    assert.equal(config.maxRedirects, 0);
    assert.equal(config.maxContentLength, MAX_COVER_BYTES);
    assert.equal(config.maxBodyLength, MAX_COVER_BYTES);
    const pinned = config.httpsAgent.options.lookup;
    const records = await new Promise((resolve, reject) => {
      pinned(new URL(url).hostname, { all: true }, (err, result) => err ? reject(err) : resolve(result));
    });
    assert.deepEqual(records, [publicRecord]);
    const location = streams.length ? '//private.example/cover' : '/next';
    const data = stream('discard');
    streams.push(data);
    return { status: 302, headers: { location }, data };
  });
  await assert.rejects(downloadCover('https://music.example/cover'), /non-public/i);
  assert.equal(lookup.mock.callCount(), 3);
  assert.equal(request.mock.callCount(), 2);
  assert.ok(streams.every(s => s.destroyed));
});

test('超大 Content-Length 在打开文件前拒绝，分块传输按实收字节限制，正常下载保留进度', async t => {
  let response;
  t.mock.method(axios, 'get', async (_url, config) => {
    assert.equal(config.maxContentLength, config.maxBodyLength);
    return response;
  });
  const url = 'https://1.1.1.1/audio';
  const chunks = [];
  const target = () => new Writable({
    write(chunk, _, done) { chunks.push(chunk.toString()); done(); }
  });
  response = { status: 200, headers: { 'content-length': String(500 * 1024 * 1024 + 1) }, data: stream('x') };
  await assert.rejects(downloadResource(url, assert.fail, options), /大小限制/);
  assert.ok(response.data.destroyed);
  response = { status: 200, headers: {}, data: stream('ab', 'cde') };
  await assert.rejects(downloadResource(url, target, { ...options, maxBytes: 4 }), /大小限制/);
  assert.deepEqual(chunks, ['ab']);
  assert.ok(response.data.destroyed);
  response = { status: 200, headers: { 'content-length': '4' }, data: stream('ab') };
  await assert.rejects(downloadResource(url, target, options), /不完整/);
  response = { status: 206, headers: { 'content-range': 'bytes 0-1/4' }, data: stream('ab') };
  await assert.rejects(downloadResource(url, assert.fail, options), /完整文件/);
  const progress = [];
  response = { status: 200, headers: { 'content-length': '4' }, data: stream('ab', 'cd') };
  assert.equal(await downloadResource(url, target, {
    ...options, maxBytes: 4, onProgress: (...args) => progress.push(args)
  }), 4);
  assert.deepEqual(progress, [[2, 4], [4, 4]]);
});

test('下载盘断开时列表和单曲均保留记录，重新挂载可找到，仅在文件确实消失时清理', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'download-volume-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const volume = join(dir, 'mounted');
  const offline = join(dir, 'offline');
  const file = join(volume, 'song.mp3');
  await mkdir(volume);
  await writeFile(file, 'sample');
  const records = { [file]: { id: 1 } };
  let saved = 0;
  const check = () => findDownloadedSong(records, 1, () => saved++);
  await rename(volume, offline);
  assert.equal(downloadFileState(file), 'unavailable');
  assert.equal(check(), undefined);
  assert.equal(saved, 0);
  await rename(offline, volume);
  assert.equal(check().path, file);
  await unlink(file);
  assert.equal(downloadFileState(file), 'missing');
  assert.equal(check(), undefined);
  assert.equal(saved, 1);
  assert.deepEqual(records, {});
});

test('已下载任务返回成功但单独计数，重复歌曲不再请求在线音源', async () => {
  const ipc = new EventEmitter();
  const track = { id: 42 };
  ipc.invoke = async () => ({ isDownloaded: true, localPath: 'local:///song.mp3' });
  await preferDownloadedTrack(track, ipc);
  assert.equal(prepareDownload(track), false);
  const client = createDownloadClient(ipc);
  ipc.send = (_, data) => {
    const result = data.filename === 'existing'
      ? existingDownloadResult({ path: 'song.mp3', info: track })
      : { success: data.filename === 'new' };
    ipc.emit('music-download-complete', {}, { ...data, ...result });
  };
  const send = filename => client({ filename, songInfo: track, url: 'https://music.example/song' });
  const existing = await send('existing');
  assert.equal(existing.success, true);
  assert.equal(existing.alreadyDownloaded, true);
  assert.deepEqual(await downloadBatch(['existing', 'new', 'failed'], send, { value: false }),
    { succeeded: 1, failed: 1, alreadyDownloaded: 1 });
});
