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
  recoveredFromMarker?: boolean;
  wroteNewBlob?: boolean;
  hadExistingNewBlob?: boolean;
  pendingDeletionConfirm?: boolean;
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

export type BeforeMigrationCloudWriteGate<TSnapshot> = (ctx: {
  oldSnapshot: TSnapshot;
  existingNewSnapshot: TSnapshot | null;
  mergedSnapshot: TSnapshot;
  oldServerUpdatedAt: number;
}) =>
  | Promise<{ allow: true } | { allow: false; pendingDeletionConfirm?: boolean; message?: string }>
  | { allow: true }
  | { allow: false; pendingDeletionConfirm?: boolean; message?: string };

/**
 * 将旧版 SHA-256 syncId 记录原子迁移至新版 PBKDF2-600k + HKDF v3 记录：
 * 1. 先读取并解密旧记录，并探测目标新 v3 syncId 是否已存在（若存在则复用其 updated_at 做 CAS 合并更新）；
 * 2. 必须回读新 v3 记录并验证使用新口令解密成功，才会继续；
 * 3. 不新增 delete_sync_blob：使用带 p_expected_updated_at 的 3 参 put_sync_blob 将旧记录原子覆盖为空的“已迁移”标记（不含任何用户数据与新口令）；
 * 4. 若标记写入抛出异常或返回不确定状态（如断网/5xx），自动回查旧记录是否已是迁移标记且新记录可被新口令解密，确认已完成则直接恢复成功；
 * 5. 覆盖旧记录遇到 conflict 时重新拉取旧/新记录并重试 CAS 覆盖；
 * 6. 若服务端停留在旧 2 参 put_sync_blob（无法原子比较），直接中止并提示升级 SQL，绝不降级覆盖。
 */
export async function executeLegacyToV3Migration<TSnapshot>(params: {
  oldSyncId: string;
  newSyncId: string;
  decryptOld: (payload: string) => Promise<string>;
  encryptNew: (snapshot: TSnapshot) => Promise<string>;
  decryptNew: (payload: string) => Promise<string>;
  buildMigratedSnapshot: (
    oldSnapshot: TSnapshot,
    existingNewSnapshot?: TSnapshot | null
  ) => Promise<TSnapshot> | TSnapshot;
  beforeCloudWrite?: BeforeMigrationCloudWriteGate<TSnapshot>;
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
  let wroteNewBlob = false;

  const isBlobFetchSucceeded = (res: MigrationBlobFetchResult | null | undefined): boolean =>
    Boolean(
      res &&
        res.ok &&
        (res.statusCode === undefined || (res.statusCode >= 200 && res.statusCode < 300))
    );

  const tryVerifyAlreadyCompletedOnCloud = async (): Promise<
    | { outcome: 'completed'; result: LegacyToV3MigrationResult<TSnapshot> }
    | { outcome: 'migrated_elsewhere' }
    | {
        outcome: 'not_migrated' | 'fetch_failed' | 'uncertain';
        statusCode?: number;
        errorCode?: string;
        message?: string;
      }
  > => {
    try {
      const recheckOld = await params.getBlob(params.oldSyncId);
      if (!isBlobFetchSucceeded(recheckOld)) {
        return {
          outcome: 'fetch_failed',
          statusCode: recheckOld?.statusCode,
          message: recheckOld?.message || '回查旧口令云端状态失败，待迁移新口令已保留，请稍后继续'
        };
      }
      if (!recheckOld.found || !recheckOld.payload || !params.isMigratedMarker(recheckOld.payload)) {
        return { outcome: 'not_migrated' };
      }
      const recheckNew = await params.getBlob(params.newSyncId);
      if (!isBlobFetchSucceeded(recheckNew)) {
        return {
          outcome: 'fetch_failed',
          statusCode: recheckNew?.statusCode,
          message: recheckNew?.message || '回查新口令云端记录失败，待迁移新口令已保留，请稍后继续'
        };
      }
      if (!recheckNew.found) {
        return { outcome: 'migrated_elsewhere' };
      }
      if (!recheckNew.payload || !recheckNew.payload.trim()) {
        return {
          outcome: 'uncertain',
          errorCode: 'decrypt',
          message: '云端新口令记录内容异常，迁移结果未知，待迁移新口令已保留，请稍后继续'
        };
      }
      try {
        const plain = await params.decryptNew(recheckNew.payload);
        const obj = JSON.parse(plain);
        if (!obj || typeof obj !== 'object') {
          return {
            outcome: 'uncertain',
            errorCode: 'decrypt',
            message: '新口令云端记录格式无效，迁移结果未知，待迁移新口令已保留，请稍后继续'
          };
        }
        return {
          outcome: 'completed',
          result: {
            ok: true,
            migrated: true,
            recoveredFromMarker: true,
            wroteNewBlob: true,
            mergedSnapshot: obj as TSnapshot,
            newUpdatedAt: recheckNew.serverUpdatedAt || Date.now(),
            oldMarkerUpdatedAt: recheckOld.serverUpdatedAt || Date.now()
          }
        };
      } catch (decErr: any) {
        return {
          outcome: 'uncertain',
          errorCode: 'decrypt',
          message: `新口令云端记录解密校验失败（${decErr?.message || '未知原因'}），迁移结果未知，待迁移新口令已保留，请稍后继续`
        };
      }
    } catch (err: any) {
      return {
        outcome: 'fetch_failed',
        message: err?.message
          ? `回查云端迁移状态异常（${err.message}），待迁移新口令已保留，请稍后继续`
          : '回查云端迁移状态异常，待迁移新口令已保留，请稍后继续'
      };
    }
  };

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const oldRes = await params.getBlob(params.oldSyncId);
    if (!isBlobFetchSucceeded(oldRes)) {
      return {
        ok: false,
        wroteNewBlob,
        statusCode: oldRes.statusCode,
        message: oldRes.message || '读取旧口令云端数据失败，迁移已中止'
      };
    }
    if (!oldRes.found || !oldRes.payload || !oldRes.payload.trim()) {
      return {
        ok: false,
        wroteNewBlob,
        message: '云端未找到可迁移的旧口令记录'
      };
    }
    if (params.isMigratedMarker(oldRes.payload)) {
      const recovery = await tryVerifyAlreadyCompletedOnCloud();
      if (recovery.outcome === 'completed') {
        return recovery.result;
      }
      if (recovery.outcome === 'migrated_elsewhere') {
        return {
          ok: false,
          alreadyMigrated: true,
          message: '该旧口令已在其他设备完成迁移，请直接输入迁移后的新口令'
        };
      }
      return {
        ok: false,
        wroteNewBlob,
        statusCode: recovery.statusCode,
        errorCode: recovery.errorCode,
        message:
          recovery.message ||
          '回查云端迁移状态失败（结果未知），待迁移新口令已保留，请稍后继续升级'
      };
    }
    if (!(oldRes.serverUpdatedAt > 0)) {
      return {
        ok: false,
        wroteNewBlob,
        serverSchemaOutdated: true,
        message: '服务端 Supabase SQL 缺少记录 updated_at / 原子比较支持，暂无法执行安全迁移；请先更新 schema.sql 后重试'
      };
    }

    let oldSnapshot: TSnapshot;
    try {
      const plain = await params.decryptOld(oldRes.payload);
      const parsed = JSON.parse(plain);
      if (!parsed || typeof parsed !== 'object') {
        return { ok: false, wroteNewBlob, errorCode: 'decrypt', message: '旧口令云端数据格式异常，无法迁移' };
      }
      oldSnapshot = parsed as TSnapshot;
    } catch (err: any) {
      return {
        ok: false,
        wroteNewBlob,
        errorCode: 'decrypt',
        message: err?.message || '旧口令云端数据解密失败，无法迁移'
      };
    }

    // 探测新 v3 记录是否已存在（失败重入/重启恢复时必须按现有 updated_at 做 CAS，不能固定传 0）
    const existingNewRes = await params.getBlob(params.newSyncId);
    if (!isBlobFetchSucceeded(existingNewRes)) {
      return {
        ok: false,
        wroteNewBlob,
        statusCode: existingNewRes.statusCode,
        message: existingNewRes.message || '查询新口令云端记录状态失败，已中止迁移'
      };
    }

    let currentNewUpdatedAt = 0;
    let existingNewSnapshot: TSnapshot | null = null;
    if (existingNewRes.found && existingNewRes.payload && existingNewRes.payload.trim()) {
      if (!(existingNewRes.serverUpdatedAt > 0)) {
        return {
          ok: false,
          wroteNewBlob,
          serverSchemaOutdated: true,
          message: '服务端未返回新口令记录 updated_at，无法确认 CAS 安全性，已中止迁移'
        };
      }
      try {
        const existingNewPlain = await params.decryptNew(existingNewRes.payload);
        const existingNewParsed = JSON.parse(existingNewPlain);
        if (!existingNewParsed || typeof existingNewParsed !== 'object') {
          throw new Error('已存在的新口令记录格式无效');
        }
        existingNewSnapshot = existingNewParsed as TSnapshot;
        currentNewUpdatedAt = existingNewRes.serverUpdatedAt;
      } catch (err: any) {
        return {
          ok: false,
          verifyFailed: true,
          wroteNewBlob,
          errorCode: 'decrypt',
          message: `已存在的新口令记录解密校验失败（${err?.message || '未知原因'}），已中止迁移`
        };
      }
    }

    const mergedSnapshot = await params.buildMigratedSnapshot(oldSnapshot, existingNewSnapshot);
    if (params.beforeCloudWrite) {
      const gateRes = await params.beforeCloudWrite({
        oldSnapshot,
        existingNewSnapshot,
        mergedSnapshot,
        oldServerUpdatedAt: oldRes.serverUpdatedAt
      });
      if (!gateRes.allow) {
        return {
          ok: false,
          wroteNewBlob,
          hadExistingNewBlob: Boolean(existingNewSnapshot),
          pendingDeletionConfirm: Boolean(gateRes.pendingDeletionConfirm),
          message: gateRes.message || '检测到待确认的远端删除操作，已暂停迁移'
        };
      }
    }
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
        wroteNewBlob,
        serverSchemaOutdated: true,
        statusCode: putNewRes.statusCode,
        message: '服务端 Supabase SQL 尚未升级至支持原子 CAS 比较的 put_sync_blob，无法执行安全迁移，请在服务端更新 schema.sql 后重试'
      };
    }
    if (putNewRes.statusCode < 200 || putNewRes.statusCode >= 300) {
      return {
        ok: false,
        wroteNewBlob,
        statusCode: putNewRes.statusCode,
        message: `写入新口令记录失败（HTTP ${putNewRes.statusCode}），旧口令数据未改变`
      };
    }
    const putNewBody = parseRpcBodyObject(putNewRes.body);
    if (putNewBody && putNewBody.ok === false) {
      const errorCode = String(putNewBody.error || 'unknown');
      if (errorCode === 'conflict') {
        if (attempt < maxRetries) {
          if (baseDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, baseDelayMs * (attempt + 1)));
          }
          continue;
        }
        return {
          ok: false,
          wroteNewBlob,
          errorCode: 'conflict',
          statusCode: 409,
          message: '新口令记录存在并发写入冲突，请稍后重试'
        };
      }
      return {
        ok: false,
        wroteNewBlob,
        errorCode,
        message: `新口令记录写入被拒绝（${errorCode}），旧口令数据未改变`
      };
    }
    wroteNewBlob = true;

    // 步骤 2：回读新 v3 记录并验证使用新口令解密成功，未通过绝不动旧记录
    const verifyRes = await params.getBlob(params.newSyncId);
    if (!isBlobFetchSucceeded(verifyRes) || !verifyRes.found || !verifyRes.payload || !verifyRes.payload.trim()) {
      return {
        ok: false,
        wroteNewBlob: true,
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
        wroteNewBlob: true,
        verifyFailed: true,
        errorCode: 'decrypt',
        message: `新口令记录回读解密校验失败（${err?.message || '未知原因'}），已中止迁移，旧口令数据保持原样`
      };
    }

    currentNewUpdatedAt = verifyRes.serverUpdatedAt || Number(putNewBody?.updated_at) || 0;
    if (!(currentNewUpdatedAt > 0)) {
      return {
        ok: false,
        wroteNewBlob: true,
        serverSchemaOutdated: true,
        message: '服务端未返回原子版本时间戳 updated_at，无法确认 CAS 安全性，已中止迁移'
      };
    }

    // 步骤 3：CAS 覆盖旧记录为无用户数据、无新口令的“已迁移”空标记
    const markerPayload = params.createMigratedMarker();
    let putOldRes: QuickSyncRpcResponse | null = null;
    let putOldThrewMessage = '';
    try {
      putOldRes = await params.putBlob({
        p_sync_id: params.oldSyncId,
        p_payload: markerPayload,
        p_expected_updated_at: oldRes.serverUpdatedAt
      });
    } catch (err: any) {
      putOldThrewMessage = err?.message || String(err || '写入旧口令标记请求异常');
    }

    const putOldParsedBody = putOldRes ? parseRpcBodyObject(putOldRes.body) : null;
    const isUncertainMarkerOutcome =
      !putOldRes ||
      putOldRes.statusCode === 0 ||
      putOldRes.statusCode >= 500 ||
      (putOldRes.statusCode >= 200 && putOldRes.statusCode < 300 && !putOldParsedBody);

    if (isUncertainMarkerOutcome) {
      const recovery = await tryVerifyAlreadyCompletedOnCloud();
      if (recovery.outcome === 'completed') {
        return recovery.result;
      }
      if (recovery.outcome === 'migrated_elsewhere') {
        return {
          ok: false,
          alreadyMigrated: true,
          message: '该旧口令已在其他设备完成迁移，请直接输入迁移后的新口令'
        };
      }
      if (recovery.outcome === 'fetch_failed' || recovery.outcome === 'uncertain') {
        return {
          ok: false,
          wroteNewBlob: true,
          statusCode: recovery.statusCode ?? putOldRes?.statusCode,
          errorCode: recovery.errorCode,
          message:
            recovery.message ||
            '标记旧口令状态未知且回查云端失败，待迁移新口令已保留，请稍后继续升级'
        };
      }
      const status = putOldRes?.statusCode;
      return {
        ok: false,
        wroteNewBlob: true,
        statusCode: status,
        message: putOldThrewMessage
          ? `标记旧口令为已迁移时请求异常（${putOldThrewMessage}），请再次点击继续迁移`
          : `标记旧口令为已迁移失败（HTTP ${status ?? 0}），旧口令原数据未覆盖`
      };
    }

    if (isLegacyPutSyncBlobSignatureError(putOldRes!.statusCode, putOldRes!.body)) {
      return {
        ok: false,
        wroteNewBlob: true,
        serverSchemaOutdated: true,
        statusCode: putOldRes!.statusCode,
        message: '服务端 Supabase SQL 尚未升级至支持原子 CAS 比较的 put_sync_blob，已停止覆盖旧口令，请在服务端更新 schema.sql 后重试'
      };
    }
    if (putOldRes!.statusCode < 200 || putOldRes!.statusCode >= 300) {
      return {
        ok: false,
        wroteNewBlob: true,
        statusCode: putOldRes!.statusCode,
        message: `标记旧口令为已迁移失败（HTTP ${putOldRes!.statusCode}），旧口令原数据未覆盖`
      };
    }
    const putOldBody = putOldParsedBody;
    if (putOldBody && putOldBody.ok === false) {
      const errorCode = String(putOldBody.error || 'unknown');
      if (errorCode === 'conflict') {
        if (attempt < maxRetries) {
          if (baseDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, baseDelayMs * (attempt + 1)));
          }
          continue;
        }
        const finalCheck = await tryVerifyAlreadyCompletedOnCloud();
        if (finalCheck.outcome === 'completed') {
          return finalCheck.result;
        }
        if (finalCheck.outcome === 'migrated_elsewhere') {
          return {
            ok: false,
            alreadyMigrated: true,
            message: '该旧口令已在其他设备完成迁移，请直接输入迁移后的新口令'
          };
        }
        if (finalCheck.outcome === 'fetch_failed' || finalCheck.outcome === 'uncertain') {
          return {
            ok: false,
            wroteNewBlob: true,
            errorCode: finalCheck.errorCode,
            statusCode: finalCheck.statusCode ?? 409,
            message:
              finalCheck.message ||
              '回查云端迁移状态失败（结果未知），待迁移新口令已保留，请稍后继续升级'
          };
        }
        return {
          ok: false,
          wroteNewBlob: true,
          errorCode: 'conflict',
          statusCode: 409,
          message: '迁移期间旧口令记录持续被其他设备并发修改（已重试多次仍冲突），请稍后再试'
        };
      }
      return {
        ok: false,
        wroteNewBlob: true,
        errorCode,
        message: `旧口令标记写入被拒绝（${errorCode}）`
      };
    }

    return {
      ok: true,
      migrated: true,
      wroteNewBlob: true,
      mergedSnapshot,
      newUpdatedAt: currentNewUpdatedAt,
      oldMarkerUpdatedAt: Number(putOldBody?.updated_at) || Date.now()
    };
  }

  return {
    ok: false,
    wroteNewBlob,
    errorCode: 'conflict',
    statusCode: 409,
    message: '迁移期间发生并发修改冲突，请稍后重试'
  };
}

export interface CrashSafeMigrationPendingMeta {
  oldSyncId: string;
  newSyncId: string;
  createdAt: number;
}

export interface CrashSafeQuickSyncMigrationResult<TSnapshot, TApplyResult> {
  ok: boolean;
  migrated: boolean;
  recoveredFromMarker?: boolean;
  localApplyFailed?: boolean;
  pendingDeletionConfirm?: boolean;
  pendingMigrationMismatch?: boolean;
  needsWebCodeBackupConfirm?: boolean;
  alreadyMigrated?: boolean;
  serverSchemaOutdated?: boolean;
  syncCode?: string;
  pendingMigrationCode?: string;
  errorCode?: string;
  statusCode?: number;
  message?: string;
  migRes?: LegacyToV3MigrationResult<TSnapshot>;
  applyResult?: TApplyResult;
  error?: unknown;
}

export type PendingMigrationOwnershipStatus = 'none' | 'match' | 'mismatch';

/**
 * 判断本地持久化的待迁移新口令是否严格归属于当前正在操作的旧口令：
 * - 只有 pendingCode 非空且 meta.oldSyncId 与 currentOldSyncId 均非空并完全相等时返回 'match'；
 * - pendingCode 非空但 meta 缺失或 oldSyncId 不匹配时返回 'mismatch'，绝不允许复用或覆盖。
 */
export function resolvePendingMigrationOwnership(params: {
  pendingCode?: string | null;
  pendingMeta?: Pick<CrashSafeMigrationPendingMeta, 'oldSyncId'> | null;
  currentOldSyncId?: string | null;
}): PendingMigrationOwnershipStatus {
  const pendingCode = String(params.pendingCode || '').trim();
  if (!pendingCode) return 'none';
  const metaOld = String(params.pendingMeta?.oldSyncId || '').trim();
  const curOld = String(params.currentOldSyncId || '').trim();
  if (metaOld && curOld && metaOld === curOld) {
    return 'match';
  }
  return 'mismatch';
}

export function shouldClearPendingMigrationAfterRestore(params: {
  recoveredCode?: string | null;
  pendingMigrationCode?: string | null;
  syncSucceeded: boolean;
}): boolean {
  if (!params.syncSucceeded) return false;
  const normalize = (v?: string | null) =>
    String(v || '')
      .trim()
      .replace(/\s+/g, '')
      .toUpperCase();
  const recovered = normalize(params.recoveredCode);
  const pending = normalize(params.pendingMigrationCode);
  return Boolean(recovered && pending && recovered === pending);
}

/**
 * 崩溃安全、可断点恢复的迁移总控编排：
 * 1. 先复用已持久化的待迁移新口令（若无则生成并先按现有口令同等保护方式持久化），然后才允许任何云端写入；
 * 2. 执行原子迁移（含已有 v3 记录 updated_at 复用与不确定标记结果的回查恢复）；
 * 3. 云端成功后先切换并持久化新口令，再应用本机数据（本机应用异常绝不回退新口令，也不丢失新口令）；
 * 4. 任何失败路径均向调用方返回当前新口令（除确定被其他设备迁走的情形外）以便用户复制保留与重试。
 */
export async function runCrashSafeQuickSyncMigration<TSnapshot, TApplyResult>(params: {
  oldSyncId: string;
  generateNewCode: () => string;
  preferredNewCode?: string;
  abandonMismatchedPending?: boolean;
  requireNewCodeBackupConfirm?: boolean;
  isNewCodeBackupConfirmed?: (candidateNewCode: string) => boolean;
  deriveNewSyncId: (newCode: string) => Promise<string>;
  loadPendingMigration: () =>
    | Promise<{ newCode: string; meta: CrashSafeMigrationPendingMeta | null }>
    | { newCode: string; meta: CrashSafeMigrationPendingMeta | null };
  savePendingMigration: (newCode: string, meta: CrashSafeMigrationPendingMeta) => Promise<boolean> | boolean;
  clearPendingMigration: () => Promise<void> | void;
  decryptOld: (payload: string) => Promise<string>;
  encryptNew: (snapshot: TSnapshot, newCode: string) => Promise<string>;
  decryptNew: (payload: string, newCode: string) => Promise<string>;
  buildMigratedSnapshot: (
    oldSnapshot: TSnapshot,
    existingNewSnapshot?: TSnapshot | null
  ) => Promise<TSnapshot> | TSnapshot;
  beforeCloudWrite?: BeforeMigrationCloudWriteGate<TSnapshot>;
  isMigratedMarker: (rawOrObj: unknown) => boolean;
  createMigratedMarker: () => string;
  getBlob: (syncId: string) => Promise<MigrationBlobFetchResult>;
  putBlob: (payload: {
    p_sync_id: string;
    p_payload: string;
    p_expected_updated_at: number;
  }) => Promise<QuickSyncRpcResponse>;
  persistSwitchedCode: (newCode: string) => Promise<boolean> | boolean;
  applyLocalSnapshot: (
    mergedSnapshot: TSnapshot,
    migRes: LegacyToV3MigrationResult<TSnapshot>
  ) => Promise<TApplyResult>;
  maxConflictRetries?: number;
  retryDelayMs?: number;
}): Promise<CrashSafeQuickSyncMigrationResult<TSnapshot, TApplyResult>> {
  const existingPending = await params.loadPendingMigration();
  const ownership = resolvePendingMigrationOwnership({
    pendingCode: existingPending.newCode,
    pendingMeta: existingPending.meta,
    currentOldSyncId: params.oldSyncId
  });
  const existingCode = String(existingPending.newCode || '').trim();
  if (ownership === 'mismatch' && params.abandonMismatchedPending !== true) {
    return {
      ok: false,
      migrated: false,
      pendingMigrationMismatch: true,
      pendingMigrationCode: existingCode,
      message: existingPending.meta?.oldSyncId
        ? '本设备已保存另一个旧口令尚未完成的待迁移新口令，无法复用或覆盖。请先切回原旧口令完成升级，或在确认保存并放弃原待迁移口令后再继续。'
        : '本设备存在缺少来源绑定信息的待迁移新口令，为防止数据串号已中止升级。请先复制保存该待迁移口令，确认放弃后再继续。'
    };
  }
  if (ownership === 'mismatch' && params.abandonMismatchedPending === true) {
    await params.clearPendingMigration();
  }
  const canReuseExisting = ownership === 'match';
  const preferred =
    typeof params.preferredNewCode === 'string' ? params.preferredNewCode.trim() : '';
  const canonicalCode = (code: string) => code.replace(/\s+/g, '').toUpperCase();
  const safePreferred =
    preferred && canonicalCode(preferred) !== canonicalCode(existingCode) ? preferred : '';
  const newCode = canReuseExisting
    ? existingPending.newCode
    : safePreferred || params.generateNewCode();
  if (params.requireNewCodeBackupConfirm && !params.isNewCodeBackupConfirmed?.(newCode)) {
    return {
      ok: false,
      migrated: false,
      needsWebCodeBackupConfirm: true,
      syncCode: newCode,
      ...(canReuseExisting ? { pendingMigrationCode: newCode } : {}),
      message: '写云端前请先抄写或复制并确认已保存下方新口令'
    };
  }
  const newSyncId =
    canReuseExisting && existingPending.meta?.newSyncId
      ? existingPending.meta.newSyncId
      : await params.deriveNewSyncId(newCode);

  const savedPending = await params.savePendingMigration(newCode, {
    oldSyncId: params.oldSyncId,
    newSyncId,
    createdAt:
      canReuseExisting && existingPending.meta?.createdAt
        ? existingPending.meta.createdAt
        : Date.now()
  });
  if (!savedPending) {
    return {
      ok: false,
      migrated: false,
      syncCode: newCode,
      pendingMigrationCode: newCode,
      message: '未能将待迁移新口令写入本地安全存储，为避免丢失口令已中止本次迁移'
    };
  }

  let migRes: LegacyToV3MigrationResult<TSnapshot>;
  try {
    migRes = await executeLegacyToV3Migration<TSnapshot>({
      oldSyncId: params.oldSyncId,
      newSyncId,
      decryptOld: params.decryptOld,
      encryptNew: (snap) => params.encryptNew(snap, newCode),
      decryptNew: (payload) => params.decryptNew(payload, newCode),
      buildMigratedSnapshot: params.buildMigratedSnapshot,
      beforeCloudWrite: params.beforeCloudWrite,
      isMigratedMarker: params.isMigratedMarker,
      createMigratedMarker: params.createMigratedMarker,
      getBlob: params.getBlob,
      putBlob: params.putBlob,
      maxConflictRetries: params.maxConflictRetries,
      retryDelayMs: params.retryDelayMs
    });
  } catch (err: any) {
    return {
      ok: false,
      migrated: false,
      syncCode: newCode,
      pendingMigrationCode: newCode,
      message: err?.message || '迁移请求异常，待迁移新口令已保留，可重试继续',
      error: err
    };
  }

  if (!migRes.ok) {
    if (migRes.alreadyMigrated) {
      await params.clearPendingMigration();
      return {
        ok: false,
        migrated: false,
        alreadyMigrated: true,
        message: migRes.message,
        migRes
      };
    }
    if (migRes.pendingDeletionConfirm) {
      const hasCloudState = Boolean(migRes.wroteNewBlob || migRes.hadExistingNewBlob);
      if (!hasCloudState && !canReuseExisting) {
        await params.clearPendingMigration();
      }
      return {
        ok: false,
        migrated: false,
        pendingDeletionConfirm: true,
        ...(hasCloudState || canReuseExisting
          ? { syncCode: newCode, pendingMigrationCode: newCode }
          : {}),
        message: migRes.message,
        migRes
      };
    }
    const shouldClearNonResumable = Boolean(migRes.serverSchemaOutdated && !migRes.wroteNewBlob);
    if (shouldClearNonResumable) {
      await params.clearPendingMigration();
    }
    return {
      ok: false,
      migrated: false,
      serverSchemaOutdated: Boolean(migRes.serverSchemaOutdated),
      syncCode: newCode,
      ...(shouldClearNonResumable ? {} : { pendingMigrationCode: newCode }),
      errorCode: migRes.errorCode,
      statusCode: migRes.statusCode,
      message: migRes.message,
      migRes
    };
  }

  // 云端迁移已确认完成：必须先切换并持久化新口令，再应用本机数据
  const switched = await params.persistSwitchedCode(newCode);
  if (!switched) {
    return {
      ok: false,
      migrated: true,
      syncCode: newCode,
      pendingMigrationCode: newCode,
      message: '云端已迁移成功，但持久化新口令到本地安全存储失败，请先复制保存新口令',
      migRes
    };
  }
  await params.clearPendingMigration();

  try {
    const applyResult = await params.applyLocalSnapshot(migRes.mergedSnapshot!, migRes);
    return {
      ok: true,
      migrated: true,
      recoveredFromMarker: migRes.recoveredFromMarker,
      syncCode: newCode,
      migRes,
      applyResult
    };
  } catch (err: any) {
    return {
      ok: false,
      migrated: true,
      localApplyFailed: true,
      syncCode: newCode,
      message: err?.message || '云端已升级并切换至新口令，但应用本机数据时失败',
      migRes,
      error: err
    };
  }
}

export function buildMigratedMarkerStopOutcome(params: {
  pendingMigrationCode?: string | null;
  pendingMigrationOldSyncId?: string | null;
  currentOldSyncId?: string | null;
  rawDetail: string;
}) {
  const pendingCode = String(params.pendingMigrationCode || '').trim();
  const ownership = resolvePendingMigrationOwnership({
    pendingCode,
    pendingMeta: params.pendingMigrationOldSyncId
      ? { oldSyncId: params.pendingMigrationOldSyncId }
      : null,
    currentOldSyncId: params.currentOldSyncId
  });
  if (ownership === 'match') {
    return {
      ok: false as const,
      migratedOldCode: true as const,
      syncCode: pendingCode,
      pendingMigrationCode: pendingCode,
      message:
        '检测到本设备保存有待迁移的 80 位新口令，请点击「继续完成升级」校验云端并切换至该新口令',
      errorInfo: {
        category: 'auth' as const,
        title: '检测到待完成的口令升级',
        reason: '当前旧口令在云端已标记迁移，本端同时保留着待迁移的新口令，可继续完成升级切换。',
        actionHint: '请点击上方横幅中的「继续完成升级」校验云端并切换至保留的 80 位新口令。',
        rawDetail: params.rawDetail
      }
    };
  }
  return {
    ok: false as const,
    migratedOldCode: true as const,
    message: '该旧口令数据已迁移至新口令，已停止使用当前口令上传，请输入迁移后的新口令',
    errorInfo: {
      category: 'auth' as const,
      title: '旧口令已迁移',
      reason: '当前旧口令在云端的记录已安全迁移至新版高强度口令，本端已停止写入以防止覆盖。',
      actionHint: '请在主设备复制或扫码获取新的 80 位同步口令，点击「更换/退出」后输入新口令恢复同步。',
      rawDetail: params.rawDetail
    }
  };
}
