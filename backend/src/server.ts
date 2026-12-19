import { app } from './app.js';
import { assertRuntimeEnv, env } from './config/env.js';
import { prisma } from './config/prisma.js';

async function startServer(): Promise<void> {
  assertRuntimeEnv();

  await prisma.$connect();

  const server = app.listen(env.PORT, () => {
    console.log(`Backend listening on http://localhost:${env.PORT}`);
    console.log(`OpenAPI docs available at http://localhost:${env.PORT}/api/docs`);
  });

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`Received ${signal}. Shutting down gracefully...`);
    server.close(async () => {
      await prisma.$disconnect();
      process.exit(0);
    });
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

startServer().catch((err: unknown) => {
  console.error('Failed to start backend server:', err);
  process.exit(1);
});
