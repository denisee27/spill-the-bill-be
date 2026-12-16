/**
 * Demo marketplace data for LOCAL development.
 *
 *   npm run db:seed-demo              add demo data (skipped when it already exists)
 *   npm run db:seed-demo -- --reset   delete previous demo data, then seed again
 *   npm run db:seed-demo -- --clean   delete demo data only
 *
 * Every demo account uses an @seed.test e-mail; --reset/--clean only touch those accounts
 * and what they own, so your own local accounts stay. Everything goes through the real
 * services (checkout → Midtrans webhook → accept/ship/confirm → reviews, offers, cases,
 * withdrawals) with fake Midtrans/courier/mailer adapters: no external calls, no e-mails.
 *
 * Refuses to run with NODE_ENV=production or a non-local DATABASE_URL (override for a
 * throwaway remote DB with --allow-remote).
 */
import 'dotenv/config';
import sharp from 'sharp';
import { randomUUID } from 'crypto';

const args = new Set(process.argv.slice(2));
const RESET = args.has('--reset');
const CLEAN = args.has('--clean');
const ALLOW_REMOTE = args.has('--allow-remote');
const DOMAIN = '@seed.test';
const PASSWORD = process.env.SEED_DEMO_PASSWORD || 'Passw0rd!';

// ── Safety first ─────────────────────────────────────────────────────────────
const die = (msg) => {
  console.error(`\n✖ ${msg}\n`);
  process.exit(1);
};
if (process.env.NODE_ENV === 'production') die('Refusing to seed demo data with NODE_ENV=production.');
// src/config rewrites DATABASE_URL (to DATABASE_URL_DEV / _PROD) when it loads — check the URL
// Prisma will really use, i.e. after config has run.
await import('../src/config/index.js');
let dbHost;
try {
  dbHost = new URL(process.env.DATABASE_URL).hostname;
} catch {
  die('DATABASE_URL is missing or invalid.');
}
if (process.env.DATABASE_URL_PROD && process.env.DATABASE_URL === process.env.DATABASE_URL_PROD) die('Refusing: the resolved database is DATABASE_URL_PROD.');
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1', '[::1]', 'host.docker.internal', 'postgres', 'db'];
if (!LOCAL_HOSTS.includes(dbHost) && !ALLOW_REMOTE) {
  die(`Refusing: DATABASE_URL points at "${dbHost}", not a local database. Demo data belongs in local dev only (use --allow-remote for a throwaway remote DB).`);
}

const { buildContainer } = await import('../src/container.js');
const { default: prisma } = await import('../src/infra/db/prisma.js');
const { saveFile, deleteFile } = await import('../src/infra/storage/index.js');
const { hashPassword } = await import('../src/infra/security/bcrypt.js');
const { computeSignature } = await import('../src/infra/payment/midtrans.js');
const { seedCategories } = await import('./categories.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const flush = () => sleep(40);
const DAY = 86_400_000;

// ── Fakes (same shape as tests/helpers/harness.js) ───────────────────────────
const makeFakeGateway = () => {
  const txs = new Map();
  return {
    clientKey: 'SB-Mid-client-SEED',
    snapJsUrl: 'https://app.sandbox.midtrans.com/snap/snap.js',
    isProduction: false,
    async createSnapTransaction(payload) {
      const id = payload.transaction_details.order_id;
      txs.set(id, { order_id: id, gross_amount: `${payload.transaction_details.gross_amount}.00`, transaction_status: 'pending', status_code: '201', payment_type: 'qris' });
      return { token: `seed-${id}`, redirectUrl: `https://app.sandbox.midtrans.com/snap/v4/redirection/seed-${id}` };
    },
    async getStatus(id) {
      return txs.get(id) ?? null;
    },
    async expire(id) {
      return txs.get(id) ?? null;
    },
    settle(id) {
      const t = txs.get(id);
      Object.assign(t, { transaction_status: 'settlement', status_code: '200', settlement_time: new Date().toISOString() });
      return { ...t, signature_key: computeSignature(t, process.env.MIDTRANS_SERVER_KEY) };
    },
  };
};

// Prices close to real JNE/J&T/SiCepat REG rates so totals look believable.
const COURIER_BASE = { jne: 12000, jnt: 11000, sicepat: 10500, anteraja: 10000, pos: 9500 };
const fakeShipping = {
  async quote({ couriers, weightGrams }) {
    const extraKg = Math.max(0, Math.ceil(weightGrams / 1000) - 1);
    return couriers.map((code) => ({ code, name: code.toUpperCase(), service: 'REG', description: 'Regular', cost: (COURIER_BASE[code] ?? 11000) + extraKg * 6000, etd: '2-3' }));
  },
  async track() {
    return null;
  },
  async searchDestination() {
    return [];
  },
};
const fakeMailer = { sendActionEmail: async () => {}, sendOtpEmail: async () => {}, sendMail: async () => {} };
const fakeRealtime = { attach() {}, toUser() {}, toAdmins() {} };

// ── Clean-up of earlier demo data ────────────────────────────────────────────
async function removeDemoData() {
  const users = await prisma.user.findMany({ where: { email: { endsWith: DOMAIN } }, select: { id: true, avatarUrl: true } });
  const ids = users.map((u) => u.id);
  if (!ids.length) return 0;

  const products = await prisma.product.findMany({ where: { sellerId: { in: ids } }, select: { id: true } });
  const productIds = products.map((p) => p.id);
  const orders = await prisma.order.findMany({ where: { OR: [{ buyerId: { in: ids } }, { sellerId: { in: ids } }] }, select: { id: true, checkoutId: true } });
  const orderIds = orders.map((o) => o.id);
  const ownCheckouts = await prisma.checkout.findMany({ where: { buyerId: { in: ids } }, select: { id: true } });
  const checkoutIds = [...new Set([...orders.map((o) => o.checkoutId), ...ownCheckouts.map((c) => c.id)])];
  const media = await prisma.productMedia.findMany({ where: { ownerId: { in: ids } }, select: { url: true, posterUrl: true } });
  const cases = await prisma.case.findMany({ where: { orderId: { in: orderIds } }, select: { evidence: true } });
  const withdrawals = await prisma.withdrawal.findMany({ where: { userId: { in: ids } }, select: { proofUrl: true } });

  await prisma.$transaction([
    prisma.caseMessage.deleteMany({ where: { case: { orderId: { in: orderIds } } } }),
    prisma.case.deleteMany({ where: { orderId: { in: orderIds } } }),
    prisma.productReview.deleteMany({ where: { OR: [{ orderId: { in: orderIds } }, { productId: { in: productIds } }] } }),
    prisma.sellerReview.deleteMany({ where: { OR: [{ orderId: { in: orderIds } }, { sellerId: { in: ids } }, { buyerId: { in: ids } }] } }),
    prisma.walletTransaction.deleteMany({ where: { OR: [{ userId: { in: ids } }, { orderId: { in: orderIds } }] } }),
    prisma.withdrawal.deleteMany({ where: { userId: { in: ids } } }),
    prisma.orderStatusHistory.deleteMany({ where: { orderId: { in: orderIds } } }),
    prisma.orderItem.deleteMany({ where: { OR: [{ orderId: { in: orderIds } }, { productId: { in: productIds } }] } }),
    prisma.order.deleteMany({ where: { id: { in: orderIds } } }),
    // A checkout can also hold an order from a non-demo seller: keep it while it still has orders.
    prisma.checkout.deleteMany({ where: { id: { in: checkoutIds }, orders: { none: {} } } }),
    prisma.offer.deleteMany({ where: { OR: [{ buyerId: { in: ids } }, { sellerId: { in: ids } }] } }),
    prisma.offerLimit.deleteMany({ where: { OR: [{ buyerId: { in: ids } }, { productId: { in: productIds } }] } }),
    prisma.cartItem.deleteMany({ where: { productId: { in: productIds } } }),
    prisma.favorite.deleteMany({ where: { OR: [{ userId: { in: ids } }, { productId: { in: productIds } }] } }),
    prisma.productView.deleteMany({ where: { OR: [{ userId: { in: ids } }, { productId: { in: productIds } }] } }),
    prisma.listingReport.deleteMany({ where: { OR: [{ reporterId: { in: ids } }, { productId: { in: productIds } }] } }),
    prisma.notification.deleteMany({ where: { userId: { in: ids } } }),
    prisma.productMedia.deleteMany({ where: { ownerId: { in: ids } } }),
    prisma.product.deleteMany({ where: { id: { in: productIds } } }),
    prisma.address.deleteMany({ where: { userId: { in: ids } } }),
    prisma.payoutAccount.deleteMany({ where: { userId: { in: ids } } }),
    prisma.user.deleteMany({ where: { id: { in: ids } } }),
  ]);

  const files = [
    ...users.map((u) => u.avatarUrl),
    ...media.flatMap((m) => [m.url, m.posterUrl]),
    ...cases.flatMap((c) => (Array.isArray(c.evidence) ? c.evidence : [])),
    ...withdrawals.map((w) => w.proofUrl),
  ].filter(Boolean);
  await Promise.all([...new Set(files)].map((f) => deleteFile(f).catch(() => {})));
  return ids.length;
}

// ── Pictures ─────────────────────────────────────────────────────────────────
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// Simple flat icons drawn in a 400×400 box (ink on a pastel card).
const ICONS = {
  tshirt: `<path d="M120 60 L170 40 Q200 75 230 40 L280 60 L345 125 L298 170 L270 145 L270 345 L130 345 L130 145 L102 170 L55 125 Z"/>`,
  dress: `<path d="M168 40 L232 40 L242 125 L320 345 L80 345 L158 125 Z"/><rect x="150" y="122" width="100" height="16" rx="8" fill="#fff" opacity=".7"/>`,
  jacket: `<path d="M120 60 L168 40 L200 85 L232 40 L280 60 L345 305 L302 318 L270 165 L270 345 L130 345 L130 165 L98 318 L55 305 Z"/><rect x="196" y="88" width="8" height="257" fill="#fff" opacity=".7"/>`,
  pants: `<path d="M118 40 L282 40 L302 360 L228 360 L200 150 L172 360 L98 360 Z"/><rect x="118" y="40" width="164" height="22" fill="#fff" opacity=".5"/>`,
  skirt: `<path d="M140 80 L260 80 L325 325 L75 325 Z"/><rect x="140" y="80" width="120" height="20" fill="#fff" opacity=".5"/>`,
  bag: `<path d="M150 150 Q150 70 200 70 Q250 70 250 150" fill="none" stroke="#0b0b0f" stroke-width="20" stroke-linecap="round"/><rect x="85" y="145" width="230" height="200" rx="30"/><rect x="180" y="200" width="40" height="26" rx="6" fill="#fff" opacity=".8"/>`,
  shoe: `<path d="M50 265 Q50 200 105 192 L175 182 Q205 150 238 160 L300 228 Q355 240 355 282 L355 312 L50 312 Z"/><rect x="50" y="300" width="305" height="22" rx="8" fill="#fff" opacity=".8"/>`,
  watch: `<rect x="160" y="40" width="80" height="320" rx="20"/><circle cx="200" cy="200" r="92" fill="#0b0b0f"/><circle cx="200" cy="200" r="70" fill="#fff"/><path d="M200 150 L200 205 L238 225" stroke="#0b0b0f" stroke-width="12" stroke-linecap="round" fill="none"/>`,
  camera: `<rect x="155" y="95" width="90" height="45" rx="10"/><rect x="60" y="125" width="280" height="195" rx="28"/><circle cx="200" cy="222" r="68" fill="#fff"/><circle cx="200" cy="222" r="44" fill="#0b0b0f"/><circle cx="295" cy="160" r="12" fill="#fff"/>`,
  headphones: `<path d="M85 235 Q85 70 200 70 Q315 70 315 235" fill="none" stroke="#0b0b0f" stroke-width="26" stroke-linecap="round"/><rect x="58" y="215" width="70" height="120" rx="30"/><rect x="272" y="215" width="70" height="120" rx="30"/>`,
  vinyl: `<circle cx="200" cy="200" r="158"/><circle cx="200" cy="200" r="120" fill="none" stroke="#fff" stroke-opacity=".25" stroke-width="4"/><circle cx="200" cy="200" r="88" fill="none" stroke="#fff" stroke-opacity=".25" stroke-width="4"/><circle cx="200" cy="200" r="52" fill="#ff8fc7"/><circle cx="200" cy="200" r="9" fill="#fff"/>`,
  book: `<rect x="95" y="60" width="210" height="285" rx="14"/><rect x="95" y="60" width="28" height="285" fill="#fff" opacity=".35"/><rect x="150" y="120" width="120" height="16" rx="8" fill="#fff" opacity=".8"/><rect x="150" y="150" width="90" height="12" rx="6" fill="#fff" opacity=".6"/>`,
  cards: `<g transform="rotate(-12 200 200)"><rect x="95" y="80" width="170" height="240" rx="16"/></g><g transform="rotate(10 200 200)"><rect x="140" y="80" width="170" height="240" rx="16" fill="#fff" stroke="#0b0b0f" stroke-width="10"/><circle cx="225" cy="200" r="42" fill="#0b0b0f"/></g>`,
  figure: `<circle cx="200" cy="105" r="58"/><rect x="130" y="170" width="140" height="120" rx="30"/><rect x="140" y="285" width="45" height="70" rx="14"/><rect x="215" y="285" width="45" height="70" rx="14"/><rect x="130" y="70" width="140" height="22" rx="10" fill="#ffd23f"/>`,
  mug: `<path d="M290 160 Q350 160 350 215 Q350 270 290 270" fill="none" stroke="#0b0b0f" stroke-width="22"/><rect x="85" y="115" width="215" height="230" rx="26"/><path d="M140 60 Q125 85 145 100 M195 55 Q180 80 200 98" stroke="#0b0b0f" stroke-width="10" fill="none" stroke-linecap="round"/>`,
  mirror: `<g stroke="#0b0b0f" stroke-width="14" stroke-linecap="round">${Array.from({ length: 16 }, (_, i) => { const a = (i * Math.PI) / 8; return `<line x1="${200 + Math.cos(a) * 115}" y1="${200 + Math.sin(a) * 115}" x2="${200 + Math.cos(a) * 165}" y2="${200 + Math.sin(a) * 165}"/>`; }).join('')}</g><circle cx="200" cy="200" r="108"/><circle cx="200" cy="200" r="84" fill="#fff" opacity=".85"/>`,
  tablet: `<rect x="90" y="50" width="220" height="300" rx="26"/><rect x="108" y="72" width="184" height="246" rx="10" fill="#fff" opacity=".9"/><circle cx="200" cy="334" r="8" fill="#fff"/>`,
  gamepad: `<rect x="50" y="135" width="300" height="140" rx="62"/><rect x="95" y="190" width="60" height="18" rx="6" fill="#fff"/><rect x="116" y="169" width="18" height="60" rx="6" fill="#fff"/><circle cx="270" cy="182" r="14" fill="#fff"/><circle cx="300" cy="215" r="14" fill="#fff"/>`,
  sparkle: `<path d="M200 40 L232 168 L360 200 L232 232 L200 360 L168 232 L40 200 L168 168 Z"/><path d="M315 55 L325 95 L365 105 L325 115 L315 155 L305 115 L265 105 L305 95 Z"/>`,
};

const PALETTE = [
  ['#c6f432', '#eefcc2'], // lime
  ['#ff8fc7', '#ffe3f1'], // bubble
  ['#8fd3ff', '#e3f4ff'], // sky
  ['#ffd23f', '#fff4c7'], // sun
  ['#c9b6ff', '#efe9ff'], // lilac
];

const wrap = (text, max) => {
  const words = String(text).split(/\s+/);
  const lines = [];
  let line = '';
  for (const w of words) {
    if ((line + ' ' + w).trim().length > max && line) {
      lines.push(line);
      line = w;
    } else line = `${line} ${w}`.trim();
  }
  if (line) lines.push(line);
  return lines.slice(0, 3);
};

/** Listing photo: 900×1200 pastel card with an icon, the title and a sticker. */
function listingSvg({ name, brand, icon, colour, variant }) {
  const [bg, soft] = PALETTE[colour % PALETTE.length];
  const glyph = ICONS[icon] ?? ICONS.sparkle;
  if (variant === 1) {
    // "Detail" shot: zoomed icon on the soft colour.
    return `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="1200" viewBox="0 0 900 1200">
      <rect width="900" height="1200" fill="${soft}"/>
      <circle cx="760" cy="180" r="230" fill="${bg}"/>
      <g transform="translate(40 230) scale(2.05)" fill="#0b0b0f">${glyph}</g>
      <rect x="60" y="1030" width="330" height="96" rx="48" fill="#0b0b0f"/>
      <text x="225" y="1092" font-family="Helvetica, Arial, sans-serif" font-size="44" font-weight="800" fill="#fff" text-anchor="middle">CLOSE-UP</text>
    </svg>`;
  }
  const lines = wrap(name, 18);
  const titleY = 1200 - 120 - (lines.length - 1) * 70;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="1200" viewBox="0 0 900 1200">
    <rect width="900" height="1200" fill="${bg}"/>
    <circle cx="790" cy="140" r="210" fill="${soft}" opacity=".7"/>
    <circle cx="90" cy="760" r="150" fill="${soft}" opacity=".55"/>
    <g transform="translate(150 150) scale(1.5)" fill="#0b0b0f">${glyph}</g>
    ${brand ? `<g transform="rotate(-6 210 110)"><rect x="60" y="70" width="${Math.min(520, 60 + brand.length * 26)}" height="84" rx="42" fill="#fff" stroke="#0b0b0f" stroke-width="6"/><text x="${60 + Math.min(520, 60 + brand.length * 26) / 2}" y="126" font-family="Helvetica, Arial, sans-serif" font-size="40" font-weight="800" fill="#0b0b0f" text-anchor="middle">${esc(brand.toUpperCase())}</text></g>` : ''}
    ${lines.map((l, i) => `<text x="60" y="${titleY + i * 70}" font-family="Helvetica, Arial, sans-serif" font-size="64" font-weight="800" fill="#0b0b0f">${esc(l)}</text>`).join('')}
  </svg>`;
}

const avatarSvg = (initial, colour) => {
  const [bg] = PALETTE[colour % PALETTE.length];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"><rect width="400" height="400" fill="${bg}"/><text x="200" y="262" font-family="Helvetica, Arial, sans-serif" font-size="190" font-weight="800" fill="#0b0b0f" text-anchor="middle">${esc(initial)}</text></svg>`;
};

const evidenceSvg = (label) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="900"><rect width="900" height="900" fill="#e9e6df"/><rect x="120" y="160" width="660" height="520" rx="30" fill="#c9b6ff" stroke="#0b0b0f" stroke-width="10"/><path d="M300 330 L420 450 L330 560" stroke="#d92d20" stroke-width="22" fill="none" stroke-linecap="round"/><text x="450" y="790" font-family="Helvetica, Arial, sans-serif" font-size="46" font-weight="800" fill="#0b0b0f" text-anchor="middle">${esc(label)}</text></svg>`;

const receiptSvg = (amount) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="700" height="1000"><rect width="700" height="1000" fill="#fff"/><rect x="40" y="40" width="620" height="120" rx="20" fill="#0b0b0f"/><text x="350" y="118" font-family="Helvetica, Arial, sans-serif" font-size="48" font-weight="800" fill="#c6f432" text-anchor="middle">TRANSFER OK</text><text x="350" y="420" font-family="Helvetica, Arial, sans-serif" font-size="80" font-weight="800" fill="#0b0b0f" text-anchor="middle">${esc(amount)}</text><text x="350" y="520" font-family="Helvetica, Arial, sans-serif" font-size="34" fill="#555" text-anchor="middle">Demo receipt (seed data)</text></svg>`;

const svgToWebp = (svg, quality = 80) => sharp(Buffer.from(svg)).webp({ quality }).toBuffer();

// Flaws the sellers disclosed (preloved: no returns, so flaws are listed up front).
const FLAWS = {
  slipSkirt: 'Small pull near the hem on the back (see photo 2).',
  croppedDenim: 'Natural fading at the seams and pocket edges.',
  carhartt: 'Fading on the cuffs and collar. Small paint mark on the back hem.',
  af1: 'Creasing on both toe boxes. Slight yellowing on the inner soles.',
};

/** A short placeholder "unboxing video" for demo claims (needs ffmpeg; falls back to a stub file). */
const unboxingVideo = async () => {
  const { execFileSync } = await import('child_process');
  const os = await import('os');
  const fsp = await import('fs/promises');
  const tmp = `${os.tmpdir()}/seed-unboxing-${randomUUID()}.mp4`;
  let buffer;
  try {
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=480x854:d=3:r=24', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', tmp]);
    buffer = await fsp.readFile(tmp);
  } catch {
    console.warn('ffmpeg not available: demo unboxing videos will not play.');
    buffer = Buffer.from('demo unboxing video');
  } finally {
    await fsp.rm(tmp, { force: true });
  }
  return saveFile(buffer, `cases/${randomUUID()}.mp4`, 'video/mp4');
};
const svgToPng = (svg) => sharp(Buffer.from(svg)).png().toBuffer();

// ── Catalogue ────────────────────────────────────────────────────────────────
const PEOPLE = {
  thriftqueen: { name: 'Nadia Putri', seller: true, colour: 1, regency: 'KOTA ADM. JAKARTA SELATAN', district: 'KEBAYORAN BARU', street: 'Jl. Gunawarman No. 21', postal: '12110' },
  denimdad: { name: 'Raka Pratama', seller: true, colour: 2, regency: 'KOTA BANDUNG', district: 'COBLONG', street: 'Jl. Dago No. 88', postal: '40135', pickup: { label: 'Studio', regency: 'KOTA BANDUNG', district: 'SUMUR BANDUNG', street: 'Jl. Braga No. 12', postal: '40111' } },
  y2kcloset: { name: 'Tasya Amelia', seller: true, colour: 4, regency: 'KOTA SURABAYA', district: 'GUBENG', street: 'Jl. Raya Darmo No. 45', postal: '60281' },
  gadgetgarage: { name: 'Bima Santoso', seller: true, colour: 3, regency: 'KOTA YOGYAKARTA', district: 'GONDOKUSUMAN', street: 'Jl. Kaliurang Km 5 No. 7', postal: '55223' },
  vinylvibes: { name: 'Kevin Halim', seller: true, colour: 0, regency: 'KOTA DENPASAR', district: 'DENPASAR SELATAN', street: 'Jl. Tukad Badung No. 19', postal: '80225' },
  alya: { name: 'Alya Rahma', colour: 0, regency: 'KOTA DEPOK', district: 'BEJI', street: 'Jl. Margonda Raya No. 300', postal: '16424', second: { label: 'Office', regency: 'KOTA ADM. JAKARTA PUSAT', district: 'TANAH ABANG', street: 'Jl. M.H. Thamrin No. 1, Lt. 12', postal: '10230' } },
  dimas: { name: 'Dimas Ardi', colour: 2, regency: 'KOTA MEDAN', district: 'MEDAN BARU', street: 'Jl. Dr. Mansyur No. 5', postal: '20154' },
  citra: { name: 'Citra Lestari', colour: 3, regency: 'KOTA SEMARANG', district: 'SEMARANG TENGAH', street: 'Jl. Pandanaran No. 60', postal: '50134' },
};

const BANKS = { thriftqueen: 'BCA', denimdad: 'Mandiri', y2kcloset: 'BNI', gadgetgarage: 'BRI', vinylvibes: 'BCA', alya: 'BCA', dimas: 'Mandiri', citra: 'BRI' };

// [key, seller, title, category slug, brand, size, condition, price, weight g, package, negotiable, free shipping, icon, description]
const L = (key, seller, name, cat, brand, size, condition, price, weightGrams, packageSize, negotiable, freeShipping, icon, description) => ({ key, seller, name, cat, brand, size, condition, price, weightGrams, packageSize, negotiable, freeShipping, icon, description });
const LISTINGS = [
  L('floralDress', 'thriftqueen', 'Vintage floral midi dress', 'women-dresses', 'Zara', 'M', 'LIKE_NEW', 185000, 450, 'SMALL', true, false, 'dress', 'Flowy midi dress with a tiny ditsy floral print. Worn twice to weddings, no stains or loose threads. Pit to pit 46 cm, length 120 cm.'),
  L('slipSkirt', 'thriftqueen', 'Satin slip skirt champagne', 'women-bottoms', 'H&M', 'S', 'GOOD', 120000, 300, 'SMALL', true, false, 'skirt', 'Champagne satin bias-cut slip skirt. Elastic waist, falls just below the knee. A small pull near the hem (see photos), barely visible.'),
  L('croppedDenim', 'thriftqueen', 'Cropped denim jacket', 'women-outerwear', 'Bershka', 'S', 'GOOD', 175000, 700, 'SMALL', true, false, 'jacket', 'Light wash cropped trucker jacket. Boxy fit, works over dresses. Buttons all intact, faded naturally at the seams.'),
  L('cardigan', 'thriftqueen', 'Oversized knit cardigan cream', 'women-tops', 'Uniqlo', 'L', 'LIKE_NEW', 135000, 500, 'SMALL', false, true, 'jacket', 'Chunky knit cardigan in warm cream. Super soft, no pilling. Oversized fit, fits M to L comfortably.'),
  L('leatherBag', 'thriftqueen', 'Brown leather shoulder bag', 'women-bags', 'Charles & Keith', null, 'GOOD', 260000, 600, 'MEDIUM', true, false, 'bag', 'Structured shoulder bag in chocolate brown. Inside is clean, light scratches on the hardware only. Comes with dust bag.'),
  L('maryJanes', 'thriftqueen', 'Black Mary Jane flats', 'women-shoes', 'Everbest', '38', 'GOOD', 150000, 800, 'MEDIUM', false, false, 'shoe', 'Classic black Mary Janes with a buckle strap. Insoles clean, soles still thick. Fits 38, true to size.'),
  L('pearlClips', 'thriftqueen', 'Pearl hair clip set of six', 'women-accessories', null, null, 'NEW', 45000, 100, 'SMALL', false, true, 'sparkle', 'Set of six faux pearl hair clips. Brand new, still on the card. Cute for graduation photos.'),

  L('levis501', 'denimdad', "Levi's 501 vintage jeans", 'men-bottoms', "Levi's", 'W32 L32', 'GOOD', 325000, 700, 'SMALL', true, false, 'pants', 'Made in the 90s, medium stone wash. Button fly, straight leg. Measured waist 41 cm flat, inseam 80 cm.'),
  L('carhartt', 'denimdad', 'Carhartt Detroit work jacket', 'men-outerwear', 'Carhartt', 'L', 'GOOD', 650000, 1400, 'MEDIUM', true, false, 'jacket', 'Duck canvas Detroit jacket with blanket lining. Lovely fade on the cuffs and collar. Zip works smoothly.'),
  L('uniqloTees', 'denimdad', 'Uniqlo U crew tee bundle of three', 'men-tops', 'Uniqlo', 'M', 'LIKE_NEW', 99000, 450, 'SMALL', false, false, 'tshirt', 'Three heavyweight crew tees in white, olive and navy. Each worn only a couple of times, no yellowing.'),
  L('af1', 'denimdad', 'Nike Air Force 1 triple white', 'men-shoes', 'Nike', '42', 'GOOD', 550000, 1200, 'MEDIUM', true, false, 'shoe', 'Size 42, worn for about three months. Creasing on the toe box, soles cleaned. Original box included.'),
  L('flannel', 'denimdad', 'Red check flannel shirt', 'men-tops', 'Uniqlo', 'L', 'GOOD', 85000, 400, 'SMALL', false, true, 'tshirt', 'Soft brushed flannel, red and black check. Great layering piece. No holes, a little faded.'),
  L('tote', 'denimdad', 'Heavy canvas tote bag', 'men-bags', 'Eiger', null, 'LIKE_NEW', 120000, 400, 'SMALL', true, false, 'bag', 'Thick canvas tote with inner zip pocket. Fits a 14 inch laptop. Used for one semester.'),

  L('babyTee', 'y2kcloset', 'Y2K butterfly baby tee pink', 'women-tops', null, 'S', 'LIKE_NEW', 75000, 200, 'SMALL', false, false, 'tshirt', 'Cropped baby tee with a glitter butterfly print. Stretchy cotton, fits XS to S.'),
  L('silverBag', 'y2kcloset', 'Metallic silver mini shoulder bag', 'women-bags', null, null, 'NEW', 89000, 300, 'SMALL', false, true, 'bag', 'Very Y2K metallic mini bag with a short strap. Never used, tags still attached.'),
  L('flares', 'y2kcloset', 'Low rise flare jeans', 'women-bottoms', 'Pull&Bear', '27', 'GOOD', 140000, 600, 'SMALL', true, false, 'pants', 'Low rise flared jeans in dark wash. Waist 36 cm flat, long inseam for tall girls.'),
  L('velour', 'y2kcloset', 'Velour zip hoodie baby pink', 'women-tops', 'Juicy Couture', 'M', 'GOOD', 280000, 700, 'SMALL', true, false, 'jacket', 'The iconic velour zip hoodie. Rhinestone logo on the back is complete. Slight fading on the cuffs.'),
  L('platforms', 'y2kcloset', 'White chunky platform sneakers', 'women-shoes', 'Fila', '38', 'GOOD', 210000, 1000, 'MEDIUM', false, false, 'shoe', 'Chunky platform sneakers, about 5 cm sole. Cleaned and deodorised. Size 38.'),
  L('clawClips', 'y2kcloset', 'Butterfly claw clip set', 'women-accessories', null, null, 'NEW', 35000, 100, 'SMALL', false, false, 'sparkle', 'Four glossy butterfly claw clips in pastel colours. Brand new.'),
  L('casio', 'y2kcloset', 'Casio vintage gold watch', 'watches-jewelry', 'Casio', null, 'LIKE_NEW', 395000, 200, 'SMALL', true, false, 'watch', 'Gold tone digital watch, adjustable band. Battery replaced last month, light and alarm working.'),

  L('fujiXA3', 'gadgetgarage', 'Fujifilm X-A3 mirrorless kit', 'electronics-cameras', 'Fujifilm', null, 'GOOD', 3250000, 1200, 'MEDIUM', true, false, 'camera', 'Body plus 16-50 mm kit lens. Shutter count around 9k. Includes battery, charger and strap. Tiny scuff on the bottom plate.'),
  L('canonAE1', 'gadgetgarage', 'Canon AE-1 film camera', 'electronics-cameras', 'Canon', null, 'GOOD', 2750000, 1300, 'MEDIUM', true, false, 'camera', 'Fully working AE-1 Program with 50 mm f1.8. Light seals replaced, meter accurate. Test roll photos available on request in the offer chat.'),
  L('sonyXM3', 'gadgetgarage', 'Sony WH-1000XM3 headphones', 'electronics-audio', 'Sony', null, 'GOOD', 1450000, 900, 'MEDIUM', true, false, 'headphones', 'Noise cancelling still excellent. Ear pads replaced with new ones. Comes with case and cable.'),
  L('ipad9', 'gadgetgarage', 'iPad 9th gen 64GB wifi', 'electronics-laptops-and-tablets', 'Apple', null, 'LIKE_NEW', 3900000, 1000, 'MEDIUM', true, false, 'tablet', 'Space grey, battery health 94 percent. Always used with a case and screen protector. Box and charger included.'),
  L('switchLite', 'gadgetgarage', 'Nintendo Switch Lite turquoise', 'electronics-gaming', 'Nintendo', null, 'GOOD', 2350000, 800, 'SMALL', true, false, 'gamepad', 'Works perfectly, no drift. A few light scratches on the back. Includes charger.'),
  L('instax', 'gadgetgarage', 'Instax Mini 11 lilac', 'electronics-cameras', 'Fujifilm', null, 'LIKE_NEW', 650000, 600, 'SMALL', false, true, 'camera', 'Instant camera in lilac. Used at one party. Comes with a strap and a half pack of film.'),

  L('amVinyl', 'vinylvibes', 'Arctic Monkeys AM vinyl LP', 'hobbies-music-and-vinyl', 'Domino', null, 'LIKE_NEW', 520000, 500, 'CUSTOM', true, false, 'vinyl', 'Original pressing, played a handful of times. Sleeve has light shelf wear, the record is near mint.'),
  L('tulusVinyl', 'vinylvibes', 'Tulus Manusia vinyl LP', 'hobbies-music-and-vinyl', null, null, 'NEW', 450000, 500, 'CUSTOM', false, false, 'vinyl', 'Still sealed. Bought two by mistake, so letting this one go.'),
  L('hpBoxSet', 'vinylvibes', 'Harry Potter paperback box set', 'hobbies-books', 'Bloomsbury', null, 'GOOD', 650000, 3000, 'LARGE', true, false, 'book', 'All seven paperbacks in the original slipcase. Spines lightly creased, pages clean and complete.'),
  L('laskarPelangi', 'vinylvibes', 'Laskar Pelangi novel', 'hobbies-books', 'Bentang', null, 'GOOD', 45000, 350, 'SMALL', false, true, 'book', 'Indonesian edition. A little yellowing on the page edges, no writing inside.'),
  L('pokemonLot', 'vinylvibes', 'Pokemon TCG booster pack lot', 'hobbies-trading-cards', 'Pokemon', null, 'NEW', 180000, 200, 'SMALL', false, false, 'cards', 'Five sealed booster packs from the Scarlet and Violet sets. Stored in a cool dry box.'),
  L('luffyFigure', 'vinylvibes', 'One Piece Luffy Gear 5 figure', 'hobbies-figures-and-toys', 'Bandai', null, 'LIKE_NEW', 375000, 700, 'MEDIUM', true, false, 'figure', 'Authentic Bandai figure, about 17 cm tall. Displayed in a glass cabinet, box included.'),
  L('mugSet', 'vinylvibes', 'Speckled ceramic mug set of two', 'home-kitchen', null, null, 'NEW', 95000, 900, 'MEDIUM', false, false, 'mug', 'Handmade speckled stoneware mugs, 350 ml each. Unused gift.'),
  L('rattanMirror', 'vinylvibes', 'Rattan sunburst wall mirror', 'home-decor', null, null, 'GOOD', 220000, 2500, 'LARGE', true, false, 'mirror', 'Handwoven rattan sunburst mirror, 60 cm across. A couple of loose strands, otherwise lovely.'),
];

// ── Main ─────────────────────────────────────────────────────────────────────
async function main() {
  console.log(`Demo seed → ${dbHost}${new URL(process.env.DATABASE_URL).pathname}`); // never print the full URL (password)

  if (RESET || CLEAN) {
    const n = await removeDemoData();
    console.log(`Removed ${n} demo accounts and their data.`);
    if (CLEAN) return;
  } else if (await prisma.user.count({ where: { email: { endsWith: DOMAIN } } })) {
    console.log('Demo data already exists. Run with --reset to recreate it, or --clean to remove it.');
    return;
  }

  // Base data the marketplace needs.
  await seedCategories(prisma);
  await prisma.platformSetting.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
  const settings = await prisma.platformSetting.findUnique({ where: { id: 1 } });
  const enabled = settings?.enabledCouriers?.length ? settings.enabledCouriers : ['jne'];
  const couriers = ['jne', 'jnt', 'sicepat'].filter((c) => enabled.includes(c));
  const sellerCouriers = couriers.length ? couriers : [enabled[0]];

  const container = buildContainer({ midtransGateway: makeFakeGateway(), shippingService: fakeShipping, mailer: fakeMailer, realtime: fakeRealtime });
  const S = new Proxy({}, { get: (_, name) => container.resolve(name) });
  const gateway = container.resolve('midtransGateway');

  // ── Accounts ──
  const pw = await hashPassword(PASSWORD);
  const regionFor = async ({ regency, district }) => {
    const reg = await prisma.regRegency.findFirst({ where: { name: regency } });
    if (!reg) return { city: regency.replace(/^KOTA (ADM\. )?/, ''), province: 'Indonesia' };
    const prov = await prisma.regProvince.findUnique({ where: { id: reg.provinceId } });
    const dist = (district && (await prisma.regDistrict.findFirst({ where: { regencyId: reg.id, name: district } }))) || (await prisma.regDistrict.findFirst({ where: { regencyId: reg.id }, orderBy: { id: 'asc' } }));
    const vil = dist ? await prisma.regVillage.findFirst({ where: { districtId: dist.id }, orderBy: { id: 'asc' } }) : null;
    const title = (s) => s.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
    return { city: title(reg.name), province: title(prov.name), provinceCode: prov.id, regencyCode: reg.id, districtCode: dist?.id ?? null, villageCode: vil?.id ?? null };
  };

  const users = {};
  const daysAgo = (d) => new Date(Date.now() - d * DAY);
  let i = 0;
  for (const [username, p] of Object.entries(PEOPLE)) {
    i += 1;
    const avatarUrl = await saveFile(await svgToWebp(avatarSvg(p.name[0], p.colour)), `avatars/${randomUUID()}.webp`, 'image/webp');
    const phone = `0812${String(30000000 + i * 1111111).slice(0, 8)}`;
    const user = await prisma.user.create({
      data: {
        email: `${username}${DOMAIN}`, username, password: pw, name: p.name, phone, avatarUrl, isVerified: true,
        createdAt: daysAgo(p.seller ? 60 - i * 3 : 40 - i * 2),
        ...(p.seller ? { sellerActivatedAt: daysAgo(55 - i * 3), shippingCouriers: sellerCouriers } : {}),
      },
    });
    const home = await prisma.address.create({
      data: { userId: user.id, label: 'Home', recipientName: p.name, phone, street: p.street, postalCode: p.postal, isDefault: true, isDefaultPickup: !p.pickup, ...(await regionFor(p)) },
    });
    if (p.pickup) {
      await prisma.address.create({ data: { userId: user.id, label: p.pickup.label, recipientName: p.name, phone, street: p.pickup.street, postalCode: p.pickup.postal, isDefaultPickup: true, ...(await regionFor(p.pickup)) } });
    }
    if (p.second) {
      await prisma.address.create({ data: { userId: user.id, label: p.second.label, recipientName: p.name, phone, street: p.second.street, postalCode: p.second.postal, ...(await regionFor(p.second)) } });
    }
    if (p.seller || username === 'citra') {
      await prisma.payoutAccount.create({ data: { userId: user.id, bankName: BANKS[username], accountNumber: String(1000000000 + i * 123456789).slice(0, 10), accountHolder: p.name.toUpperCase(), confirmedAt: daysAgo(50) } });
    }
    users[username] = { ...user, addressId: home.id };
  }
  const admin = await prisma.user.create({ data: { email: `admin${DOMAIN}`, username: 'seedadmin', password: pw, name: 'Seed Admin', role: 'ADMIN', isVerified: true, createdAt: daysAgo(70) } });
  console.log(`Accounts: ${Object.keys(users).length + 1}`);

  // ── Listings (real media pipeline + listing validation) ──
  const cats = Object.fromEntries((await prisma.category.findMany({ select: { id: true, slug: true } })).map((c) => [c.slug, c.id]));
  const items = {};
  for (const [n, l] of LISTINGS.entries()) {
    const files = [];
    for (const variant of [0, 1]) {
      const buffer = await svgToPng(listingSvg({ name: l.name, brand: l.brand, icon: l.icon, colour: n, variant }));
      files.push({ buffer, mimetype: 'image/png', size: buffer.length, originalname: `${l.key}-${variant}.png` });
    }
    const media = await S.mediaService.uploadImages(users[l.seller].id, files);
    const custom = l.packageSize === 'CUSTOM' ? { lengthCm: 34, widthCm: 34, heightCm: 4 } : {};
    const { id, slug } = await S.listingService.create(users[l.seller].id, {
      name: l.name, description: l.description, categoryId: cats[l.cat], condition: l.condition, brand: l.brand, size: l.size,
      price: l.price, stock: 1, hasFlaws: !!FLAWS[l.key], flawNotes: FLAWS[l.key] ?? null, negotiable: l.negotiable, freeShipping: l.freeShipping, weightGrams: l.weightGrams, packageSize: l.packageSize, ...custom,
      mediaIds: media.map((m) => m.id),
    });
    items[l.key] = { id, slug, ...l };
  }
  console.log(`Listings: ${LISTINGS.length}`);

  // ── Orders ──
  const buy = async (buyer, keys) => {
    const b = users[buyer];
    const lineItems = keys.map((k) => ({ productId: items[k].id, quantity: 1 }));
    const quote = await S.checkoutService.quote(b.id, { addressId: b.addressId, items: lineItems });
    const packages = quote.packages.map((p) => {
      if (!p.courierOptions?.length) throw new Error(`No courier option for @${p.seller.username}: ${p.error ?? 'unknown'}`);
      const o = p.courierOptions[0];
      return { sellerId: p.seller.id, courierCode: o.code, courierService: o.service, shippingFee: o.fee };
    });
    const checkout = await S.checkoutService.create(b.id, { addressId: b.addressId, items: lineItems, packages });
    await S.paymentService.createSnapPayment(b.id, checkout.id);
    const tx = await prisma.paymentTransaction.findFirst({ where: { checkoutId: checkout.id }, orderBy: { createdAt: 'desc' } });
    await S.paymentService.handleNotification(gateway.settle(tx.providerOrderId));
    await flush();
    const orders = await prisma.order.findMany({ where: { checkoutId: checkout.id }, include: { items: true }, orderBy: { createdAt: 'asc' } });
    return orders.length === 1 ? orders[0] : orders;
  };
  let awb = 100;
  const accept = (o) => S.orderService.accept(o.sellerId, o.id);
  const ship = (o) => S.orderService.ship(o.sellerId, o.id, { trackingNumber: `JNE${String(Date.now()).slice(-7)}${(awb += 7)}` });
  const complete = async (o, review) => {
    await accept(o);
    await ship(o);
    await S.orderService.confirmReceived(o.buyerId, o.id);
    if (review) {
      const fresh = await prisma.order.findUnique({ where: { id: o.id }, include: { items: true } });
      await S.reviewService.submit(o.buyerId, o.id, { seller: { rating: review[0], comment: review[1] }, items: fresh.items.map((it) => ({ orderItemId: it.id, rating: review[2] ?? review[0], comment: review[3] })) });
    }
    await flush();
  };

  const completed = [];
  const done = async (buyer, keys, review, ago) => {
    const o = await buy(buyer, keys);
    await complete(o, review);
    completed.push({ id: o.id, checkoutId: o.checkoutId, ago, single: true });
    return o;
  };
  await done('alya', ['cardigan'], [5, 'Packed so neatly and shipped the next day. Thank you!', 5, 'Exactly as pictured, so soft.'], 26);
  await done('dimas', ['levis501'], [5, 'Fast shipping, honest description.', 5, 'Perfect fade, fits great.'], 22);
  await done('citra', ['babyTee', 'clawClips'], [4, 'Cute items, took a day longer than expected.', 4], 19);
  await done('alya', ['instax'], [5, 'Super friendly seller, item works perfectly.', 5], 15);
  await done('thriftqueen', ['laskarPelangi'], [5, 'Book arrived wrapped in bubble wrap. Recommended!', 5], 12);
  await done('dimas', ['flannel'], [4, 'Good condition overall.', 4, 'Slightly more faded than in the photos but still nice.'], 9);
  await done('citra', ['floralDress'], [5, 'My new favourite dress, thank you!', 5], 6);
  await done('y2kcloset', ['pokemonLot'], [5, 'All packs sealed, great seller.', 5], 2);

  // Multi-seller checkout: one parcel completed, the other still on the way.
  const [mVinyl, mTees] = await buy('alya', ['amVinyl', 'uniqloTees']).then((os) => {
    const byItem = (k) => os.find((o) => o.items.some((it) => it.productId === items[k].id));
    return [byItem('amVinyl'), byItem('uniqloTees')];
  });
  await complete(mVinyl, [5, 'Record sounds amazing.', 5]);
  completed.push({ id: mVinyl.id, checkoutId: mVinyl.checkoutId, ago: 4, single: false });
  await accept(mTees);
  await ship(mTees);

  // Waiting for the seller to accept (try it as @thriftqueen / @y2kcloset).
  await buy('citra', ['croppedDenim']);
  await buy('dimas', ['silverBag']);
  // Accepted, needs shipping (@gadgetgarage).
  await accept(await buy('alya', ['canonAE1']));
  // On the way, buyer can confirm (@dimas).
  const onTheWay = await buy('dimas', ['switchLite']);
  await accept(onTheWay);
  await ship(onTheWay);
  // Cancelled before the seller accepted → refund balance for @citra.
  const cancelled = await buy('citra', ['mugSet']);
  await S.orderService.buyerCancel(cancelled.buyerId, cancelled.id, { reason: 'Ordered the wrong colour' });
  await flush();

  // Cases.
  const evidence = async (label) => [await saveFile(await svgToWebp(evidenceSvg(label)), `cases/${randomUUID()}.webp`, 'image/webp')];
  const returnOpen = await buy('alya', ['flares']);
  await accept(returnOpen);
  await ship(returnOpen);
  await S.caseService.open(returnOpen.buyerId, returnOpen.id, { type: 'RETURN', reason: 'NOT_AS_DESCRIBED', description: 'The inseam is much shorter than the listing says, around 72 cm instead of long.', evidence: [await unboxingVideo(), ...(await evidence('Inseam measured: 72 cm'))] });

  const escalated = await buy('dimas', ['luffyFigure']);
  await accept(escalated);
  await ship(escalated);
  const escCase = await S.caseService.open(escalated.buyerId, escalated.id, { type: 'RETURN', reason: 'NOT_AS_DESCRIBED', description: 'The figure arrived with a broken arm. The listing said like new with no flaws.', evidence: [await unboxingVideo(), ...(await evidence('Broken arm on arrival'))] });
  await S.caseService.sellerDecide(escalated.sellerId, escCase.id ?? escCase.case?.id, { decision: 'REJECT', message: 'It was intact when I packed it. Here is my packing video, bubble wrapped twice.', evidence: [await unboxingVideo()] });

  const cancelCase = await buy('citra', ['tote']);
  await accept(cancelCase);
  await S.caseService.open(cancelCase.buyerId, cancelCase.id, { type: 'CANCEL', reason: 'CHANGED_MIND', description: 'Sorry, I found a similar bag from a friend. Please cancel this order.' });
  await flush();
  console.log('Orders: completed 9, on the way 2, to accept 2, to ship 1, cancelled 1, with requests 3');

  // ── Offers ──
  await S.offerService.create(users.alya.id, items.carhartt.id, 450000); // pending for @denimdad
  await S.offerService.create(users.thriftqueen.id, items.af1.id, 450000); // pending for @denimdad
  const countered = await S.offerService.create(users.citra.id, items.sonyXM3.id, 1100000);
  await S.offerService.respond(users.gadgetgarage.id, countered.id, 'COUNTER', 1300000); // buyer's turn
  const deal = await S.offerService.create(users.dimas.id, items.casio.id, 320000);
  await S.offerService.respond(users.y2kcloset.id, deal.id, 'ACCEPT'); // deal price ready to buy
  const rejected = await S.offerService.create(users.alya.id, items.hpBoxSet.id, 400000);
  await S.offerService.respond(users.vinylvibes.id, rejected.id, 'REJECT');
  await flush();
  console.log('Offers: 5 (2 pending, 1 countered, 1 accepted, 1 rejected)');

  // ── Wallet ──
  await S.walletService.requestWithdrawal(users.thriftqueen.id, { bucket: 'EARNINGS', amount: 150000 }); // pending for admin
  const paid = await S.walletService.requestWithdrawal(users.denimdad.id, { bucket: 'EARNINGS', amount: 200000 });
  const proofUrl = await saveFile(await svgToWebp(receiptSvg('Rp195.000')), `withdrawals/${randomUUID()}.webp`, 'image/webp');
  await S.walletService.markPaid(admin.id, paid.id, { proofUrl });

  // ── Browsing signals ──
  await S.listingService.report(users.citra.id, items.af1.id, { reason: 'COUNTERFEIT', details: 'The swoosh stitching looks different from the original.' });
  await S.listingService.setStatus(users.thriftqueen.id, items.pearlClips.id, 'INACTIVE');
  const favs = { alya: ['leatherBag', 'ipad9', 'velour', 'carhartt'], dimas: ['casio', 'fujiXA3', 'af1'], citra: ['sonyXM3', 'slipSkirt', 'platforms', 'rattanMirror'], thriftqueen: ['af1', 'tulusVinyl'] };
  for (const [u, keys] of Object.entries(favs)) {
    for (const k of keys) await prisma.favorite.create({ data: { userId: users[u].id, productId: items[k].id } });
  }
  for (const [n, it] of Object.values(items).entries()) {
    await prisma.product.update({ where: { id: it.id }, data: { viewCount: 8 + ((n * 37) % 140) } });
  }
  await S.cartService.add(users.alya.id, items.leatherBag.id, 1);
  await S.cartService.add(users.alya.id, items.ipad9.id, 1);
  await S.cartService.add(users.dimas.id, items.casio.id, 1);

  // ── Spread history over the last weeks so the admin charts have a shape ──
  const tsCols = new Map();
  const shift = async (table, column, value, days) => {
    if (!tsCols.has(table)) {
      const cols = await prisma.$queryRaw`SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ${table} AND data_type LIKE 'timestamp%'`;
      tsCols.set(table, cols.map((c) => c.column_name));
    }
    const cols = tsCols.get(table);
    if (!cols.length) return;
    const sets = cols.map((c) => `"${c}" = "${c}" - make_interval(days => ${Number(days)})`).join(', ');
    await prisma.$executeRawUnsafe(`UPDATE "${table}" SET ${sets} WHERE "${column}" = $1`, value);
  };
  for (const c of completed) {
    await shift('Order', 'id', c.id, c.ago);
    for (const t of ['OrderItem', 'OrderStatusHistory', 'WalletTransaction', 'ProductReview', 'SellerReview']) await shift(t, 'orderId', c.id, c.ago);
    if (c.single) {
      await shift('Checkout', 'id', c.checkoutId, c.ago);
      await shift('PaymentTransaction', 'checkoutId', c.checkoutId, c.ago);
    }
  }
  for (const [n, it] of Object.values(items).entries()) {
    await prisma.$executeRaw`UPDATE "Product" SET "createdAt" = ${daysAgo(30 - (n % 28))} WHERE id = ${it.id}`;
  }
  for (const c of completed) {
    // A listing is always older than the order that sold it.
    await prisma.$executeRaw`UPDATE "Product" p SET "createdAt" = LEAST(p."createdAt", o."createdAt" - interval '2 days') FROM "OrderItem" oi JOIN "Order" o ON o.id = oi."orderId" WHERE oi."productId" = p.id AND o.id = ${c.id}`;
  }

  await sleep(300); // let fire-and-forget notifications land
  printSummary();
}

function printSummary() {
  console.log(`
✓ Demo data ready. Password for every account: ${PASSWORD}

  admin${DOMAIN}         superadmin (cases, withdrawals, reported listing, metrics)
  thriftqueen${DOMAIN}   seller, Jakarta Selatan: 1 order to accept, 1 pending withdrawal
  denimdad${DOMAIN}      seller, Bandung: 2 offers to answer, 1 cancel request, paid withdrawal
  y2kcloset${DOMAIN}     seller, Surabaya: 1 order to accept, 1 return request to answer
  gadgetgarage${DOMAIN}  seller, Yogyakarta: 1 order to ship
  vinylvibes${DOMAIN}    seller, Denpasar: 1 escalated return (admin mediates)
  alya${DOMAIN}          buyer, Depok (+ office address): bag with 2 items, 1 parcel on the way
  dimas${DOMAIN}         buyer, Medan: accepted offer (buy at deal price), order to confirm
  citra${DOMAIN}         buyer, Semarang: refund balance to withdraw, counter-offer to answer

  Real payment test: log in as alya, open the bag and pay with QRIS (Midtrans sandbox).
  Recreate: npm run db:seed-demo -- --reset    Remove: npm run db:seed-demo -- --clean
`);
}

main()
  .catch((e) => {
    console.error('\n✖ Demo seed failed:', e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    process.exit();
  });
