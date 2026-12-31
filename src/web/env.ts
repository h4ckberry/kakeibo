import { z } from 'zod';

const webEnvSchema = z.object({
  PORT: z.coerce.number().int().positive().default(8080),
  USER_CONFIGS_PARAMETER: z.string().min(1),
  USER_CONFIGS_VERSION: z.string().min(1),
  RUN_HISTORY_BUCKET: z.string().min(1),
  /** LIFF ID the page initializes with, e.g. 2013162255-Zp0TSiv3 */
  LIFF_ID: z.string().regex(/^\d+-\w+$/, 'LIFF_ID must look like 1234-abcd'),
  /** Comma-separated LINE MINI App channel IDs whose ID tokens are accepted */
  LINE_LOGIN_CHANNEL_IDS: z
    .string()
    .min(1)
    .transform((value) =>
      value
        .split(',')
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    )
    .pipe(z.array(z.string().regex(/^\d+$/)).min(1)),
  /** Shared secret for internal read-only API; disabled when unset */
  INTERNAL_API_TOKEN: z.string().min(1).optional(),
});

export type WebEnv = z.infer<typeof webEnvSchema>;

export function loadWebEnv(source = process.env): WebEnv {
  return webEnvSchema.parse(source);
}
