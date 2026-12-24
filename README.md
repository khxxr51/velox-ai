# Velox AI

Velox AI is a full-stack AI assistant application with an emerald crystal glass visual identity (Smoked Obsidian Emerald Crystal Glass). It supports Arabic and English with full RTL/LTR layout handling.

## Features

- Smart chat powered by Gemini (`gemini-3.5-flash-lite`).
- Four-agent team: Researcher, Architect, Executor, Reviewer.
- Interactive smart tutor.
- Instant automatic text-to-speech with clean pronunciation.
- Image generation and editing (Cloudflare Workers AI).
- Scheduled tasks with cron runner.
- Offline-first PWA experience.
- Self-healing watchdog for runtime recovery.

## Project Structure

```
src/        React + TypeScript frontend (Vite)
api/        Serverless API routes (Vercel)
public/     PWA assets, service worker, manifest
desktop/    Electron desktop shell (Windows NSIS)
android/    Capacitor Android project
scripts/    Build and security test scripts
supabase/   Database migrations
```

## Environment Variables

Copy `.env.example` to `.env.local` and fill in the values. See `.env.example` for the full list and descriptions. No secrets are committed.

## Running Locally

Prerequisites: Node.js 20+.

```bash
npm install
npm run dev
```

## Builds

- Web (PWA): `npm run build`
- Desktop (Electron): `npm run desktop:build` then `npm run package`
- Android: `npx cap sync android` (run after build)

## Security & Tests

Security layers: JWT auth, Supabase RLS, rate limiting, SSRF protection, AES-GCM vault, CSP.

```bash
npm run lint && npx tsc --noEmit && npm run build && npm run test:security
```

## License

Private. All rights reserved.