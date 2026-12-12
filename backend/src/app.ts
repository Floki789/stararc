import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import morgan from 'morgan';
import rateLimit from 'express-rate-limit';
import dotenv from 'dotenv';
import path from 'path';

// Load environment variables before importing services/routes
dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

import { createV1AuthRouter } from './routes/v1Auth';
import { createV1BillingRouter } from './routes/v1Billing';
import { createV1WebhooksRouter } from './routes/v1Webhooks';
import { createVaultRouter } from './routes/vault';
import { errorHandler } from './middleware/errorHandler';
import { notFound } from './middleware/notFound';
import { getAllowedOrigins } from './utils/allowedOrigins';
import { HeadlessAuthService } from './services/headlessAuthService';
import { HeadlessBillingService } from './services/headlessBillingService';
import { PlanJwtService } from './services/planJwtService';
import { VaultService } from './services/vaultService';
import { startVaultRetentionScheduler } from './services/vaultRetentionService';

export interface CreateAppOptions {
  authService?: HeadlessAuthService;
  billingService?: HeadlessBillingService;
  planJwtService?: PlanJwtService;
  vaultService?: VaultService;
  vaultPutRateLimitPerMinute?: number;
}

export function createApp(options: CreateAppOptions = {}): express.Express {
  const app = express();

  // Trust proxy for accurate client IP & HTTPS detection behind Heroku/reverse proxies
  app.set('trust proxy', 1);

  // Force HTTPS in production
  app.use((req, res, next) => {
    if (process.env.NODE_ENV !== 'production') {
      return next();
    }

    const isHttps = req.header('x-forwarded-proto') === 'https' || req.secure;
    if (!isHttps) {
      const httpsUrl = `https://${req.header('host')}${req.url}`;
      return res.redirect(301, httpsUrl);
    }

    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
    return next();
  });

  // Strict security headers for a pure JSON API
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'none'"],
          frameAncestors: ["'none'"],
        },
      },
      crossOriginEmbedderPolicy: false,
    })
  );

  // CORS restricted to configured Spaceship origins
  app.use(
    cors({
      origin: (origin, callback) => {
        // Allow server-to-server / curl / Stripe webhooks (no Origin header)
        if (!origin) {
          callback(null, true);
          return;
        }
        const allowed = getAllowedOrigins();
        if (allowed.includes(origin)) {
          callback(null, true);
          return;
        }
        callback(null, false);
      },
      methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'If-Match', 'If-None-Match'],
      exposedHeaders: ['ETag'],
      credentials: false,
      maxAge: 86400,
    })
  );

  app.use(compression());

  if (process.env.NODE_ENV !== 'test') {
    app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));
  }

  // Global API rate limiter (skipped in automated tests)
  if (process.env.NODE_ENV !== 'test') {
    const limiter = rateLimit({
      windowMs: 15 * 60 * 1000,
      max: process.env.NODE_ENV === 'production' ? 300 : 1000,
      message: {
        error: 'Too many requests from this IP, please try again later.',
        code: 'RATE_LIMITED',
      },
      standardHeaders: true,
      legacyHeaders: false,
      skip: (req) => req.path === '/v1/webhooks/stripe' || req.path === '/v1/health',
    });
    app.use(limiter);
  }

  // Stripe webhook requires raw body BEFORE express.json()
  app.use('/v1/webhooks/stripe', express.raw({ type: 'application/json', limit: '2mb' }));

  // Zero-Knowledge Cloud Vault API (uses its own 10 MB JSON body limit, mounted BEFORE global 1 MB parser)
  app.use(
    '/api/vault',
    createVaultRouter({
      ...(options.vaultService ? { vaultService: options.vaultService } : {}),
      ...(options.planJwtService ? { planJwtService: options.planJwtService } : {}),
      ...(typeof options.vaultPutRateLimitPerMinute === 'number'
        ? { putRateLimitPerMinute: options.vaultPutRateLimitPerMinute }
        : {}),
    })
  );

  // JSON body parser for all other endpoints
  app.use(
    express.json({
      limit: '1mb',
      strict: true,
    })
  );

  // Healthcheck endpoints
  const healthHandler = (_req: express.Request, res: express.Response) => {
    res.status(200).json({
      status: 'ok',
      service: 'stararc-auth-billing',
    });
  };
  app.get('/v1/health', healthHandler);
  app.get('/health', healthHandler);

  // Headless v1 API routes
  app.use(
    '/v1/auth',
    createV1AuthRouter({
      ...(options.authService ? { authService: options.authService } : {}),
      ...(options.planJwtService ? { planJwtService: options.planJwtService } : {}),
    })
  );
  app.use(
    '/v1/billing',
    createV1BillingRouter({
      ...(options.billingService ? { billingService: options.billingService } : {}),
      ...(options.planJwtService ? { planJwtService: options.planJwtService } : {}),
    })
  );
  app.use('/v1/webhooks', createV1WebhooksRouter(options.billingService));

  // 404 & global error handler
  app.use(notFound);
  app.use(errorHandler);

  return app;
}

const app = createApp();
const PORT = process.env.PORT || 3004;

process.on('SIGTERM', () => {
  console.log('SIGTERM received, shutting down gracefully');
  process.exit(0);
});

process.on('SIGINT', () => {
  console.log('SIGINT received, shutting down gracefully');
  process.exit(0);
});

if (process.env.NODE_ENV !== 'test') {
  if (
    process.env.NODE_ENV === 'production' ||
    process.env.ENABLE_VAULT_RETENTION_SWEEP === 'true'
  ) {
    startVaultRetentionScheduler();
  }
  app.listen(PORT, () => {
    console.log(`🚀 Headless StarArc Auth & Billing API running on port ${PORT}`);
    console.log(`📊 Environment: ${process.env.NODE_ENV || 'development'}`);
  });
}

export default app;
