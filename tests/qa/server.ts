import './environment.js';

const { app } = await import('../../src/app.js');
const { setupSocket } = await import('../../src/shared/socket/socket.js');
setupSocket(app.server, {
  verifyJwtToken: (token) =>
    app.jwt.verify<{ sub: string; role: 'ADMIN' | 'OPERADOR' | 'VISUALIZADOR' }>(token),
});
await app.listen({ port: 3334, host: '127.0.0.1' });
console.log('QA API: http://localhost:3334 — banco e Redis exclusivos de teste.');
