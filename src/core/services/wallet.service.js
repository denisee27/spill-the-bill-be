import { z } from 'zod';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../errors/http-errors.js';
import { formatRupiah, withdrawalBreakdown } from '../domain/money.js';
import { ESCROW_STATUSES } from '../domain/order-state.js';

const BUCKETS = ['EARNINGS', 'REFUND'];

/**
 * Balances are sums over an append-only ledger. Every credit carries an
 * idempotency key, so retries (webhooks, jobs, double clicks) never pay twice.
 *  - EARNINGS: money released to sellers when an order completes.
 *  - REFUND:   money returned to buyers. Withdraw-only, free, no minimum.
 */
export const makeWalletService = ({ prisma, settingsService, notificationService }) => {
  /** Insert a ledger entry inside a transaction; returns false when the key already exists. */
  const post = async (tx, { userId, bucket, type, amount, orderId, caseId, withdrawalId, note, key }) => {
    if (!BUCKETS.includes(bucket)) throw new Error(`Unknown bucket ${bucket}`);
    if (!Number.isInteger(amount) || amount === 0) return false;
    const { count } = await tx.walletTransaction.createMany({
      data: [{ userId, bucket, type, amount, orderId: orderId ?? null, caseId: caseId ?? null, withdrawalId: withdrawalId ?? null, note: note ?? null, idempotencyKey: key }],
      skipDuplicates: true,
    });
    return count === 1;
  };

  const balanceOf = async (client, userId, bucket) => {
    const agg = await client.walletTransaction.aggregate({ where: { userId, bucket }, _sum: { amount: true } });
    return agg._sum.amount ?? 0;
  };

  const lockUser = (tx, userId) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`wallet:${userId}`}))`;

  /** Seller payout for a completed order (escrow release). */
  const releaseOrder = (tx, order, { amount = order.sellerEarnings, note } = {}) =>
    post(tx, {
      userId: order.sellerId,
      bucket: 'EARNINGS',
      type: 'ORDER_RELEASE',
      amount,
      orderId: order.id,
      note: note ?? `Order ${order.code}: items ${formatRupiah(order.itemsSubtotal)} + shipping ${formatRupiah(order.shippingFee)} − ${order.commissionRate}% fee ${formatRupiah(order.commissionAmount)}`,
      key: `release:${order.id}`,
    });

  /** Buyer refund to the refund balance. */
  const refundOrder = (tx, order, { amount, note, key, caseId }) =>
    post(tx, { userId: order.buyerId, bucket: 'REFUND', type: 'REFUND_CREDIT', amount, orderId: order.id, caseId, note, key });

  /** Return postage: the buyer is reimbursed by the seller (seller balance may go negative). */
  const reimburseReturnPostage = async (tx, order, { amount, caseId }) => {
    if (!amount) return;
    await post(tx, { userId: order.buyerId, bucket: 'REFUND', type: 'RETURN_POSTAGE', amount, orderId: order.id, caseId, note: `Return postage for order ${order.code}`, key: `postage-credit:${caseId}` });
    await post(tx, { userId: order.sellerId, bucket: 'EARNINGS', type: 'RETURN_POSTAGE', amount: -amount, orderId: order.id, caseId, note: `Return postage for order ${order.code}`, key: `postage-debit:${caseId}` });
  };

  const summary = async (userId) => {
    const settings = await settingsService.get();
    const [earnings, refund, pending, escrow, payout] = await Promise.all([
      balanceOf(prisma, userId, 'EARNINGS'),
      balanceOf(prisma, userId, 'REFUND'),
      prisma.withdrawal.groupBy({ by: ['bucket'], where: { userId, status: 'PENDING' }, _sum: { amount: true } }),
      prisma.order.aggregate({ where: { sellerId: userId, status: { in: ESCROW_STATUSES } }, _sum: { sellerEarnings: true } }),
      prisma.payoutAccount.findUnique({ where: { userId } }),
    ]);
    const pendingBy = Object.fromEntries(pending.map((p) => [p.bucket, p._sum.amount ?? 0]));
    return {
      earnings: { balance: earnings, pendingWithdrawal: pendingBy.EARNINGS ?? 0, incoming: escrow._sum.sellerEarnings ?? 0, fee: settings.withdrawalFee, minimum: settings.minWithdrawal },
      refund: { balance: refund, pendingWithdrawal: pendingBy.REFUND ?? 0, fee: 0, minimum: 1 },
      payoutAccount: payout && {
        bankName: payout.bankName,
        accountHolder: payout.accountHolder,
        accountNumberMasked: `•••• ${payout.accountNumber.slice(-4)}`,
        holdUntil: payout.holdUntil && payout.holdUntil > new Date() ? payout.holdUntil : null,
      },
    };
  };

  const ledger = async (userId, { bucket, page = 1, limit = 30 } = {}) => {
    const take = Math.min(100, Number(limit) || 30);
    const where = { userId, ...(BUCKETS.includes(bucket) ? { bucket } : {}) };
    const [items, total] = await Promise.all([
      prisma.walletTransaction.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (Math.max(1, Number(page) || 1) - 1) * take, take }),
      prisma.walletTransaction.count({ where }),
    ]);
    return { items: items.map(({ idempotencyKey, ...t }) => t), total };
  };

  const withdrawSchema = z.object({ bucket: z.enum(BUCKETS), amount: z.number().int().positive() });

  const requestWithdrawal = async (userId, input) => {
    const parsed = withdrawSchema.safeParse(input);
    if (!parsed.success) throw new BadRequestError('Enter a whole Rupiah amount.');
    const { bucket, amount } = parsed.data;
    const settings = await settingsService.get();
    const { fee, netAmount, minimum } = withdrawalBreakdown({ amount, bucket, settings });
    if (amount < minimum) throw new BadRequestError(`The minimum withdrawal is ${formatRupiah(minimum)}.`);
    if (netAmount <= 0) throw new BadRequestError(`The amount must be more than the ${formatRupiah(fee)} fee.`);

    const user = await prisma.user.findUnique({ where: { id: userId }, select: { isSuspended: true } });
    if (user?.isSuspended) throw new ForbiddenError('Your account is suspended. Contact Spill the Bill support.');
    const payout = await prisma.payoutAccount.findUnique({ where: { userId } });
    if (!payout) throw new BadRequestError('Add your bank account first.');
    if (payout.holdUntil && payout.holdUntil > new Date()) {
      throw new BadRequestError(`For your security, withdrawals are paused for 24 hours after changing your bank account (until ${payout.holdUntil.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' })} WIB).`);
    }

    const withdrawal = await prisma.$transaction(async (tx) => {
      await lockUser(tx, userId);
      const balance = await balanceOf(tx, userId, bucket);
      if (balance < amount) throw new BadRequestError(`Your available balance is ${formatRupiah(balance)}.`);
      const w = await tx.withdrawal.create({
        data: { userId, bucket, amount, fee, netAmount, bankName: payout.bankName, accountNumber: payout.accountNumber, accountHolder: payout.accountHolder },
      });
      await post(tx, { userId, bucket, type: 'WITHDRAWAL', amount: -netAmount, withdrawalId: w.id, note: `Withdrawal to ${payout.bankName} •••• ${payout.accountNumber.slice(-4)}`, key: `withdrawal:${w.id}` });
      if (fee) await post(tx, { userId, bucket, type: 'WITHDRAWAL_FEE', amount: -fee, withdrawalId: w.id, note: 'Withdrawal fee', key: `withdrawal-fee:${w.id}` });
      return w;
    });

    notificationService.notifyAdmins({ type: 'ADMIN_WITHDRAWAL', title: 'New withdrawal request', message: `${formatRupiah(netAmount)} to ${payout.bankName} (${bucket.toLowerCase()}).`, link: '/admin/withdrawals' });
    return withdrawal;
  };

  const listWithdrawals = (userId) => prisma.withdrawal.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 50 });

  // ── Superadmin ────────────────────────────────────────────────────────────

  const adminList = async ({ status = 'PENDING', page = 1, limit = 30 } = {}) => {
    const take = Math.min(100, Number(limit) || 30);
    const where = status === 'ALL' ? {} : { status };
    const [items, total] = await Promise.all([
      prisma.withdrawal.findMany({ where, orderBy: { createdAt: status === 'PENDING' ? 'asc' : 'desc' }, skip: (Math.max(1, Number(page) || 1) - 1) * take, take, include: { user: { select: { id: true, username: true, name: true, email: true } } } }),
      prisma.withdrawal.count({ where }),
    ]);
    return { items, total };
  };

  const markPaid = async (adminId, id, { proofUrl }) => {
    if (!proofUrl) throw new BadRequestError('Upload the transfer receipt first.');
    const { count } = await prisma.withdrawal.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'PAID', proofUrl, processedById: adminId, processedAt: new Date() } });
    if (!count) throw new ConflictError('This withdrawal was already processed.');
    const w = await prisma.withdrawal.findUnique({ where: { id } });
    notificationService.notify(w.userId, {
      type: 'WITHDRAWAL_PAID',
      title: 'Withdrawal sent',
      message: `${formatRupiah(w.netAmount)} was transferred to ${w.bankName} •••• ${w.accountNumber.slice(-4)}.`,
      link: '/wallet',
      email: {
        subject: 'Your withdrawal was sent',
        headline: `${formatRupiah(w.netAmount)} is on its way`,
        paragraphs: ['We transferred your withdrawal. It usually arrives within minutes, at most one business day depending on your bank.'],
        details: [['Bank', w.bankName], ['Account', `•••• ${w.accountNumber.slice(-4)} (${w.accountHolder})`], ['Amount', formatRupiah(w.netAmount)]],
        buttonLabel: 'View receipt',
      },
    });
    return w;
  };

  const reject = async (adminId, id, { reason }) => {
    if (!reason || reason.trim().length < 5) throw new BadRequestError('Tell the user why (at least 5 characters).');
    const w = await prisma.$transaction(async (tx) => {
      const { count } = await tx.withdrawal.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'REJECTED', rejectReason: reason.trim(), processedById: adminId, processedAt: new Date() } });
      if (!count) throw new ConflictError('This withdrawal was already processed.');
      const row = await tx.withdrawal.findUnique({ where: { id } });
      await post(tx, { userId: row.userId, bucket: row.bucket, type: 'WITHDRAWAL_REVERSAL', amount: row.amount, withdrawalId: row.id, note: 'Withdrawal rejected — amount returned', key: `withdrawal-reversal:${row.id}` });
      return row;
    });
    notificationService.notify(w.userId, {
      type: 'WITHDRAWAL_REJECTED',
      title: 'Withdrawal not processed',
      message: `Your withdrawal of ${formatRupiah(w.amount)} was returned to your balance: ${w.rejectReason}`,
      link: '/wallet',
      email: { subject: 'Your withdrawal was not processed', headline: 'We returned the amount to your balance', paragraphs: [`Reason: ${w.rejectReason}`, 'Please check your bank account details and try again.'], buttonLabel: 'Open wallet' },
    });
    return w;
  };

  const getWithdrawal = async (id) => {
    const w = await prisma.withdrawal.findUnique({ where: { id }, include: { user: { select: { id: true, username: true, name: true, email: true } } } });
    if (!w) throw new NotFoundError('Withdrawal not found');
    return w;
  };

  return { post, balanceOf, releaseOrder, refundOrder, reimburseReturnPostage, summary, ledger, requestWithdrawal, listWithdrawals, adminList, markPaid, reject, getWithdrawal };
};
