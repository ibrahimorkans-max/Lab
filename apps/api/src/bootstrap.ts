import { INestApplication, RequestMethod, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { ProblemFilter } from './common/problem.filter';
import { AppConfig } from './config/config';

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
  app.enableShutdownHooks();
  return app;
}
