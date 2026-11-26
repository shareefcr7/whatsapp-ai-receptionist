// Backend-only Anthropic Claude diagnostic. Never prints the key.
//   npm run ai:check            free: config + key + model access (GET /v1/models/<model>)
//   npm run ai:check -- --paid  also sends ONE tiny request with no customer data
import Anthropic from '@anthropic-ai/sdk';
import { env } from '../../config/env.ts';
import { AppError } from '../../types/errors.ts';
import { anthropicError } from './anthropic.ts';
import { aiService } from './index.ts';

const fail = (msg: string) => {
  console.error(`FAIL: ${msg}`);
  process.exit(1);
};

const key = env.ANTHROPIC_API_KEY;
const model = env.ANTHROPIC_MODEL;
if (!key) fail('ANTHROPIC_API_KEY is not set in backend/.env.');
console.log(`Provider: anthropic. Key: present (${key!.length} chars). Model: ${model}`);

try {
  await new Anthropic({ apiKey: key!, baseURL: 'https://api.anthropic.com', timeout: 15_000, maxRetries: 0, logLevel: 'off' }).models.retrieve(model);
} catch (err) {
  fail(anthropicError(err).message);
}
console.log('OK: key accepted and model is available (free check).');

if (process.argv.includes('--paid')) {
  try {
    const reply = await aiService.generateReply({
      conversationId: 'diagnostic',
      businessKnowledge: 'business_name: Diagnostic Test Clinic\nworking_hours: Mon-Fri 9:00-17:00',
      history: [{ role: 'customer', content: 'What are your opening hours?' }],
    });
    console.log(`OK: paid request succeeded. Model ${reply.model}, ${reply.inputTokens} in / ${reply.outputTokens} out tokens.`);
    console.log(`Reply: ${reply.text}`);
  } catch (err) {
    fail(err instanceof AppError ? `${err.code}: ${err.message}` : 'Unexpected error.');
  }
}
