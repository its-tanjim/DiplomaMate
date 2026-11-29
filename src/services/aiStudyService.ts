import { apiFetch } from './apiClient';

// AI Study Assistant: POST /api/ai/chat (authed student/teacher/captain).
// The server calls Gemini with the Render GEMINI_API_KEY — the key never
// leaves the server, and this service never sees it.

export interface AiChatTurn {
  role: 'user' | 'assistant';
  text: string;
}

const AUTH_TOKEN_KEY = 'diplomamate_auth_token';

function getAuthToken(): string | null {
  try {
    return localStorage.getItem(AUTH_TOKEN_KEY);
  } catch {
    return null;
  }
}

/** Send one chat message (plus recent history) and return the AI reply. Throws with the server's error message on failure. */
export async function sendAiChatMessage(message: string, history: AiChatTurn[]): Promise<string> {
  const token = getAuthToken();
  const res = await apiFetch('/api/ai/chat', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify({ message, history })
  });
  const data = await res.json().catch(() => ({} as any));
  if (!res.ok || !data.success) {
    throw new Error(data?.error || 'Could not get an answer. Please try again.');
  }
  return String(data.reply || '');
}
