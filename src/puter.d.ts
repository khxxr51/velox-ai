interface PuterImageOptions {
  model?: string;
  quality?: string;
  [key: string]: unknown;
}

interface PuterUserInfo {
  username?: string;
  email?: string;
  [key: string]: unknown;
}

interface PuterAuth {
  isSignedIn(): boolean;
  signIn(): Promise<unknown>;
  signOut(): Promise<unknown>;
  getUser(): Promise<PuterUserInfo | null>;
}

interface PuterAI {
  txt2img(prompt: string, options?: PuterImageOptions): Promise<HTMLImageElement>;
}

interface PuterSDK {
  ai: PuterAI;
  auth: PuterAuth;
}

interface Window {
  puter?: PuterSDK;
}
