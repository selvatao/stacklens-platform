import { Router, Request, Response } from 'express';
import { slackService } from '../services/slack-integration.js';
import { verifyToken, requireAdmin } from '../middleware/auth.js';

const router = Router();

// Admins only: these settings decide where the server sends messages (any web address saved here is called by
// the server) and incident alerts use an admin's connection.
router.use(verifyToken, requireAdmin);

// ==================== SLACK CONFIGURATION ====================

/**
 * POST /api/slack/config
 * Save or update Slack configuration for the authenticated user
 */
router.post('/config', verifyToken, async (req: Request, res: Response) => {
    try {
        if (!req.user) {
            res.status(401).json({ error: 'Authentication required' });
            return;
        }

        const { webhookUrl, botToken, workspaceId, defaultChannel, isActive } = req.body;

        const existingConfig = await slackService.getConfig(req.user.id);

        if (!webhookUrl && !botToken && !existingConfig) {
            res.status(400).json({ error: 'At least one of webhookUrl or botToken is required (or must already exist)' });
            return;
        }

        await slackService.saveConfig({
            userId: req.user.id,
            webhookUrl: webhookUrl || "",
            botToken: botToken || "",
            workspaceId,
            defaultChannel,
            isActive: isActive !== undefined ? isActive : true,
        });

        res.json({ message: 'Slack configuration saved successfully' });
    } catch (error) {
        console.error('Save Slack config error:', error);
        res.status(500).json({ error: 'Failed to save Slack configuration' });
    }
});

/**
 * GET /api/slack/config
 * Get Slack configuration for the authenticated user
 */
router.get('/config', verifyToken, async (req: Request, res: Response) => {
    try {
        if (!req.user) {
            res.status(401).json({ error: 'Authentication required' });
            return;
        }

        const config = await slackService.getConfig(req.user.id);

        if (!config) {
            res.status(404).json({ error: 'No Slack configuration found' });
            return;
        }

        // Don't expose sensitive tokens fully, or at all for GET
        const safeConfig = {
            id: config.id,
            userId: config.userId,
            slackWebhookUrl: config.slackWebhookUrl ? '••••••••' : null,
            slackBotToken: config.slackBotToken ? '••••••••' : null,
            slackWorkspaceId: config.slackWorkspaceId,
            defaultChannel: config.defaultChannel,
            isActive: config.isActive,
            updatedAt: config.updatedAt,
        };

        res.json({ config: safeConfig });
    } catch (error) {
        console.error('Get Slack config error:', error);
        res.status(500).json({ error: 'Failed to retrieve Slack configuration' });
    }
});

/**
 * DELETE /api/slack/config
 * Delete Slack configuration for the authenticated user
 */
router.delete('/config', verifyToken, async (req: Request, res: Response) => {
    try {
        if (!req.user) {
            res.status(401).json({ error: 'Authentication required' });
            return;
        }

        await slackService.deleteConfig(req.user.id);
        res.json({ message: 'Slack configuration deleted successfully' });
    } catch (error) {
        console.error('Delete Slack config error:', error);
        res.status(500).json({ error: 'Failed to delete Slack configuration' });
    }
});

// ==================== SLACK MESSAGING ====================

/**
 * POST /api/slack/test-message
 * Send a test message to Slack
 */
router.post('/test-message', verifyToken, async (req: Request, res: Response) => {
    try {
        if (!req.user) {
            res.status(401).json({ error: 'Authentication required' });
            return;
        }

        const success = await slackService.postMessage({
            channel: req.body.channel || "",
            text: "Hello from StackLens! This is a test message to verify your integration."
        }, req.user.id);

        if (success) {
            res.json({ message: 'Test message sent successfully' });
        } else {
            res.status(500).json({ error: 'Failed to send test message. Check your Slack configuration.' });
        }
    } catch (error) {
        console.error('Slack test message error:', error);
        res.status(500).json({ error: 'Failed to send test message' });
    }
});

/**
 * GET /api/slack/channel-history/:channelId
 * Fetch recent Slack channel messages for training/incident mining.
 */
router.get('/channel-history/:channelId', verifyToken, async (req: Request, res: Response) => {
    try {
        if (!req.user) {
            res.status(401).json({ error: 'Authentication required' });
            return;
        }

        const limit = req.query.limit ? Number(req.query.limit) : 100;
        const messages = await slackService.fetchChannelHistory(req.params.channelId, limit, req.user.id);
        res.json({ messages });
    } catch (error: any) {
        console.error('Slack channel history error:', error);
        res.status(500).json({ error: error.message || 'Failed to fetch Slack channel history' });
    }
});

/**
 * GET /api/slack/status
 * Get Slack connection status
 */
router.get('/status', verifyToken, async (req: Request, res: Response) => {
    try {
        const userId = req.user?.id;
        const status = await slackService.getStatus(userId);
        res.json({
            success: true,
            ...status
        });
    } catch (error) {
        console.error('Slack status error:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to retrieve Slack status'
        });
    }
});

export default router;
