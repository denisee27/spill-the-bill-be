/**
 * Wrap a route: the function returns { status?, data } (or plain data) and
 * errors go to the error handler. Keeps routers free of try/catch noise.
 */
export const h = (fn) => async (req, res, next) => {
  try {
    const out = await fn(req, res);
    if (res.headersSent) return;
    if (out && typeof out === 'object' && 'data' in out && Object.keys(out).every((k) => k === 'data' || k === 'status')) {
      return res.status(out.status ?? 200).json({ success: true, data: out.data });
    }
    return res.status(200).json({ success: true, data: out ?? null });
  } catch (err) {
    next(err);
  }
};
