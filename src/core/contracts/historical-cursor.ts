import { z } from 'zod';

export const historicalCursor = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[!-~]+$/);
