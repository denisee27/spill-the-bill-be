/**
 * Every user-facing event goes through notify(): an in-app notification (bell),
 * a realtime push, and — when `email` is given — an e-mail with the same story.
 * Failures are logged and swallowed: notifying must never break the action.
 */
export const makeNotificationService = ({ prisma, mailer, realtime, paymentConfig, logger }) => {
  const appUrl = (path) => `${paymentConfig.frontendUrl}${path}`;

  const notify = async (userId, { type, title, message, link, data, email }) => {
    if (!userId) return;
    try {
      const n = await prisma.notification.create({ data: { userId, type, title, message, link: link ?? null, data: data ?? undefined } });
      realtime.toUser(userId, 'notification', { id: n.id, type, title, message, link });
      if (email) {
        const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, name: true } });
        if (user?.email) {
          mailer
            .sendActionEmail({
              to: user.email,
              subject: email.subject ?? title,
              name: user.name.split(' ')[0],
              headline: email.headline ?? title,
              paragraphs: email.paragraphs ?? [message],
              details: email.details,
              steps: email.steps,
              tag: email.tag,
              note: email.note,
              button: link ? { label: email.buttonLabel ?? 'Open Spill the Bill', url: appUrl(link) } : undefined,
            })
            .catch(() => {});
        }
      }
    } catch (err) {
      logger.error({ err: { message: err.message }, userId, type }, 'notify failed');
    }
  };

  /** Ask a user's open pages to refetch something (no bell entry). */
  const signal = (userId, event, payload) => realtime.toUser(userId, event, payload);

  const notifyAdmins = async ({ type, title, message, link, email }) => {
    realtime.toAdmins('admin:update', { type });
    const admins = await prisma.user.findMany({ where: { role: 'ADMIN' }, select: { id: true } });
    await Promise.all(admins.map((a) => notify(a.id, { type, title, message, link, email })));
  };

  const list = async (userId, { page = 1, limit = 20 } = {}) => {
    const take = Math.min(50, Number(limit) || 20);
    const skip = (Math.max(1, Number(page) || 1) - 1) * take;
    const [items, total, unread] = await Promise.all([
      prisma.notification.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, skip, take }),
      prisma.notification.count({ where: { userId } }),
      prisma.notification.count({ where: { userId, isRead: false } }),
    ]);
    return { items, total, unread, page: Number(page) || 1, limit: take };
  };

  const unreadCount = (userId) => prisma.notification.count({ where: { userId, isRead: false } });

  const markRead = async (userId, ids) => {
    const where = ids?.length ? { userId, id: { in: ids } } : { userId, isRead: false };
    const { count } = await prisma.notification.updateMany({ where, data: { isRead: true } });
    return { updated: count };
  };

  return { notify, signal, notifyAdmins, list, unreadCount, markRead, appUrl };
};
