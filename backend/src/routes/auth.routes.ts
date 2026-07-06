import { Router } from 'express';
import { authenticate } from '../middleware/authenticate';
import { validate } from '../middleware/validate';
import { authLimiter, refreshLimiter } from '../middleware/rateLimiter';
import { loginSchema, changePasswordSchema, updateMeSchema, avatarUploadUrlSchema, setAvatarSchema } from '../validators/auth.schema';
import * as authHandler from '../handlers/auth.handler';
import * as ssoHandler from '../handlers/sso.handler';

const router = Router();

router.post('/login', authLimiter, validate(loginSchema), authHandler.loginHandler);

// ── SSO (PR2): OIDC authorization-code flow. Public — these ARE the login.
// Same rate-limit class as password login (they hit the DB + the IdP).
// start/callback are top-level browser navigations, hence GET + redirects.
router.get('/sso/discover', authLimiter, ssoHandler.discoverHandler);
router.get('/sso/:providerId/start', authLimiter, ssoHandler.startHandler);
router.get('/sso/callback', authLimiter, ssoHandler.callbackHandler);
router.post('/refresh', refreshLimiter, authHandler.refreshHandler);
router.post('/logout', authenticate, authHandler.logoutHandler);
router.get('/me', authenticate, authHandler.meHandler);
// PATCH /auth/me — narrow self-update path. Admins still have the broader
// PUT /users/:id route for managing other people's profiles.
router.patch('/me', authenticate, validate(updateMeSchema), authHandler.updateMeHandler);
router.put('/change-password', authLimiter, authenticate, validate(changePasswordSchema), authHandler.changePasswordHandler);
// Self-service avatar: presigned-PUT upload-url → confirm → (optional) remove.
router.post('/me/avatar/upload-url', authenticate, validate(avatarUploadUrlSchema), authHandler.avatarUploadUrlHandler);
router.put('/me/avatar', authenticate, validate(setAvatarSchema), authHandler.setAvatarHandler);
router.delete('/me/avatar', authenticate, authHandler.removeAvatarHandler);

export default router;
