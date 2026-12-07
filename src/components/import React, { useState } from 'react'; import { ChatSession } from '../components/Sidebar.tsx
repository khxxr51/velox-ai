import React, { useState } from 'react';
import { ChatSession } from '../types';

interface SidebarProps {
  isOpen: boolean;
  onClose: () => void;
  sessions: ChatSession[];
  activeSessionId: string | null;
  onSelectSession: (id: string) => void;
  onNewChat: () => void;
  onTempChat: () => void;
  isTempChat: boolean;
  onDeleteSession: (id: string) => void;
  onRenameSession: (id: string, newTitle: string) => void;
  onTogglePin: (id: string) => void;
  userName: string;
  onOpenSettings: () => void;
  onLogout: () => void;
  theme: 'dark' | 'light';
}

export const Sidebar: React.FC<SidebarProps> = ({
  isOpen, onClose, sessions, activeSessionId, onSelectSession,
  onNewChat, onTempChat, isTempChat, onDeleteSession, onRenameSession,
  onTogglePin, userName, onOpenSettings, onLogout, theme,
}) => {
  const [search, setSearch] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');

  const filtered = sessions
    .filter((s) => s.title.toLowerCase().includes(search.toLowerCase()))
    .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.updatedAt - a.updatedAt);

  const isDark = theme === 'dark';
   return (
    <>
      {isOpen && <div onClick={onClose} className="fixed inset-0 bg-black/50 z-30 md:hidden" />}
      <aside className={`fixed md:static inset-y-0 right-0 z-40 w-72 flex flex-col border-l transition-transform duration-200 ${isOpen ? 'translate-x-0' : 'translate-x-full md:translate-x-0'} ${isDark ? 'bg-[#171717] border-gray-800 text-gray-100' : 'bg-gray-50 border-gray-200 text-gray-900'}`}>
        <div className="p-3 space-y-2 border-b border-gray-800/40">
          <div className="flex gap-2">
            <button onClick={() => { onNewChat(); onClose(); }} className="flex-1 flex items-center justify-center gap-2 px-3 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-medium transition">
              <span>+ محادثة جديدة</span>
            </button>
            <button onClick={() => { onTempChat(); onClose(); }} title="محادثة مؤقتة لا تُحفظ" className={`px-3 py-2.5 rounded-xl border text-xs transition ${isTempChat ? 'bg-amber-500/20 border-amber-500 text-amber-400' : isDark ? 'border-gray-700 hover:bg-gray-800 text-gray-300' : 'border-gray-300 hover:bg-gray-200 text-gray-700'}`}>
              مؤقتة
            </button>
          </div>
          <input type="text" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="بحث في المحادثات..." className={`w-full px-3 py-1.5 rounded-lg text-xs border focus:outline-none ${isDark ? 'bg-[#212121] border-gray-700 text-white' : 'bg-white border-gray-300 text-gray-900'}`} />
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {filtered.length === 0 && <p className="text-center text-xs text-gray-500 mt-8">لا توجد محادثات محفوظة</p>}
          {filtered.map((session) => (
            <div key={session.id} onClick={() => { onSelectSession(session.id); onClose(); }} className={`group flex items-center justify-between px-3 py-2.5 rounded-xl cursor-pointer text-xs transition ${activeSessionId === session.id && !isTempChat ? (isDark ? 'bg-[#2a2b32] text-white' : 'bg-emerald-100 text-emerald-950') : (isDark ? 'hover:bg-[#212121] text-gray-300' : 'hover:bg-gray-200 text-gray-700')}`}>
              {editingId === session.id ? (
                <input autoFocus value={editTitle} onClick={(e) => e.stopPropagation()} onChange={(e) => setEditTitle(e.target.value)} onBlur={() => { if (editTitle.trim()) onRenameSession(session.id, editTitle.trim()); setEditingId(null); }} onKeyDown={(e) => { if (e.key === 'Enter') { if (editTitle.trim()) onRenameSession(session.id, editTitle.trim()); setEditingId(null); } }} className="flex-1 bg-transparent border-b border-emerald-500 focus:outline-none" />
              ) : (
                <span className="truncate flex-1">{session.pinned ? '📌 ' : ''}{session.title}</span>
              )}
              <div className="hidden group-hover:flex items-center gap-1 mr-1" onClick={(e) => e.stopPropagation()}>
                <button onClick={() => onTogglePin(session.id)} title="تثبيت" className="p-1 hover:text-amber-400">📌</button>
                <button onClick={() => { setEditingId(session.id); setEditTitle(session.title); }} title="تعديل الاسم" className="p-1 hover:text-blue-400">✏️</button>
                <button onClick={() => onDeleteSession(session.id)} title="حذف" className="p-1 hover:text-red-400">🗑️</button>
              </div>
            </div>
          ))}
        </div>

        <div className="p-3 border-t border-gray-800/40 space-y-2">
          <div className="flex items-center justify-between px-2 py-1">
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded-full bg-emerald-600 text-white flex items-center justify-center text-xs font-bold">{userName.charAt(0).toUpperCase()}</div>
              <span className="text-xs font-medium truncate max-w-[120px]">{userName}</span>
            </div>
            <button onClick={onOpenSettings} className="text-xs px-2.5 py-1 rounded-lg bg-gray-800 hover:bg-gray-700 text-gray-200">⚙️ الإعدادات</button>
          </div>
          <button onClick={onLogout} className="w-full text-center text-xs py-1.5 rounded-lg text-red-400 hover:bg-red-500/10 transition">تسجيل الخروج / تبديل الحساب</button>
        </div>
      </aside>
    </>
  );
};
