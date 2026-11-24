import crypto from 'node:crypto';
import { Server as SocketIOServer } from 'socket.io';
import { prisma } from '../../database/prisma.js';
import { env } from '../../env/index.js';
import { isValidCheckoutToken } from '../checkout-token.js';
import { resolveCorsOrigin } from '../cors.js';

export type SocketUserRole = 'ADMIN' | 'OPERADOR' | 'VISUALIZADOR';

export interface SocketUser {
  sub: string;
  role: SocketUserRole;
}

export interface SetupSocketOptions {
  verifyJwtToken?: (token: string) => SocketUser | Promise<SocketUser>;
  findActiveUser?: (
    userId: string,
  ) => Promise<{ isActive: boolean; deletedAt: Date | null; role: SocketUserRole } | null>;
}

export function isValidPrintBotToken(provided: unknown, expected?: string): boolean {
  if (!expected || typeof provided !== 'string' || provided.length === 0) {
    return false;
  }
  const expectedBuffer = Buffer.from(expected, 'utf8');
  const providedBuffer = Buffer.from(provided, 'utf8');
  if (providedBuffer.length !== expectedBuffer.length) {
    return false;
  }
  return crypto.timingSafeEqual(providedBuffer, expectedBuffer);
}

function extractBearerToken(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase().startsWith('bearer ')) {
    const token = trimmed.slice(7).trim();
    return token || null;
  }
  return trimmed;
}

export let io: SocketIOServer;

// 👇 Recebe o 'server' cru em vez do app inteiro do Fastify
export function setupSocket(
  server: ConstructorParameters<typeof SocketIOServer>[0],
  options: SetupSocketOptions = {},
) {
  io = new SocketIOServer(server, {
    cors: {
      origin: resolveCorsOrigin({
        nodeEnv: env.NODE_ENV,
        corsAllowedOrigins: env.CORS_ALLOWED_ORIGINS,
        storefrontUrl: env.STOREFRONT_URL,
      }),
      credentials: true,
      methods: ['GET', 'POST'],
    },
  });

  const findActiveUser =
    options.findActiveUser ??
    ((userId: string) =>
      prisma.user.findUnique({
        where: { id: userId },
        select: { isActive: true, deletedAt: true, role: true },
      }));

  io.use(async (socket, next) => {
    const rawToken =
      extractBearerToken(socket.handshake.auth?.token) ??
      extractBearerToken(socket.handshake.headers?.authorization);

    if (rawToken && options.verifyJwtToken) {
      try {
        const decoded = await options.verifyJwtToken(rawToken);
        if (decoded?.sub) {
          const user = await findActiveUser(decoded.sub);
          if (user && user.isActive && !user.deletedAt) {
            socket.data.user = { sub: decoded.sub, role: user.role } satisfies SocketUser;
          }
        }
      } catch {
        // Conexão permanece sem usuário autenticado; salas restritas serão recusadas.
      }
    }

    const printToken =
      socket.handshake.auth?.printToken ?? socket.handshake.headers?.['x-print-bot-token'];
    if (isValidPrintBotToken(printToken, env.PRINT_BOT_TOKEN)) {
      socket.data.isPrintBot = true;
    }

    next();
  });

  io.on('connection', (socket) => {
    console.log(`[Socket.io] 🟢 Cliente conectado: ${socket.id}`);

    socket.on('join_order', (payload: string | { orderId?: string; checkoutToken?: string }) => {
      const user = socket.data.user as SocketUser | undefined;
      if (typeof payload === 'string') {
        const orderId = payload.trim();
        if (!user || !orderId) {
          socket.emit('socket_error', { message: 'Não autorizado.' });
          return;
        }
        socket.join(`order_${orderId}`);
        return;
      }

      const orderId = typeof payload?.orderId === 'string' ? payload.orderId.trim() : '';
      const checkoutToken =
        typeof payload?.checkoutToken === 'string' ? payload.checkoutToken.trim() : '';

      if (!orderId) {
        socket.emit('socket_error', { message: 'Pedido inválido.' });
        return;
      }

      if (user || (checkoutToken && isValidCheckoutToken(orderId, checkoutToken))) {
        socket.join(`order_${orderId}`);
        return;
      }

      socket.emit('socket_error', { message: 'Não autorizado.' });
    });

    socket.on('join_chat', (sessionKey: unknown) => {
      const user = socket.data.user as SocketUser | undefined;
      if (!user) {
        socket.emit('socket_error', { message: 'Não autorizado.' });
        return;
      }
      if (typeof sessionKey !== 'string' || sessionKey.trim().length === 0) {
        return;
      }
      const cleanKey = sessionKey.trim();
      socket.join(`chat_${cleanKey}`);
      console.log(`[Socket.io] 🎧 Painel escutando o chat do número: ${cleanKey}`);
    });

    socket.on('join_room', (room: unknown) => {
      if (room !== 'loja_fisica') {
        socket.emit('socket_error', { message: 'Sala não autorizada.' });
        return;
      }

      const user = socket.data.user as SocketUser | undefined;
      const isAuthorizedOperator = user?.role === 'ADMIN' || user?.role === 'OPERADOR';
      const isDevFallback = env.NODE_ENV !== 'production' && !env.PRINT_BOT_TOKEN;

      if (socket.data.isPrintBot === true || isAuthorizedOperator || isDevFallback) {
        socket.join(room);
        console.log(`🏢 Cliente ${socket.id} entrou na sala: ${room}`);
        return;
      }

      socket.emit('socket_error', { message: 'Não autorizado.' });
    });

    socket.on('leave_chat', (sessionKey: unknown) => {
      if (typeof sessionKey !== 'string' || sessionKey.trim().length === 0) {
        return;
      }
      socket.leave(`chat_${sessionKey.trim()}`);
    });

    socket.on('join_chat_list', () => {
      const user = socket.data.user as SocketUser | undefined;
      if (!user) {
        socket.emit('socket_error', { message: 'Não autorizado.' });
        return;
      }
      socket.join('all_chats');
    });

    socket.on('disconnect', () => {
      console.log(`[Socket.io] 🔴 Cliente desconectado: ${socket.id}`);
    });
  });
}
