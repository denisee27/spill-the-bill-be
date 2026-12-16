const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const validateUUIDParam = (paramName) => (req, res, next) => {
  if (!UUID_REGEX.test(req.params[paramName])) {
    return res.status(400).json({ success: false, error: 'Invalid ID format' });
  }
  next();
};
