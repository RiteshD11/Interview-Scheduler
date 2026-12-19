import { Router } from 'express';
import { getHealth } from '../controllers/health.controller.js';

export const healthRouter = Router();

/**
 * @openapi
 * /api/health:
 *   get:
 *     summary: Health check
 *     description: Verifies that the backend API process is running.
 *     tags:
 *       - System
 *     responses:
 *       200:
 *         description: Backend service is healthy
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: ok
 *                 service:
 *                   type: string
 *                   example: interview-scheduler-backend
 *                 timestamp:
 *                   type: string
 *                   format: date-time
 */
healthRouter.get('/', getHealth);
