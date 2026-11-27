import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { INestApplication, RequestMethod, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { ProblemFilter } from './common/problem.filter';
import { AppConfig } from './config/config';

/** Where the exported web app lives; the API serves it so every node and the cloud ship the same UI. */
export const defaultWebDir = () => resolve(__dirname, '../../web/out');

/** Builds the app with the same pipes and filters for production and tests. */
export async function createApp(config: AppConfig, opts: { quiet?: boolean } = {}): Promise<INestApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(config), {
    logger: opts.quiet ? ['error'] : ['error', 'warn', 'log'],
  });
  // The node protocol is versioned on its own path (spec section 13).
  app.setGlobalPrefix('api/v1', { exclude: [{ path: 'sync/v1/{*path}', method: RequestMethod.ALL }] });
  // Push batches can be up to 500 events (spec 11.4: 5 MB).
  app.useBodyParser('json', { limit: '5mb' });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.useGlobalFilters(new ProblemFilter());

  // Development only: the Next.js dev server runs on another origin.
  const origins = (process.env.CORS_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (origins.length) app.enableCors({ origin: origins, allowedHeaders: ['authorization', 'content-type', 'if-match', 'x-branch-id'] });

  const webDir = process.env.WEB_DIR ?? defaultWebDir();
  if (existsSync(webDir)) {
    app.useStaticAssets(webDir, { extensions: ['html'], index: 'index.html', maxAge: 0 });
    // Hashed build assets never change, so browsers may keep them.
    app.useStaticAssets(resolve(webDir, '_next'), { prefix: '/_next', maxAge: '365d', immutable: true });
  }
  app.enableShutdownHooks();
  return app;
}
