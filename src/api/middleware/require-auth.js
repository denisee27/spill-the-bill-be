import { UnauthorizedError } from '../../core/errors/http-errors.js';
import { verifyToken } from '../../infra/security/jwt.js';

export const requireAuth = async (req, res, next) => {
  try {
    let token = req.cookies?.token;

    if (!token && req.headers.authorization?.startsWith('Bearer ')) {
      token = req.headers.authorization.slice(7);
    }

    if (!token) throw new UnauthorizedError('Authentication required');

    const payload = verifyToken(token);
    // A half-finished admin 2FA login must not work as a session.
    if (payload.pending2fa) throw new UnauthorizedError('Two-factor verification required');
    req.user = payload;
    next();
  } catch (err) {
    if (err.name === 'JsonWebTokenError' || err.name === 'TokenExpiredError') {
      return next(new UnauthorizedError('Invalid or expired token'));
    }
    next(err);
  }
};

/** Attach req.user when a valid session exists, otherwise continue anonymously. */
export const optionalAuth = (req, res, next) => {
  try {
    let token = req.cookies?.token;
    if (!token && req.headers.authorization?.startsWith('Bearer ')) token = req.headers.authorization.slice(7);
    if (token) {
      const payload = verifyToken(token);
      if (!payload.pending2fa) req.user = payload;
    }
  } catch {
    // invalid/expired token → anonymous
  }
  next();
};
