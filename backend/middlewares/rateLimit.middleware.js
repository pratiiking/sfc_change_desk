import rateLimit from 'express-rate-limit';

/**
 * Rate limiter for login endpoints (email sign-in and the SSO code exchange).
 * Limit: 20 attempts per 15 minutes per IP.
 */
export const loginRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, next, options) => {
    return res.status(429).json({
      success: false,
      message: 'Too many sign-in attempts. Please try again in 15 minutes.'
    });
  }
});

/**
 * General public token verification rate limiter (for approval action links).
 * Limit: 30 attempts per 15 minutes per IP.
 */
export const publicActionRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, next, options) => {
    return res.status(429).json({
      success: false,
      message: 'Too many requests on this action portal. Please try again later.'
    });
  }
});
