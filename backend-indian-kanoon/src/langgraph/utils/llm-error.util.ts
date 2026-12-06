/**
 * Utility to identify, categorize, and format LLM / Gemini & Indian Kanoon API errors.
 * Separates client-facing professional messages from backend admin diagnostics.
 */
export interface FormattedLlmError {
  isQuotaError: boolean;
  userMessage: string;
  adminMessage: string;
  rawMessage: string;
}

export function formatLlmError(err: any): FormattedLlmError {
  const rawMessage = typeof err?.message === 'string' ? err.message : String(err || 'Unknown error');
  const lower = rawMessage.toLowerCase();

  if (lower.includes('searxng')) {
    return {
      isQuotaError: false,
      userMessage: 'Rocky Legal official portal search is temporarily unavailable. Please try again shortly.',
      adminMessage: `SearXNG error: ${rawMessage}`,
      rawMessage,
    };
  }

  if (lower.includes('indian kanoon') && (lower.includes('402') || lower.includes('balance'))) {
    return {
      isQuotaError: true,
      userMessage: 'Rocky Legal search service is temporarily unavailable due to capacity limits. Please try again later.',
      adminMessage: `Indian Kanoon API balance exhausted: ${rawMessage}`,
      rawMessage,
    };
  }

  if (lower.includes('indian kanoon') && (lower.includes('403') || lower.includes('authentication'))) {
    return {
      isQuotaError: false,
      userMessage: 'Rocky Legal search service is temporarily undergoing maintenance. Please try again shortly.',
      adminMessage: `Indian Kanoon API authentication error: ${rawMessage}`,
      rawMessage,
    };
  }

  if (
    lower.includes('prepayment credits are depleted') ||
    lower.includes('billing#prepay') ||
    lower.includes('manage your project and billing')
  ) {
    return {
      isQuotaError: true,
      userMessage: 'Rocky Legal AI service is temporarily unavailable due to high volume. Please try again in a moment.',
      adminMessage:
        'AI Service Quota Exceeded: Your Google Gemini API prepayment credits are depleted. Please replenish credits or update GEMINI_KEY in backend-indian-kanoon/.env.',
      rawMessage,
    };
  }

  if (
    lower.includes('resource_exhausted') ||
    lower.includes('429') ||
    lower.includes('too many requests') ||
    lower.includes('quota exceeded') ||
    lower.includes('rate limit')
  ) {
    return {
      isQuotaError: true,
      userMessage: 'Rocky Legal AI is currently experiencing heavy traffic. Please wait a moment before sending another message.',
      adminMessage:
        'AI Service Rate Limit: Gemini API request quota has been exceeded for this project. Please wait a moment and retry.',
      rawMessage,
    };
  }

  if (
    lower.includes('api key not valid') ||
    lower.includes('invalid api key') ||
    lower.includes('api_key_invalid')
  ) {
    return {
      isQuotaError: false,
      userMessage: 'Rocky Legal AI service is temporarily undergoing maintenance. Please try again shortly.',
      adminMessage:
        'AI Service Authentication Failed: Invalid or expired Gemini API key. Please verify GEMINI_KEY in backend-indian-kanoon/.env.',
      rawMessage,
    };
  }

  if (lower.includes('overloaded') || lower.includes('503') || lower.includes('unavailable')) {
    return {
      isQuotaError: false,
      userMessage: 'Rocky Legal AI is temporarily busy. Please retry your question in a few moments.',
      adminMessage:
        'AI Service Temporarily Overloaded: The Gemini AI model is experiencing high demand. Please try again in a few moments.',
      rawMessage,
    };
  }

  return {
    isQuotaError: false,
    userMessage: 'Unable to process your request at this time. Please try again shortly.',
    adminMessage: rawMessage,
    rawMessage,
  };
}
