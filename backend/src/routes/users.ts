import { Router, Request, Response } from 'express';
import { body, validationResult } from 'express-validator';
import { pool } from '../database/connection';
import { authMiddleware } from '../middleware/auth';

const router = Router();

// PUT /api/users/language - Update user language preference
router.put('/language',
  authMiddleware,
  [
    body('languageCode')
      .isIn(['de', 'en'])
      .withMessage('Language code must be either de or en'),
  ],
  async (req: Request, res: Response): Promise<void> => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        res.status(400).json({ errors: errors.array() });
        return;
      }

      const userId = (req as any).user?.id;
      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const { languageCode } = req.body;

      // Update language_code in users table
      await pool.query(
        'UPDATE users SET language_code = $1 WHERE id = $2',
        [languageCode, userId]
      );

      console.log(`✅ Updated language for user ${userId} to: ${languageCode}`);

      res.json({
        success: true,
        languageCode,
        message: 'Language preference updated successfully'
      });
    } catch (error) {
      console.error('Error updating user language:', error);
      res.status(500).json({ error: 'Failed to update language preference' });
    }
  }
);

export default router;