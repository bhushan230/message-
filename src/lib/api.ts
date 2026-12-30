export class ApiError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

interface ApiOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  suppressUnauthorized?: boolean;
}

export async function api<T>(path: string, options: ApiOptions = {}): Promise<T> {
  const { method = 'GET', body, signal, suppressUnauthorized } = options;
  const headers: Record<string, string> = { 'X-Sotto-Client': 'web' };
  let payload: BodyInit | undefined;
  if (body instanceof Uint8Array) {
    headers['Content-Type'] = 'application/octet-stream';
    payload = body as unknown as BodyInit;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers,
      body: payload,
      credentials: 'same-origin',
      signal,
      cache: 'no-store',
    });
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') throw err;
    throw new ApiError(0, 'NETWORK', 'Cannot reach the Sotto server. Check your connection.');
  }
  if (!res.ok) {
    let code = 'ERROR';
    let message = `Request failed (${res.status})`;
    try {
      const data = await res.json();
      if (data?.code) code = data.code;
      if (data?.error) message = data.error;
    } catch {
      /* ignore */
    }
    if (res.status === 401 && !suppressUnauthorized) {
      window.dispatchEvent(new CustomEvent('sotto:unauthorized'));
    }
    throw new ApiError(res.status, code, message);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export async function fetchEncryptedAvatar(userId: string): Promise<ArrayBuffer> {
  const res = await fetch(`/api/members/${encodeURIComponent(userId)}/avatar`, {
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'X-Sotto-Client': 'web' },
  });
  if (!res.ok) {
    if (res.status === 401) window.dispatchEvent(new CustomEvent('sotto:unauthorized'));
    throw new ApiError(res.status, 'AVATAR_FAILED', 'Profile photo is unavailable.');
  }
  return res.arrayBuffer();
}

export async function fetchEncryptedBlob(blobId: string): Promise<ArrayBuffer> {
  const res = await fetch(`/api/blobs/${encodeURIComponent(blobId)}`, {
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'X-Sotto-Client': 'web' },
  });
  if (!res.ok) {
    if (res.status === 401) window.dispatchEvent(new CustomEvent('sotto:unauthorized'));
    throw new ApiError(res.status, 'BLOB_FAILED', 'Attachment is no longer available.');
  }
  return res.arrayBuffer();
}
