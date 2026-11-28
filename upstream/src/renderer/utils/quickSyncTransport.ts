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
            p_sync_id: params.syncId,
            p_payload: prepared.encryptedEnvelope
          }
        : {
            p_sync_id: params.syncId,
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
        p_sync_id: params.syncId,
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
