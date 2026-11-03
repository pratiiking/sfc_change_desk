// Load backend/.env regardless of the process working directory.
// (`npm run server` from the repo root would otherwise look for ./.env)
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

dotenv.config({ path: path.join(backendRoot, '.env') });

// Public URL of the frontend: the target of every approve/reject/implement link
// in emails and of the Microsoft SSO redirect. Never falls back to localhost,
// so a server missing APP_BASE_URL still sends users somewhere they can reach.
const DEFAULT_PUBLIC_APP_URL = 'https://hello.stfox.com';
export const publicAppUrl = () =>
  (process.env.APP_BASE_URL || process.env.FRONTEND_URL || DEFAULT_PUBLIC_APP_URL).trim().replace(/\/+$/, '');

if (process.env.NODE_ENV === 'production' && /\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(publicAppUrl())) {
  console.warn(`[config] APP_BASE_URL is ${publicAppUrl()} in production: email action links and SSO redirects will not reach users. Set APP_BASE_URL=${DEFAULT_PUBLIC_APP_URL}.`);
}

export { backendRoot };
