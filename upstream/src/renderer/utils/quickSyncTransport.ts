/**
 * 同步口令云 CAS 乐观并发上传、冲突重拉重试（最多 3 次）及旧版 2 参 schema 自动降级辅助模块
 * （零 DOM / 零 Vue 依赖，可直接 Node 单测）
 */

export const MAX_OPTIMISTIC_CONFLICT_RETRIES = 3;

export interface QuickSyncRpcResponse {
  statusCode: number;
  body: any;
}

export interface FetchedRemoteBlob<TSnapshot> {
  ok: true;
  found: boolean;
  remoteSnapshot: TSnapshot | null;
  serverUpdatedAt: number;
  syncId?: string;
}

export interface FetchedRemoteFailure<TResult> {
  ok: false;
  result: TResult;
}

export type PrepareAttemptOutcome<TMeta, TResult> =
  | { action: 'stop'; result: TResult }
  | { action: 'upload'; encryptedEnvelope: string; commitMeta: TMeta };

export function parseRpcBodyObject(body: any): any | null {
  if (!body) return null;
  if (typeof body === 'object') return body;
  if (typeof body === 'string') {
    const trimmed = body.trim();
    if (!trimmed) return null;
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 识别自建 Supabase 仍停留在旧版 2 参 `put_sync_blob(p_sync_id, p_payload)` 时的函数签名缺失报错
 * 仅在明确提示 p_expected_updated_at / PGRST202 / 找不到带 3 参的 put_sync_blob 时降级回 2 参调用
 */
export function isLegacyPutSyncBlobSignatureError(statusCode: number, body: any): boolean {
  if (statusCode !== 404 && statusCode !== 400) return false;
  const parsed = parseRpcBodyObject(body);
  const code = String(parsed?.code || '').toUpperCase();
  const text =
    typeof body === 'string'
      ? body
      : JSON.stringify(parsed || {});

  if (/p_expected_updated_at/i.test(text)) {
    return true;
  }
  if (code === 'PGRST202' && /put_sync_blob/i.test(text)) {
    return true;
  }
  if (/Could not find the function public\.put_sync_blob/i.test(text)) {
    return true;
  }
  return false;
}

export async function executeQuickSyncWithOptimisticRetry<TSnapshot, TMeta, TResult>(params: {
  syncId: string;
  fetchRemote: () => Promise<FetchedRemoteBlob<TSnapshot> | FetchedRemoteFailure<TResult>>;
  prepareAttempt: (ctx: {
    found: boolean;
    remoteSnapshot: TSnapshot | null;
    serverUpdatedAt: number;
    retryAttempt: number;
  }) => Promise<PrepareAttemptOutcome<TMeta, TResult>>;
  putBlob: (payload: {
    p_sync_id: string;
    p_payload: string;
    p_expected_updated_at?: number;
  }) => Promise<QuickSyncRpcResponse>;
  onCommitSuccess: (putBody: any, commitMeta: TMeta) => Promise<TResult>;
  onHttpError: (statusCode: number, body: any) => TResult;
  onRejectedError: (errorCode: string, putBody: any) => TResult;
  onConflictExhausted: (retriesPerformed: number) => TResult;
  maxConflictRetries?: number;
  retryDelayMs?: number;
}): Promise<TResult> {
  const maxRetries = Math.max(0, params.maxConflictRetries ?? MAX_OPTIMISTIC_CONFLICT_RETRIES);
  const baseDelayMs = Math.max(0, params.retryDelayMs ?? 120);
  let useLegacyTwoParamPut = false;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const remoteRes = await params.fetchRemote();
    if (!remoteRes.ok) {
      return remoteRes.result;
    }

    const expectedUpdatedAt = remoteRes.found
      ? remoteRes.serverUpdatedAt > 0
        ? remoteRes.serverUpdatedAt
        : undefined
      : 0;

    const prepared = await params.prepareAttempt({
      found: remoteRes.found,
      remoteSnapshot: remoteRes.remoteSnapshot,
      serverUpdatedAt: remoteRes.serverUpdatedAt,
      retryAttempt: attempt
    });
    if (prepared.action === 'stop') {
      return prepared.result;
    }

    let putRes = await params.putBlob(
      useLegacyTwoParamPut || expectedUpdatedAt === undefined
        ? {
            p_sync_id: remoteRes.syncId ?? params.syncId,
            p_payload: prepared.encryptedEnvelope
          }
        : {
            p_sync_id: remoteRes.syncId ?? params.syncId,
            p_payload: prepared.encryptedEnvelope,
            p_expected_updated_at: expectedUpdatedAt
          }
    );

    if (
      !useLegacyTwoParamPut &&
      expectedUpdatedAt !== undefined &&
      isLegacyPutSyncBlobSignatureError(putRes.statusCode, putRes.body)
    ) {
      useLegacyTwoParamPut = true;
      putRes = await params.putBlob({
        p_sync_id: remoteRes.syncId ?? params.syncId,
        p_payload: prepared.encryptedEnvelope
      });
    }

    if (putRes.statusCode < 200 || putRes.statusCode >= 300) {
      return params.onHttpError(putRes.statusCode, putRes.body);
    }

    const putBody = parseRpcBodyObject(putRes.body);
    if (putBody && putBody.ok === false) {
      const errorCode = String(putBody.error || 'unknown');
      if (errorCode === 'conflict') {
        if (attempt < maxRetries) {
          if (baseDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, baseDelayMs * (attempt + 1)));
          }
          continue;
        }
        return params.onConflictExhausted(maxRetries);
      }
      return params.onRejectedError(errorCode, putBody);
    }

    return await params.onCommitSuccess(putBody, prepared.commitMeta);
  }

  return params.onConflictExhausted(maxRetries);
}

export interface MigrationBlobFetchResult {
  ok: boolean;
  found: boolean;
  payload: string | null;
  serverUpdatedAt: number;
  statusCode?: number;
  message?: string;
}

export interface LegacyToV3MigrationResult<TSnapshot> {
  ok: boolean;
  migrated?: boolean;
  alreadyMigrated?: boolean;
  serverSchemaOutdated?: boolean;
  verifyFailed?: boolean;
  errorCode?: string;
  statusCode?: number;
  message?: string;
  mergedSnapshot?: TSnapshot;
  newUpdatedAt?: number;
  oldMarkerUpdatedAt?: number;
}

/**
 * 将旧版 SHA-256 syncId 记录原子迁移至新版 PBKDF2-600k + HKDF v3 记录：
 * 1. 先读取并解密旧记录，与本机最新数据合并，写入新 v3 syncId 记录；
 * 2. 必须回读新 v3 记录并验证使用新口令解密成功，才会继续；
 * 3. 不新增 delete_sync_blob：使用带 p_expected_updated_at 的 3 参 put_sync_blob 将旧记录原子覆盖为空的“已迁移”标记（不含任何用户数据与新口令）；
 * 4. 覆盖旧记录遇到 conflict 时重新拉取旧记录、将期间并发增量合入新记录、重新回读校验后再重试 CAS 覆盖；
 * 5. 若服务端停留在旧 2 参 put_sync_blob（无法原子比较），直接中止并提示升级 SQL，绝不降级覆盖。
 */
export async function executeLegacyToV3Migration<TSnapshot>(params: {
  oldSyncId: string;
  newSyncId: string;
  decryptOld: (payload: string) => Promise<string>;
  encryptNew: (snapshot: TSnapshot) => Promise<string>;
  decryptNew: (payload: string) => Promise<string>;
  buildMigratedSnapshot: (oldSnapshot: TSnapshot) => Promise<TSnapshot> | TSnapshot;
  isMigratedMarker: (rawOrObj: unknown) => boolean;
  createMigratedMarker: () => string;
  getBlob: (syncId: string) => Promise<MigrationBlobFetchResult>;
  putBlob: (payload: {
    p_sync_id: string;
    p_payload: string;
    p_expected_updated_at: number;
  }) => Promise<QuickSyncRpcResponse>;
  maxConflictRetries?: number;
  retryDelayMs?: number;
}): Promise<LegacyToV3MigrationResult<TSnapshot>> {
  const maxRetries = Math.max(0, params.maxConflictRetries ?? MAX_OPTIMISTIC_CONFLICT_RETRIES);
  const baseDelayMs = Math.max(0, params.retryDelayMs ?? 150);
  let currentNewUpdatedAt = 0;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const oldRes = await params.getBlob(params.oldSyncId);
    if (!oldRes.ok) {
      return {
        ok: false,
        statusCode: oldRes.statusCode,
        message: oldRes.message || '读取旧口令云端数据失败，迁移已中止'
      };
    }
    if (!oldRes.found || !oldRes.payload || !oldRes.payload.trim()) {
      return {
        ok: false,
        message: '云端未找到可迁移的旧口令记录'
      };
    }
    if (params.isMigratedMarker(oldRes.payload)) {
      return {
        ok: false,
        alreadyMigrated: true,
        message: '该旧口令已在其他设备完成迁移，请直接输入迁移后的新口令'
      };
    }
    if (!(oldRes.serverUpdatedAt > 0)) {
      return {
        ok: false,
        serverSchemaOutdated: true,
        message: '服务端 Supabase SQL 缺少记录 updated_at / 原子比较支持，暂无法执行安全迁移；请先更新 schema.sql 后重试'
      };
    }

    let oldSnapshot: TSnapshot;
    try {
      const plain = await params.decryptOld(oldRes.payload);
      const parsed = JSON.parse(plain);
      if (!parsed || typeof parsed !== 'object') {
        return { ok: false, errorCode: 'decrypt', message: '旧口令云端数据格式异常，无法迁移' };
      }
      oldSnapshot = parsed as TSnapshot;
    } catch (err: any) {
      return {
        ok: false,
        errorCode: 'decrypt',
        message: err?.message || '旧口令云端数据解密失败，无法迁移'
      };
    }

    const mergedSnapshot = await params.buildMigratedSnapshot(oldSnapshot);
    const encryptedNewEnvelope = await params.encryptNew(mergedSnapshot);

    // 步骤 1：严格 3 参 CAS 写入新 v3 记录
    const putNewRes = await params.putBlob({
      p_sync_id: params.newSyncId,
      p_payload: encryptedNewEnvelope,
      p_expected_updated_at: currentNewUpdatedAt
    });
    if (isLegacyPutSyncBlobSignatureError(putNewRes.statusCode, putNewRes.body)) {
      return {
        ok: false,
        serverSchemaOutdated: true,
        statusCode: putNewRes.statusCode,
        message: '服务端 Supabase SQL 尚未升级至支持原子 CAS 比较的 put_sync_blob，无法执行安全迁移，请在服务端更新 schema.sql 后重试'
      };
    }
    if (putNewRes.statusCode < 200 || putNewRes.statusCode >= 300) {
      return {
        ok: false,
        statusCode: putNewRes.statusCode,
        message: `写入新口令记录失败（HTTP ${putNewRes.statusCode}），旧口令数据未改变`
      };
    }
    const putNewBody = parseRpcBodyObject(putNewRes.body);
    if (putNewBody && putNewBody.ok === false) {
      return {
        ok: false,
        errorCode: String(putNewBody.error || 'unknown'),
        message: `新口令记录写入被拒绝（${putNewBody.error || 'unknown'}），旧口令数据未改变`
      };
    }

    // 步骤 2：回读新 v3 记录并验证使用新口令解密成功，未通过绝不动旧记录
    const verifyRes = await params.getBlob(params.newSyncId);
    if (!verifyRes.ok || !verifyRes.found || !verifyRes.payload || !verifyRes.payload.trim()) {
      return {
        ok: false,
        verifyFailed: true,
        statusCode: verifyRes.statusCode,
        message: '新口令记录云端回读失败，已中止迁移，旧口令数据保持原样'
      };
    }
    try {
      const verifiedPlain = await params.decryptNew(verifyRes.payload);
      const verifiedObj = JSON.parse(verifiedPlain);
      if (!verifiedObj || typeof verifiedObj !== 'object') {
        throw new Error('回读解密结果无效');
      }
    } catch (err: any) {
      return {
        ok: false,
        verifyFailed: true,
        errorCode: 'decrypt',
        message: `新口令记录回读解密校验失败（${err?.message || '未知原因'}），已中止迁移，旧口令数据保持原样`
      };
    }

    currentNewUpdatedAt = verifyRes.serverUpdatedAt || Number(putNewBody?.updated_at) || 0;
    if (!(currentNewUpdatedAt > 0)) {
      return {
        ok: false,
        serverSchemaOutdated: true,
        message: '服务端未返回原子版本时间戳 updated_at，无法确认 CAS 安全性，已中止迁移'
      };
    }

    // 步骤 3：CAS 覆盖旧记录为无用户数据、无新口令的“已迁移”空标记
    const markerPayload = params.createMigratedMarker();
    const putOldRes = await params.putBlob({
      p_sync_id: params.oldSyncId,
      p_payload: markerPayload,
      p_expected_updated_at: oldRes.serverUpdatedAt
    });
    if (isLegacyPutSyncBlobSignatureError(putOldRes.statusCode, putOldRes.body)) {
      return {
        ok: false,
        serverSchemaOutdated: true,
        statusCode: putOldRes.statusCode,
        message: '服务端 Supabase SQL 尚未升级至支持原子 CAS 比较的 put_sync_blob，已停止覆盖旧口令，请在服务端更新 schema.sql 后重试'
      };
    }
    if (putOldRes.statusCode < 200 || putOldRes.statusCode >= 300) {
      return {
        ok: false,
        statusCode: putOldRes.statusCode,
        message: `标记旧口令为已迁移失败（HTTP ${putOldRes.statusCode}），旧口令原数据未覆盖`
      };
    }
    const putOldBody = parseRpcBodyObject(putOldRes.body);
    if (putOldBody && putOldBody.ok === false) {
      const errorCode = String(putOldBody.error || 'unknown');
      if (errorCode === 'conflict') {
        if (attempt < maxRetries) {
          if (baseDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, baseDelayMs * (attempt + 1)));
          }
          continue;
        }
        return {
          ok: false,
          errorCode: 'conflict',
          statusCode: 409,
          message: '迁移期间旧口令记录持续被其他设备并发修改（已重试多次仍冲突），请稍后再试'
        };
      }
      return {
        ok: false,
        errorCode,
        message: `旧口令标记写入被拒绝（${errorCode}）`
      };
    }

    return {
      ok: true,
      migrated: true,
      mergedSnapshot,
      newUpdatedAt: currentNewUpdatedAt,
      oldMarkerUpdatedAt: Number(putOldBody?.updated_at) || Date.now()
    };
  }

  return {
    ok: false,
    errorCode: 'conflict',
    statusCode: 409,
    message: '迁移期间发生并发修改冲突，请稍后重试'
  };
}
