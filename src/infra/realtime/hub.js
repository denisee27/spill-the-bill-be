import { Server } from 'socket.io';

/**
 * Realtime push (Socket.IO). Each signed-in user joins the room `user:<id>`.
 * Clients only receive "something changed" signals and refetch over HTTP, so a
 * missed event is never fatal — the UI also polls as a fallback.
 */
export const makeRealtimeHub = ({ logger }) => {
  let io = null;

  const parseCookie = (header = '') =>
    Object.fromEntries(
      header
        .split(';')
        .map((p) => p.trim().split('='))
        .filter(([k]) => k)
        .map(([k, ...v]) => [k, decodeURIComponent(v.join('='))])
    );

  const attach = (httpServer, { corsOrigins, verifyToken }) => {
    io = new Server(httpServer, {
      path: '/socket.io',
      cors: { origin: corsOrigins, credentials: true },
      serveClient: false,
    });

    io.use((socket, next) => {
      try {
        const token = parseCookie(socket.handshake.headers.cookie).token || socket.handshake.auth?.token;
        if (!token) return next(new Error('unauthorized'));
        const payload = verifyToken(token);
        if (payload.pending2fa) return next(new Error('unauthorized'));
        socket.data.userId = payload.id;
        socket.data.role = payload.role;
        next();
      } catch {
        next(new Error('unauthorized'));
      }
    });

    io.on('connection', (socket) => {
      socket.join(`user:${socket.data.userId}`);
      if (socket.data.role === 'ADMIN') socket.join('admins');
    });

    logger.info('Realtime hub attached');
    return io;
  };

  const toUser = (userId, event, payload = {}) => {
    if (io && userId) io.to(`user:${userId}`).emit(event, payload);
  };

  const toAdmins = (event, payload = {}) => {
    if (io) io.to('admins').emit(event, payload);
  };

  return { attach, toUser, toAdmins };
};
