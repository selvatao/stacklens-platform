import { Router, Request, Response } from 'express';
import { authService } from '../services/auth-service.js';
import { verifyToken, requireAdmin } from '../middleware/auth.js';

const router = Router();

// ==================== SESSION MANAGEMENT ====================

/**
 * GET /api/auth/sessions
 * Get all active sessions for the authenticated user
 */
router.get('/sessions', verifyToken, async (req: Request, res: Response) => {
    try {
        if (!req.user) {
            res.status(401).json({ error: 'Authentication required' });
            return;
        }

        const sessions = await authService.getUserSessions(req.user.id);

        // Don't expose full session tokens
        const safeSessions = sessions.map(session => ({
            id: session.id,
            deviceInfo: session.deviceInfo,
            browserInfo: session.browserInfo,
            ipAddress: session.ipAddress,
            location: session.location,
            createdAt: session.createdAt,
            lastActive: session.lastActive,
            expiresAt: session.expiresAt,
            isActive: session.isActive,
            isCurrent: session.id === req.user?.sessionId,
        }));

        res.json({ sessions: safeSessions });
    } catch (error) {
        console.error('Get sessions error:', error);
        res.status(500).json({ error: 'Failed to retrieve sessions' });
    }
});

/**
 * DELETE /api/auth/sessions/:id
 * Revoke a specific session
 */
router.delete('/sessions/:id', verifyToken, async (req: Request, res: Response) => {
    try {
        if (!req.user) {
            res.status(401).json({ error: 'Authentication required' });
            return;
        }

        const sessionId = parseInt(req.params.id);

        // Verify the session belongs to the user
        const sessions = await authService.getUserSessions(req.user.id);
        const sessionExists = sessions.some(s => s.id === sessionId);

        if (!sessionExists) {
            res.status(404).json({ error: 'Session not found' });
            return;
        }

        const success = await authService.revokeSession(sessionId);

        if (success) {
            res.json({ message: 'Session revoked successfully' });
        } else {
            res.status(500).json({ error: 'Failed to revoke session' });
        }
    } catch (error) {
        console.error('Revoke session error:', error);
        res.status(500).json({ error: 'Failed to revoke session' });
    }
});

/**
 * DELETE /api/auth/sessions
 * Revoke all sessions except the current one
 */
router.delete('/sessions', verifyToken, async (req: Request, res: Response) => {
    try {
        if (!req.user) {
            res.status(401).json({ error: 'Authentication required' });
            return;
        }

        // Get all sessions
        const sessions = await authService.getUserSessions(req.user.id);

        // Revoke all except current
        for (const session of sessions) {
            if (session.id !== req.user.sessionId) {
                await authService.revokeSession(session.id);
            }
        }

        res.json({ message: 'All other sessions revoked successfully' });
    } catch (error) {
        console.error('Revoke all sessions error:', error);
        res.status(500).json({ error: 'Failed to revoke sessions' });
    }
});

// ==================== PASSWORD RESET ====================

/**
 * POST /api/auth/forgot-password
 * Request a password reset token
 */
router.post('/forgot-password', async (req: Request, res: Response) => {
    try {
        const { email } = req.body;

        if (!email) {
            res.status(400).json({ error: 'Email is required' });
            return;
        }

        const result = await authService.createPasswordResetToken(email);

        if (!result) {
            // Don't reveal if email exists or not for security
            res.json({ message: 'If the email exists, a password reset link has been sent' });
            return;
        }

        // TODO: Send email with reset token. Until then the token is only shown in development:
        // a token in the logs or the response would let anyone who reads them reset the password.
        const dev = process.env.NODE_ENV === 'development';
        if (dev) console.log(`Password reset token for user ${result.userId}: ${result.token}`);

        res.json({
            // The same message whether or not the email exists, so it can't be used to find accounts.
            message: 'If the email exists, a password reset link has been sent',
            token: dev ? result.token : undefined
        });
    } catch (error) {
        console.error('Forgot password error:', error);
        res.status(500).json({ error: 'Failed to process password reset request' });
    }
});

/**
 * POST /api/auth/reset-password
 * Reset password using token
 */
router.post('/reset-password', async (req: Request, res: Response) => {
    try {
        const { token, newPassword } = req.body;

        if (!token || !newPassword) {
            res.status(400).json({ error: 'Token and new password are required' });
            return;
        }

        if (newPassword.length < 8) {
            res.status(400).json({ error: 'Password must be at least 8 characters long' });
            return;
        }

        const success = await authService.resetPassword(token, newPassword);

        if (success) {
            res.json({ message: 'Password reset successfully. Please login with your new password.' });
        } else {
            res.status(400).json({ error: 'Invalid or expired reset token' });
        }
    } catch (error) {
        console.error('Reset password error:', error);
        res.status(500).json({ error: 'Failed to reset password' });
    }
});

// ==================== ROLE MANAGEMENT ====================

/**
 * POST /api/users/:id/roles
 * Assign a role to a user (admin only)
 */
router.post('/users/:id/roles', verifyToken, requireAdmin, async (req: Request, res: Response) => {
    try {
        if (!req.user) {
            res.status(401).json({ error: 'Authentication required' });
            return;
        }

        const userId = parseInt(req.params.id);
        const { roleId } = req.body;

        if (!roleId) {
            res.status(400).json({ error: 'Role ID is required' });
            return;
        }

        const success = await authService.assignRole(userId, roleId, req.user.id);

        if (success) {
            res.json({ message: 'Role assigned successfully' });
        } else {
            res.status(500).json({ error: 'Failed to assign role' });
        }
    } catch (error) {
        console.error('Assign role error:', error);
        res.status(500).json({ error: 'Failed to assign role' });
    }
});

/**
 * DELETE /api/users/:id/roles/:roleId
 * Remove a role from a user (admin only)
 */
router.delete('/users/:id/roles/:roleId', verifyToken, requireAdmin, async (req: Request, res: Response) => {
    try {
        const userId = parseInt(req.params.id);
        const roleId = parseInt(req.params.roleId);

        const success = await authService.removeRole(userId, roleId);

        if (success) {
            res.json({ message: 'Role removed successfully' });
        } else {
            res.status(500).json({ error: 'Failed to remove role' });
        }
    } catch (error) {
        console.error('Remove role error:', error);
        res.status(500).json({ error: 'Failed to remove role' });
    }
});

/**
 * GET /api/users/:id/roles
 * Get all roles for a user
 */
router.get('/users/:id/roles', verifyToken, async (req: Request, res: Response) => {
    try {
        if (!req.user) {
            res.status(401).json({ error: 'Authentication required' });
            return;
        }

        const userId = parseInt(req.params.id);

        // Users can only view their own roles unless they're admin
        if (userId !== req.user.id && req.user.role !== 'admin' && req.user.role !== 'super_admin') {
            res.status(403).json({ error: 'Access denied' });
            return;
        }

        const roles = await authService.getUserRoles(userId);
        res.json({ roles });
    } catch (error) {
        console.error('Get user roles error:', error);
        res.status(500).json({ error: 'Failed to retrieve user roles' });
    }
});

/**
 * GET /api/users/me/permissions
 * Get current user's permissions
 */
router.get('/users/me/permissions', verifyToken, async (req: Request, res: Response) => {
    try {
        if (!req.user) {
            res.status(401).json({ error: 'Authentication required' });
            return;
        }

        const roles = await authService.getUserRoles(req.user.id);

        // Aggregate all permissions from all roles
        const allPermissions = new Set<string>();
        for (const role of roles) {
            const permissions = role.permissions as string[] | { [key: string]: boolean };

            if (Array.isArray(permissions)) {
                permissions.forEach(p => allPermissions.add(p));
            } else if (typeof permissions === 'object') {
                Object.entries(permissions).forEach(([key, value]) => {
                    if (value === true) {
                        allPermissions.add(key);
                    }
                });
            }
        }

        res.json({
            permissions: Array.from(allPermissions),
            roles: roles.map(r => ({
                id: r.roleId,
                name: r.roleName,
                description: r.roleDescription
            }))
        });
    } catch (error) {
        console.error('Get permissions error:', error);
        res.status(500).json({ error: 'Failed to retrieve permissions' });
    }
});

export default router;
