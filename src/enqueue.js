import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';

const sqs = new SQSClient({});

function uuidv4() {
  // RFC4122 v4 (simple, not crypto-strong but adequate for correlation id)
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export const handler = async (event) => {
  try {
    const startedAt = Date.now();
    const correlationId = uuidv4();
    const hdrs = event?.headers || {};
    const contentType = hdrs['content-type'] || hdrs['Content-Type'] || '';
    console.log('[enqueue] start', { correlationId, hasEvent: !!event, contentType });

    const isJson = event?.headers?.['content-type']?.includes('application/json') || event?.headers?.['Content-Type']?.includes('application/json');
    const body = isJson && typeof event?.body === 'string' ? JSON.parse(event.body) : (event?.body || {});
    console.log('[enqueue] parsed body', { correlationId, keys: Object.keys(body || {}) });

    const { searchQuery, postalCode, baseUrl = 'https://endless.samsung.com.br/login-user', callbackUrl } = body || {};
    if (!searchQuery || !callbackUrl) {
      console.warn('[enqueue] missing required fields', { correlationId, hasSearchQuery: !!searchQuery, hasCallbackUrl: !!callbackUrl });
      return {
        statusCode: 400,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ error: 'Missing required fields: searchQuery and callbackUrl', correlationId }),
      };
    }

    const id = uuidv4();
    const messageBody = JSON.stringify({ id, payload: { searchQuery, postalCode, baseUrl, callbackUrl } });
    console.log('[enqueue] message prepared', { correlationId, id, postalCode, baseUrlMasked: baseUrl ? baseUrl.split('?')[0] : undefined });

    const QueueUrl = process.env.QUEUE_URL;
    if (!QueueUrl) {
      console.error('[enqueue] QUEUE_URL not configured', { correlationId });
      return {
        statusCode: 500,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ error: 'QUEUE_URL not configured', correlationId }),
      };
    }

    console.log('[enqueue] sending to SQS', { correlationId, queueHost: (() => { try { return new URL(QueueUrl).host; } catch { return 'unknown'; } })() });
    const sqsResp = await sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: messageBody }));
    console.log('[enqueue] sent to SQS', { correlationId, messageId: sqsResp?.MessageId, requestId: sqsResp?.$metadata?.requestId, tookMs: Date.now() - startedAt });

    return {
      statusCode: 202,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, status: 'queued', correlationId }),
    };
  } catch (err) {
    console.error('[enqueue] error', { message: err?.message, stack: err?.stack });
    return {
      statusCode: 500,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ error: err?.message || String(err) }),
    };
  }
};
