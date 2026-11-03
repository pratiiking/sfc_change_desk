// Load backend/.env regardless of the process working directory.
// (`npm run server` from the repo root would otherwise look for ./.env)
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.join(backendRoot, '.env');

// Note: dotenv never overrides a variable already set in the process
// environment (PM2 ecosystem file, Docker, shell export...), so those win over .env.
dotenv.config({ path: envFile });

// Public URL of the frontend: the target of every approve/reject/implement link
// in emails and of the Microsoft SSO redirect. Never falls back to localhost,
// so a server missing APP_BASE_URL still sends users somewhere they can reach.
const DEFAULT_PUBLIC_APP_URL = 'https://hello.stfox.com';
const isLocalUrl = (url) => /\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(url);

const resolvePublicAppUrl = () => {
  let fileValues = {};
  try { fileValues = dotenv.parse(fs.readFileSync(envFile)); } catch { /* no .env file */ }
  const describe = (key) => (fileValues[key] === process.env[key] ? `${key} in backend/.env` : `${key} from the process environment (overrides backend/.env)`);

  let url = DEFAULT_PUBLIC_APP_URL;
  let source = 'built-in default';
  if (process.env.APP_BASE_URL) { url = process.env.APP_BASE_URL; source = describe('APP_BASE_URL'); }
  else if (process.env.FRONTEND_URL) { url = process.env.FRONTEND_URL; source = describe('FRONTEND_URL'); }
  url = url.trim().replace(/\/+$/, '');

  // A production server must never email links users can't open.
  if (process.env.NODE_ENV === 'production' && isLocalUrl(url)) {
    console.warn(`[config] ${source} is ${url}, which users cannot open. Using ${DEFAULT_PUBLIC_APP_URL} for email links and SSO redirects instead. Fix that setting.`);
    return { url: DEFAULT_PUBLIC_APP_URL, source: `${DEFAULT_PUBLIC_APP_URL} (forced: ${source} pointed to localhost)` };
  }
  return { url, source };
};

const resolved = resolvePublicAppUrl();
export const publicAppUrl = () => resolved.url;
export const publicAppUrlSource = () => resolved.source;

export { backendRoot };
