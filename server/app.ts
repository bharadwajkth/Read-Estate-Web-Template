import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import {
  checkLoginRateLimit,
  clearSessionCookie,
  createSessionToken,
  getSessionSecret,
  parseCookies,
  requireAuth,
  resetLoginRateLimit,
  SESSION_COOKIE_NAME,
  setSessionCookie,
  verifyPassword,
  verifySameOrigin,
  verifySessionToken,
  type AuthenticatedRequest,
} from './auth.js';
import { generatePropertyAdvisorReply } from './aiAdvisor.js';
import {
  createInquiry,
  createProperty,
  deleteProperty,
  DEMO_ADMIN_EMAIL,
  findAdminByEmail,
  getAgencySettings,
  getSecurityAuditReport,
  isDemoModeActive,
  listInquiries,
  listProperties,
  updateAdminPassword,
  updateAgencySettings,
  updateInquiry,
  updateProperty,
} from './store.js';
import {
  validateInquiryInput,
  validatePropertyInput,
} from '../src/lib/propertyUtils.js';
import type { InquiryStatus, PropertyInput } from '../src/types.js';

function isSafeImageUrl(url: unknown): boolean {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('/')) return !trimmed.startsWith('//');
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function createApiApp(): express.Express {
  const app = express();

  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  // Baseline security headers compatible with iframe preview and Vercel hosting
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
  });

  // Public health & agency settings
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/agency', (_req, res) => {
    res.json({
      agency: getAgencySettings(),
      demoMode: isDemoModeActive(),
    });
  });

  // Public properties catalog (or full catalog for signed-in admins)
  app.get('/api/properties', (req, res) => {
    const cookies = parseCookies(req.headers.cookie);
    const { secret } = getSessionSecret();
    const isAdmin = Boolean(verifySessionToken(cookies[SESSION_COOKIE_NAME], secret));
    const all = listProperties();

    if (isAdmin && req.query.includeAll === 'true') {
      res.json({ properties: all });
      return;
    }

    const publicList = all.filter(
      (p) => p.status === 'Available' || p.status === 'Under Offer'
    );
    res.json({ properties: publicList });
  });

  // Public lead / site visit submission
  app.post('/api/inquiries', (req, res) => {
    const validation = validateInquiryInput(req.body || {});
    if (!validation.valid) {
      res.status(400).json({ error: 'Invalid inquiry fields.', errors: validation.errors });
      return;
    }

    const inquiry = createInquiry(req.body);
    res.status(201).json({ inquiry });
  });

  // Public AI Property Advisor chatbot endpoint
  app.post('/api/ai/chat', async (req, res) => {
    const message =
      typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    if (!message || message.length > 600) {
      res.status(400).json({
        error: 'Please enter a property question between 1 and 600 characters.',
      });
      return;
    }

    const rawHistory = Array.isArray(req.body?.history) ? req.body.history : [];
    const history = rawHistory
      .filter(
        (item: unknown): item is { role: 'user' | 'assistant'; text: string } =>
          Boolean(item) &&
          typeof item === 'object' &&
          ((item as { role?: unknown }).role === 'user' ||
            (item as { role?: unknown }).role === 'assistant') &&
          typeof (item as { text?: unknown }).text === 'string'
      )
      .slice(-8);

    try {
      const result = await generatePropertyAdvisorReply({
        message,
        history,
        agency: getAgencySettings(),
        properties: listProperties(),
      });
      res.json(result);
    } catch (err) {
      const errorMessage =
        err instanceof Error
          ? err.message
          : 'Unable to generate property recommendation right now.';
      res.status(502).json({ error: errorMessage });
    }
  });

  // Auth endpoints
  app.get('/api/auth/me', (req, res) => {
    const cookies = parseCookies(req.headers.cookie);
    const { secret } = getSessionSecret();
    const user = verifySessionToken(cookies[SESSION_COOKIE_NAME], secret);
    res.json({
      authenticated: Boolean(user),
      user: user || null,
      demoMode: isDemoModeActive(),
      demoEmail: isDemoModeActive() ? DEMO_ADMIN_EMAIL : null,
    });
  });

  app.post('/api/auth/login', (req, res) => {
    if (!verifySameOrigin(req)) {
      res.status(403).json({ error: 'Cross-origin request rejected.' });
      return;
    }

    const clientIp = req.ip || 'local';
    const limit = checkLoginRateLimit(clientIp);
    if (!limit.allowed) {
      res.status(429).json({
        error: `Too many login attempts. Please wait ${limit.retryAfterSec} seconds.`,
      });
      return;
    }

    const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!email || !password) {
      res.status(400).json({ error: 'Email and password are required.' });
      return;
    }

    const admin = findAdminByEmail(email);
    if (!admin || !verifyPassword(password, admin.passwordHash)) {
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    resetLoginRateLimit(clientIp);
    const sessionUser = {
      id: admin.id,
      email: admin.email,
      name: admin.name,
      role: admin.role,
    };
    const { secret } = getSessionSecret();
    const token = createSessionToken(sessionUser, secret);
    setSessionCookie(req, res, token);

    res.json({
      user: sessionUser,
      demoMode: isDemoModeActive(),
    });
  });

  app.post('/api/auth/logout', (req, res) => {
    if (!verifySameOrigin(req)) {
      res.status(403).json({ error: 'Cross-origin request rejected.' });
      return;
    }
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  app.post('/api/auth/change-password', requireAuth, (req: AuthenticatedRequest, res) => {
    const currentPassword =
      typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
    const newPassword =
      typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';

    if (newPassword.length < 8) {
      res.status(400).json({ error: 'New password must be at least 8 characters.' });
      return;
    }

    const admin = findAdminByEmail(req.adminUser!.email);
    if (!admin || !verifyPassword(currentPassword, admin.passwordHash)) {
      res.status(401).json({ error: 'Current password is incorrect.' });
      return;
    }

    updateAdminPassword(admin.id, newPassword);
    res.json({ ok: true, demoMode: isDemoModeActive() });
  });

  // Protected property management routes
  app.post('/api/properties', requireAuth, (req, res) => {
    const payload = req.body as Partial<PropertyInput>;
    const validation = validatePropertyInput(payload);
    if (!validation.valid) {
      res.status(400).json({ error: 'Invalid property data.', errors: validation.errors });
      return;
    }
    if (payload.imageUrl !== undefined && !isSafeImageUrl(payload.imageUrl)) {
      res.status(400).json({ error: 'Invalid property image URL.' });
      return;
    }

    const created = createProperty(payload as PropertyInput);
    res.status(201).json({ property: created });
  });

  app.patch('/api/properties/:id', requireAuth, (req, res) => {
    if (req.body?.imageUrl !== undefined && !isSafeImageUrl(req.body.imageUrl)) {
      res.status(400).json({ error: 'Invalid property image URL.' });
      return;
    }
    const updated = updateProperty(req.params.id, req.body || {});
    if (!updated) {
      res.status(404).json({ error: 'Property not found.' });
      return;
    }
    res.json({ property: updated });
  });

  app.delete('/api/properties/:id', requireAuth, (req, res) => {
    const removed = deleteProperty(req.params.id);
    if (!removed) {
      res.status(404).json({ error: 'Property not found.' });
      return;
    }
    res.json({ ok: true });
  });

  // Protected inquiries management
  app.get('/api/inquiries', requireAuth, (_req, res) => {
    res.json({ inquiries: listInquiries() });
  });

  app.patch('/api/inquiries/:id', requireAuth, (req, res) => {
    const allowedStatuses: InquiryStatus[] = [
      'New',
      'Contacted',
      'Site Visit Scheduled',
      'Closed',
    ];
    const status = req.body?.status as InquiryStatus | undefined;
    if (status && !allowedStatuses.includes(status)) {
      res.status(400).json({ error: 'Invalid inquiry status.' });
      return;
    }

    const updated = updateInquiry(req.params.id, {
      status,
      internalNotes:
        typeof req.body?.internalNotes === 'string' ? req.body.internalNotes : undefined,
    });
    if (!updated) {
      res.status(404).json({ error: 'Inquiry not found.' });
      return;
    }
    res.json({ inquiry: updated });
  });

  // Protected white-label template settings & security audit
  app.put('/api/agency', requireAuth, (req, res) => {
    const agency = updateAgencySettings(req.body || {});
    res.json({ agency });
  });

  app.get('/api/security-audit', requireAuth, (_req, res) => {
    res.json({ report: getSecurityAuditReport() });
  });

  // Ensure unknown /api/* routes always return JSON
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // JSON error handler for API failures
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (!req.path.startsWith('/api')) {
      next(err);
      return;
    }
    const status =
      typeof (err as { status?: unknown })?.status === 'number'
        ? (err as { status: number }).status
        : 500;
    const message =
      status < 500 && err instanceof Error ? err.message : 'Internal server error.';
    res.status(status).json({ error: message });
  });

  return app;
}
