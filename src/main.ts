import { NestFactory } from '@nestjs/core';
import { Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppModule } from './app.module';
import * as bodyParser from 'body-parser';
import helmet from 'helmet';
import { recordRequestArrival } from './telemetry/telemetry';

async function bootstrap() {
  const logger = new Logger('Bootstrap');
  const app = await NestFactory.create(AppModule.register());
  app.getHttpServer().prependListener('request', recordRequestArrival);
  const configService = app.get(ConfigService);
  app.enableShutdownHooks();

  // Security: warn if auth is disabled
  const authEnabled = configService.get('AUTH_ENABLED') === 'true';
  if (!authEnabled) {
    logger.warn(
      'Authentication is DISABLED. All endpoints are publicly accessible. ' +
        'Set AUTH_ENABLED=true for production deployments.',
    );
  }

  const corsOrigin = configService.get('CORS_ORIGIN', 'http://localhost:5173');

  // Security headers
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          'frame-ancestors': ["'self'", corsOrigin],
        },
      },
    }),
  );

  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));

  app.enableCors({
    origin: corsOrigin,
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
    credentials: true,
  });

  const bodyLimit = configService.get('BODY_LIMIT', '50mb');
  app.use(bodyParser.json({ limit: bodyLimit }));
  app.use(bodyParser.urlencoded({ limit: bodyLimit, extended: true }));

  await app.listen(
    configService.get('PORT', 3000),
    configService.get<string | undefined>('HOST'),
  );
}
bootstrap().catch((error: unknown) => {
  Logger.error(error, 'Bootstrap');
  process.exitCode = 1;
});
