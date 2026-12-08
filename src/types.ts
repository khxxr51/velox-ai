export interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
}

export interface ChatSession {
  id: string;
  title: string;
  messages: Message[];
  updatedAt: number;
  pinned?: boolean;
}

export interface UserSettings {
  customInstructions: string;
  assistantTone: string;
  theme: 'dark' | 'midnight' | 'light';
  pinCode: string;
}

export interface UserAccount {
  id: string;
  name: string;
  password: string;
  createdAt: number;
  settings: UserSettings;
  sessions: ChatSession[];
}
