const API_BASE_URL = import.meta.env.DEV
  ? ''
  : (import.meta.env.VITE_API_BASE_URL || '').replace(/\/+$/, '');

export function apiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  // v1.0.84 (L4): always send credentials — the HttpOnly session cookie
  // (set by the server on login/refresh) is what authenticates web
  // clients now. Without this the cookie is never sent cross-origin and
  // the web app falls back to the localStorage token.
  const withCredentials: RequestInit = { credentials: 'include', ...init };
  if (typeof input === 'string' && input.startsWith('/api/')) {
    const url = API_BASE_URL
      ? new URL(input, `${API_BASE_URL}/`).toString()
      : input;

    return fetch(url, withCredentials);
  }

  return fetch(input, withCredentials);
}