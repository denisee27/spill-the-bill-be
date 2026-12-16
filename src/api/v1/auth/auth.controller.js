import { config } from '../../../config/index.js';
import { sendOtpEmail } from '../../../infra/mailer/index.js';
import { generateOtp, saveOtp, verifyOtp as checkOtp } from '../../../infra/mailer/otp.store.js';

const isProd = config.NODE_ENV === 'production';
const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: isProd,
  sameSite: isProd ? 'none' : 'lax',
  maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
};

export const makeAuthController = ({ authService }) => {
  const verify2fa = async (req, res, next) => {
    try {
      const { tempToken, code } = req.body;
      if (!tempToken || !code) {
        return res.status(400).json({ success: false, error: 'Enter the 6-digit code from your authenticator.' });
      }
      const result = await authService.verifyAdminTwoFactor(tempToken, code);
      res.cookie('token', result.token, COOKIE_OPTIONS);
      return res.status(200).json({ success: true, data: result });
    } catch (err) {
      next(err);
    }
  };

  const register = async (req, res, next) => {
    try {
      const { otp, email } = req.body;
      const valid = await checkOtp(email, otp);
      if (!valid) return res.status(400).json({ success: false, error: 'Invalid or expired verification code' });
      const result = await authService.register(req.body);
      res.cookie('token', result.token, COOKIE_OPTIONS);
      return res.status(201).json({ success: true, data: result });
    } catch (err) {
      next(err);
    }
  };

  const login = async (req, res, next) => {
    try {
      const result = await authService.login(req.body);
      if (result.token) {
        res.cookie('token', result.token, COOKIE_OPTIONS);
      }
      return res.status(200).json({ success: true, data: result });
    } catch (err) {
      next(err);
    }
  };

  const logout = (req, res) => {
    res.clearCookie('token');
    return res.status(200).json({ success: true, data: { message: 'Logged out successfully' } });
  };

  const me = async (req, res, next) => {
    try {
      const user = await authService.getMe(req.user.id);
      return res.status(200).json({ success: true, data: user });
    } catch (err) {
      next(err);
    }
  };

  const sendOtp = async (req, res, next) => {
    try {
      const { email, type } = req.body;
      if (!email) return res.status(400).json({ success: false, error: 'Email is required' });

      if (type === 'register') {
        const existing = await authService.checkEmailExists(email);
        if (existing) {
          return res.status(409).json({ success: false, error: 'This email is already registered. Log in or use a different email.' });
        }
      }

      const code = generateOtp();
      await saveOtp(email, code);
      await sendOtpEmail({ to: email, code, purpose: type === 'register' ? 'register' : 'reset' });
      return res.json({ success: true, data: { message: 'Verification code sent' } });
    } catch (err) {
      next(err);
    }
  };

  const verifyOtp = async (req, res, next) => {
    try {
      const { email, otp } = req.body;
      if (!email || !otp) return res.status(400).json({ success: false, error: 'Enter your email and the verification code.' });
      const valid = await checkOtp(email, otp);
      if (!valid) return res.status(400).json({ success: false, error: 'Invalid or expired verification code' });
      return res.json({ success: true, data: { verified: true } });
    } catch (err) {
      next(err);
    }
  };

  const updateProfile = async (req, res, next) => {
    try {
      const user = await authService.updateProfile(req.user.id, req.body);
      return res.status(200).json({ success: true, data: user });
    } catch (err) {
      next(err);
    }
  };

  const resetPassword = async (req, res, next) => {
    try {
      const { email, otp, newPassword } = req.body;
      const valid = await checkOtp(email, otp);
      if (!valid) return res.status(400).json({ success: false, error: 'Invalid or expired verification code' });
      await authService.resetPassword({ email, newPassword });
      return res.json({ success: true, data: { message: 'Password reset successfully' } });
    } catch (err) {
      next(err);
    }
  };

  return { register, login, logout, me, updateProfile, sendOtp, verifyOtp, resetPassword, verify2fa };
};
