export {};

declare global {
  interface Window {
    puter?: {
      ai: {
        txt2img: (
          prompt: string,
          options?: { model?: string }
        ) => Promise<HTMLImageElement | string | { src?: string; url?: string }>;
      };
    };
  }
}
