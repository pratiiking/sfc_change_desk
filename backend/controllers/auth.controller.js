import crypto from 'node:crypto';
import { asyncHandler } from '../utils/asyncHandler.js';
import { publicAppUrl } from '../config/env.js';
import {
  authenticate,
  issueToken,
  publicUserAsync,
  getMicrosoftAuthUrl,
  handleMicrosoftCallbackService,
  createSsoExchangeCode,
  consumeSsoExchangeCode
} from '../services/auth.service.js';

const OAUTH_STATE_COOKIE = 'oauth_state';
const isProd = process.env.NODE_ENV === 'production';

// Email + password sign-in is available in every environment (including
// production) whenever EMAIL_LOGIN_PASSWORD is set in .env. It is off when no
// password is configured, so a missing .env value can never fall back to a
// known default.
const EMAIL_LOGIN_PASSWORD = process.env.EMAIL_LOGIN_PASSWORD || '';
const isEmailLoginEnabled = () => EMAIL_LOGIN_PASSWORD.length > 0;
const isMicrosoftLoginEnabled = () => Boolean(process.env.MICROSOFT_CLIENT_ID && process.env.MICROSOFT_CLIENT_SECRET);

const parseCookies = (cookieHeader = '') =>
  cookieHeader.split(';').reduce((acc, part) => {
    const idx = part.indexOf('=');
    if (idx === -1) return acc;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) acc[key] = decodeURIComponent(value);
    return acc;
  }, {});

const setStateCookie = (res, value, maxAgeSeconds) => {
  res.setHeader(
    'Set-Cookie',
    `${OAUTH_STATE_COOKIE}=${value}; HttpOnly; Path=/api/auth/microsoft; Max-Age=${maxAgeSeconds}; SameSite=Lax${isProd ? '; Secure' : ''}`
  );
};

// GET /api/auth/config -> which sign-in methods the login page should offer
export const authConfig = (req, res) => {
  res.json({
    success: true,
    data: {
      emailLoginEnabled: isEmailLoginEnabled(),
      microsoftLoginEnabled: isMicrosoftLoginEnabled()
    }
  });
};

// POST /api/auth/login  { email, password } -> { token, user }
export const login = asyncHandler(async (req, res) => {
  if (!isEmailLoginEnabled()) {
    return res.status(403).json({ success: false, message: 'Email sign-in is not configured on this server. Please sign in with Microsoft.' });
  }

  const { email, password } = req.body || {};

  const providedPassword = Buffer.from(String(password || ''));
  const expectedPassword = Buffer.from(EMAIL_LOGIN_PASSWORD);
  const passwordMatches =
    providedPassword.length === expectedPassword.length &&
    crypto.timingSafeEqual(providedPassword, expectedPassword);

  if (!passwordMatches) {
    return res.status(401).json({ success: false, message: 'Invalid email or password' });
  }

  const user = await authenticate(email);
  const userData = await publicUserAsync(user);
  res.json({ success: true, token: issueToken(user), user: userData });
});

// GET /api/auth/me  (requireAuth) -> { user }
export const me = asyncHandler(async (req, res) => {
  res.json({ success: true, user: req.user });
});

// GET /api/auth/microsoft -> 302 Redirect to Microsoft Login
export const startMicrosoftLogin = asyncHandler(async (req, res) => {
  const state = crypto.randomBytes(24).toString('hex');
  setStateCookie(res, state, 300); // 5 minutes to complete the round trip
  const authUrl = getMicrosoftAuthUrl(state);
  res.redirect(authUrl);
});

// GET /api/auth/microsoft/callback?code=...&state=... -> Redirects back to Frontend with JWT session
export const handleMicrosoftCallback = asyncHandler(async (req, res) => {
  const { code, state, error, error_description } = req.query;
  const frontendUrl = process.env.FRONTEND_URL ? process.env.FRONTEND_URL.trim().replace(/\/+$/, '') : publicAppUrl();

  // Single-use: clear the state cookie regardless of outcome.
  setStateCookie(res, '', 0);

  if (error) {
    const errorMsg = encodeURIComponent(error_description || error || 'Microsoft sign in was cancelled or failed.');
    return res.redirect(`${frontendUrl}/login?error=${errorMsg}`);
  }

  const cookies = parseCookies(req.headers.cookie);
  if (!state || !cookies[OAUTH_STATE_COOKIE] || state !== cookies[OAUTH_STATE_COOKIE]) {
    const errorMsg = encodeURIComponent('Sign-in session expired or is invalid. Please try signing in again.');
    return res.redirect(`${frontendUrl}/login?error=${errorMsg}`);
  }

  try {
    const { token } = await handleMicrosoftCallbackService(code);
    const ssoCode = createSsoExchangeCode(token);
    return res.redirect(`${frontendUrl}/login?ssoCode=${ssoCode}`);
  } catch (err) {
    const errorMsg = encodeURIComponent(err.message || 'Authentication failed');
    return res.redirect(`${frontendUrl}/login?error=${errorMsg}`);
  }
});

// POST /api/auth/exchange  { code } -> { token }  (single-use, ~60s TTL)
export const exchangeSsoCode = asyncHandler(async (req, res) => {
  const { code } = req.body || {};
  const token = code ? consumeSsoExchangeCode(code) : null;

  if (!token) {
    return res.status(400).json({ success: false, message: 'This sign-in link has expired or was already used. Please sign in again.' });
  }

  res.json({ success: true, token });
});
