export const USERNAME_RE = /^[a-z0-9_]{3,20}$/;
export const USERNAME_CHANGE_COOLDOWN_DAYS = 30;

const RESERVED = new Set([
  'admin', 'superadmin', 'root', 'support', 'help', 'spillthebill', 'official', 'system',
  'me', 'settings', 'sell', 'orders', 'offers', 'wallet', 'api', 'login', 'register',
]);

export const isReservedUsername = (u) => RESERVED.has(u);

/** "Sari Dewi!" → "saridewi" (letters, digits, underscore; 3–16 chars). */
export const usernameBase = (nameOrEmail) => {
  const base = String(nameOrEmail ?? '')
    .split('@')[0]
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9_]/g, '')
    .slice(0, 16);
  return base.length >= 3 ? base : `user${base}`.slice(0, 16);
};

export const usernameCandidates = (nameOrEmail, count = 6) => {
  const base = usernameBase(nameOrEmail);
  const out = isReservedUsername(base) ? [] : [base];
  while (out.length < count) out.push(`${base}_${Math.floor(1000 + Math.random() * 9000)}`);
  return out;
};
