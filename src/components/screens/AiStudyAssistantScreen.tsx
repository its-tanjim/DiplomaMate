import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Bot, Send, Sparkles, Trash2, User } from 'lucide-react';
import { useApp } from '../../context/AppContext';
import { sendAiChatMessage, type AiChatTurn } from '../../services/aiStudyService';

// AI Study Assistant — chat with Gemini about diploma study topics.
// History is kept in localStorage per user (board roll), capped at 50
// messages. The Gemini key lives on the server only; the client never sees it.

const MAX_STORED_MESSAGES = 50;

const SUGGESTIONS = [
  'Java-te loop bujhiye dao',
  'CGPA kivabe hisab kore?',
  'Data Structure: stack vs queue',
  "Ohm's law ta shohoj kore bujhao"
];

function storageKey(boardRoll: string): string {
  return `diplomamate_ai_chat_${boardRoll || 'guest'}`;
}

function loadHistory(boardRoll: string): AiChatTurn[] {
  try {
    const raw = localStorage.getItem(storageKey(boardRoll));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((m: any) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string')
      .slice(-MAX_STORED_MESSAGES);
  } catch {
    return [];
  }
}

export const AiStudyAssistantScreen: React.FC = () => {
  const { setActiveScreen, showToast, userProfile } = useApp();
  const boardRoll = String((userProfile as any)?.boardRoll || (userProfile as any)?.roll || 'guest');
  const [messages, setMessages] = useState<AiChatTurn[]>(() => loadHistory(boardRoll));
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    try {
      localStorage.setItem(storageKey(boardRoll), JSON.stringify(messages.slice(-MAX_STORED_MESSAGES)));
    } catch {
      // Storage full/blocked — chat still works for this session.
    }
  }, [messages, boardRoll]);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, sending]);

  const handleClear = () => {
    setMessages([]);
    try {
      localStorage.removeItem(storageKey(boardRoll));
    } catch {
      // ignore
    }
    showToast('Chat cleared.');
  };

  const handleSend = async (preset?: string) => {
    const text = (preset ?? input).trim();
    if (!text || sending) return;
    const userTurn: AiChatTurn = { role: 'user', text };
    const next = [...messages, userTurn].slice(-MAX_STORED_MESSAGES);
    setMessages(next);
    setInput('');
    setSending(true);
    try {
      const reply = await sendAiChatMessage(text, next.slice(-10));
      setMessages(prev => [...prev, { role: 'assistant' as const, text: reply }].slice(-MAX_STORED_MESSAGES));
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not get an answer. Please try again.';
      showToast(msg);
      setMessages(prev => [...prev, { role: 'assistant' as const, text: msg }].slice(-MAX_STORED_MESSAGES));
    } finally {
      setSending(false);
      inputRef.current?.focus();
    }
  };

  return (
    <div className="flex flex-col" style={{ minHeight: 'calc(100dvh - 180px)' }}>
      {/* Header */}
      <div className="flex items-center gap-3">
        <button
          onClick={() => setActiveScreen('home')}
          aria-label="Back to home"
          className="w-9 h-9 rounded-full bg-surface border border-slate-200 flex items-center justify-center text-text-primary hover:bg-slate-50 shrink-0"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div className="w-10 h-10 rounded-xl bg-violet-100 text-violet-600 flex items-center justify-center shrink-0">
          <Sparkles className="w-5 h-5" />
        </div>
        <div className="min-w-0 flex-1">
          <h1 className="text-lg font-bold text-text-primary leading-tight">AI Study Assistant</h1>
          <p className="text-xs text-slate-500 truncate">Ask anything about your diploma subjects</p>
        </div>
        {messages.length > 0 && (
          <button
            onClick={handleClear}
            disabled={sending}
            aria-label="Clear chat"
            className="w-9 h-9 rounded-full bg-surface border border-slate-200 flex items-center justify-center text-slate-500 hover:text-red-600 hover:border-red-200 shrink-0 disabled:opacity-50"
          >
            <Trash2 className="w-4 h-4" />
          </button>
        )}
      </div>

      {/* Messages */}
      <div ref={listRef} className="flex-1 overflow-y-auto mt-4 space-y-3 pr-0.5" style={{ maxHeight: 'calc(100dvh - 320px)' }}>
        {messages.length === 0 && (
          <div className="bg-surface rounded-2xl border border-slate-200/90 p-4">
            <div className="flex items-start gap-3">
              <div className="w-8 h-8 rounded-full bg-violet-100 text-violet-600 flex items-center justify-center shrink-0">
                <Bot className="w-4 h-4" />
              </div>
              <p className="text-sm text-slate-700 leading-relaxed">
                Hi! I am your AI study helper. Ask me about any subject, a concept you are stuck on,
                or a problem to solve step by step — in Bangla or English.
              </p>
            </div>
            <div className="flex flex-wrap gap-2 mt-4">
              {SUGGESTIONS.map(s => (
                <button
                  key={s}
                  onClick={() => void handleSend(s)}
                  disabled={sending}
                  className="text-xs font-semibold bg-violet-50 text-violet-700 border border-violet-200 rounded-full px-3 py-1.5 hover:bg-violet-100 disabled:opacity-50"
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((m, i) => (
          <div key={i} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
            <div
              className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed whitespace-pre-wrap break-words ${
                m.role === 'user'
                  ? 'bg-brand-blue text-white rounded-br-md'
                  : 'bg-surface border border-slate-200/90 text-text-primary rounded-bl-md'
              }`}
            >
              {m.role === 'assistant' && (
                <span className="flex items-center gap-1 text-[11px] font-semibold text-violet-600 mb-1">
                  <Bot className="w-3.5 h-3.5" /> AI
                </span>
              )}
              {m.role === 'user' && (
                <span className="flex items-center gap-1 text-[11px] font-semibold text-blue-100 mb-1 justify-end">
                  <User className="w-3.5 h-3.5" /> You
                </span>
              )}
              {m.text}
            </div>
          </div>
        ))}

        {sending && (
          <div className="flex justify-start">
            <div className="bg-surface border border-slate-200/90 rounded-2xl rounded-bl-md px-4 py-3 flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-violet-400 animate-bounce" />
              <span className="w-2 h-2 rounded-full bg-violet-400 animate-bounce" style={{ animationDelay: '0.15s' }} />
              <span className="w-2 h-2 rounded-full bg-violet-400 animate-bounce" style={{ animationDelay: '0.3s' }} />
            </div>
          </div>
        )}
      </div>

      {/* Input */}
      <div className="mt-4 flex items-end gap-2">
        <textarea
          ref={inputRef}
          value={input}
          onChange={e => setInput(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void handleSend();
            }
          }}
          rows={1}
          maxLength={2000}
          placeholder="Ask a study question…"
          aria-label="Ask a study question"
          className="flex-1 bg-surface border border-slate-200 rounded-2xl px-4 py-2.5 text-sm text-text-primary placeholder:text-slate-400 resize-none focus:outline-none focus:ring-2 focus:ring-violet-400"
        />
        <button
          onClick={() => void handleSend()}
          disabled={sending || !input.trim()}
          aria-label="Send"
          className="w-11 h-11 rounded-full bg-violet-600 text-white flex items-center justify-center shrink-0 hover:bg-violet-700 disabled:opacity-40"
        >
          <Send className="w-5 h-5" />
        </button>
      </div>
      <p className="text-[11px] text-slate-400 mt-2 text-center">
        AI can make mistakes — double-check important answers with your teacher or textbook.
      </p>
    </div>
  );
};
