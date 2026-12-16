/* global Buffer, __dirname */
require('dotenv').config();

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const express = require('express');
const admin = require('firebase-admin');
const nodemailer = require('nodemailer');

const app = express();
const port = Number(process.env.PORT ?? 3001);
const usersFile = process.env.AUTH_STORE_PATH ?? path.join(__dirname, 'data', 'users.json');
const remindersFile = process.env.REMINDER_STORE_PATH ?? path.join(__dirname, 'data', 'reminders.json');
const firebaseProjectId = process.env.FIREBASE_PROJECT_ID;
const sessionLifetimeMs = 7 * 24 * 60 * 60 * 1000;
const scrypt = promisify(crypto.scrypt);
const users = new Map();
const reminders = new Map();
const sessions = new Map();
const smsAttempts = new Map();
const aiDraftAttempts = new Map();
const emailOtpChallenges = new Map();
const emailOtpSendAttempts = new Map();
const emailOtpHashKey = crypto.randomBytes(32);
const emailOtpLifetimeMs = 10 * 60 * 1000;
const emailOtpCooldownMs = 60 * 1000;
const emailOtpSendWindowMs = 15 * 60 * 1000;
const emailOtpMaxSends = 5;
const emailOtpMaxAttempts = 5;
const smtpHost = process.env.SMTP_HOST?.trim();
const smtpPort = Number(process.env.SMTP_PORT ?? 587);
const smtpUser = process.env.SMTP_USER?.trim();
const smtpPassword = process.env.SMTP_PASSWORD;
const smtpFrom = process.env.SMTP_FROM?.trim();
const smtpSecureSetting = process.env.SMTP_SECURE?.toLowerCase();
const smtpSecure = smtpSecureSetting === 'true' || (!smtpSecureSetting && smtpPort === 465);
const smtpConfigured =
  Boolean(smtpHost && smtpFrom) &&
  Number.isInteger(smtpPort) &&
  smtpPort > 0 &&
  smtpPort <= 65535 &&
  (!smtpSecureSetting || ['true', 'false'].includes(smtpSecureSetting)) &&
  Boolean(smtpUser) === Boolean(smtpPassword);
const emailTransport = smtpConfigured
  ? nodemailer.createTransport({
      host: smtpHost,
      port: smtpPort,
      secure: smtpSecure,
      ...(smtpUser && smtpPassword ? { auth: { user: smtpUser, pass: smtpPassword } } : {}),
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 10_000,
    })
  : null;
const configuredOrigins = process.env.CORS_ORIGINS
  ? new Set(process.env.CORS_ORIGINS.split(',').map((origin) => origin.trim()).filter(Boolean))
  : null;
const firebaseApp = firebaseProjectId
  ? admin.initializeApp(
      {
        credential: admin.credential.applicationDefault(),
        projectId: firebaseProjectId,
      },
      'hisabkitab-phone-auth',
    )
  : null;
const firebaseAuth = firebaseApp ? admin.auth(firebaseApp) : null;

const reminderKey = (userId, customerId) => `${userId}:${customerId}`;
const persistReminders = () => {
  const directory = path.dirname(remindersFile);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporaryFile = `${remindersFile}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryFile, JSON.stringify([...reminders.values()]), { mode: 0o600 });
  fs.renameSync(temporaryFile, remindersFile);
};

if (fs.existsSync(usersFile)) {
  const savedUsers = JSON.parse(fs.readFileSync(usersFile, 'utf8'));
  if (!Array.isArray(savedUsers)) {
    throw new Error('The authentication store must contain a JSON array.');
  }
  for (const user of savedUsers) {
    const isPhoneUser = user?.authProvider === 'firebase-phone';
    const validEmailUser =
      typeof user?.email === 'string' &&
      ((typeof user.salt === 'string' && typeof user.passwordHash === 'string') ||
        user.authProvider === 'email-otp');
    const validPhoneUser = isPhoneUser && typeof user.phone === 'string';
    if (typeof user?.id !== 'string' || (!validEmailUser && !validPhoneUser)) {
      throw new Error('The authentication store contains an invalid user record.');
    }
    users.set(isPhoneUser ? `firebase:${user.id}` : user.email, user);
  }
}

if (fs.existsSync(remindersFile)) {
  const savedReminders = JSON.parse(fs.readFileSync(remindersFile, 'utf8'));
  if (!Array.isArray(savedReminders)) {
    throw new Error('The reminder store must contain a JSON array.');
  }
  let recoveredInterruptedSend = false;
  for (const reminder of savedReminders) {
    if (
      typeof reminder?.userId !== 'string' ||
      typeof reminder?.customerId !== 'string' ||
      typeof reminder?.reminderAt !== 'string'
    ) {
      throw new Error('The reminder store contains an invalid reminder record.');
    }
    if (reminder.status === 'sending') {
      reminder.status = 'failed';
      reminder.error = 'The server restarted during delivery. Check provider status before retrying.';
      recoveredInterruptedSend = true;
    }
    reminders.set(reminderKey(reminder.userId, reminder.customerId), reminder);
  }
  if (recoveredInterruptedSend) persistReminders();
}

app.disable('x-powered-by');
app.use((request, response, next) => {
  const origin = request.get('origin');
  if (!origin) {
    next();
    return;
  }
  const localDevelopmentOrigin = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
  if (!configuredOrigins?.has(origin) && (configuredOrigins || !localDevelopmentOrigin)) {
    response.status(403).json({ error: 'This app origin is not allowed to use the API.' });
    return;
  }
  response.set('Access-Control-Allow-Origin', origin);
  response.set('Vary', 'Origin');
  response.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  response.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (request.method === 'OPTIONS') {
    response.status(204).end();
    return;
  }
  next();
});
app.use(express.json({ limit: '8kb' }));

const authAttempts = new Map();
const limitAuthAttempts = (request, response, next) => {
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  for (const [ip, attempt] of authAttempts) {
    if (now - attempt.startedAt >= windowMs) authAttempts.delete(ip);
  }
  const attempt = authAttempts.get(request.ip);
  if (attempt && now - attempt.startedAt < windowMs && attempt.count >= 10) {
    response.status(429).json({ error: 'Too many attempts. Please wait and try again.' });
    return;
  }
  if (!attempt || now - attempt.startedAt >= windowMs) {
    authAttempts.set(request.ip, { startedAt: now, count: 1 });
  } else {
    attempt.count += 1;
  }
  next();
};

const normalizeEmail = (value) =>
  typeof value === 'string' ? value.trim().toLowerCase() : '';
const isValidEmailAddress = (email) =>
  email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
const digestEmailOtp = (email, code) =>
  crypto.createHmac('sha256', emailOtpHashKey).update(`${email}:${code}`).digest();

const publicUser = (user) => ({
  id: user.id,
  ...(user.displayName ? { displayName: user.displayName } : {}),
  ...(user.email ? { email: user.email } : {}),
  ...(user.phone ? { phone: user.phone } : {}),
});

const persistUsers = () => {
  const directory = path.dirname(usersFile);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporaryFile = `${usersFile}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryFile, JSON.stringify([...users.values()]), { mode: 0o600 });
  fs.renameSync(temporaryFile, usersFile);
};

const createSession = (user) => {
  const now = Date.now();
  for (const [token, session] of sessions) {
    if (session.expiresAt <= now) sessions.delete(token);
  }
  const token = crypto.randomBytes(32).toString('base64url');
  sessions.set(token, { userId: user.id, expiresAt: now + sessionLifetimeMs });
  return token;
};

const requireAuth = (request, response, next) => {
  const authorization = request.get('authorization') ?? '';
  const match = /^Bearer ([A-Za-z0-9_-]{40,})$/.exec(authorization);
  const session = match ? sessions.get(match[1]) : undefined;
  if (!session || session.expiresAt <= Date.now()) {
    if (match) sessions.delete(match[1]);
    response.status(401).json({ error: 'Please sign in again.' });
    return;
  }
  const user = [...users.values()].find((item) => item.id === session.userId);
  if (!user) {
    sessions.delete(match[1]);
    response.status(401).json({ error: 'Please sign in again.' });
    return;
  }
  request.auth = { token: match[1], user };
  next();
};

const normalizeMsg91Mobile = (phone) => {
  const trimmed = phone.trim();
  let digits = trimmed.replace(/\D/g, '');
  if (digits.length === 10) digits = `91${digits}`;
  else if (digits.length === 11 && digits.startsWith('0')) digits = `91${digits.slice(1)}`;
  else if (!trimmed.startsWith('+') && !(digits.length === 12 && digits.startsWith('91'))) {
    return null;
  }
  return digits.length >= 8 && digits.length <= 15 ? digits : null;
};

const limitSmsNotifications = (request, response, next) => {
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  for (const [userId, attempt] of smsAttempts) {
    if (now - attempt.startedAt >= windowMs) smsAttempts.delete(userId);
  }
  const userId = request.auth.user.id;
  const attempt = smsAttempts.get(userId);
  if (attempt && now - attempt.startedAt < windowMs && attempt.count >= 30) {
    response.status(429).json({ error: 'SMS limit reached. Wait a little before sending more customer updates.' });
    return;
  }
  if (!attempt || now - attempt.startedAt >= windowMs) {
    smsAttempts.set(userId, { startedAt: now, count: 1 });
  } else {
    attempt.count += 1;
  }
  next();
};

const limitAiDraftRequests = (request, response, next) => {
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  for (const [userId, attempt] of aiDraftAttempts) {
    if (now - attempt.startedAt >= windowMs) aiDraftAttempts.delete(userId);
  }
  const userId = request.auth.user.id;
  const attempt = aiDraftAttempts.get(userId);
  if (attempt && now - attempt.startedAt < windowMs && attempt.count >= 5) {
    response.status(429).json({ error: 'AI draft limit reached. Try again in 15 minutes.' });
    return;
  }
  if (!attempt || now - attempt.startedAt >= windowMs) {
    aiDraftAttempts.set(userId, { startedAt: now, count: 1 });
  } else {
    attempt.count += 1;
  }
  next();
};

const isValidReminderDate = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
};

const parseReminderPayload = (body) => {
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  const mobile = typeof body?.phone === 'string' ? normalizeMsg91Mobile(body.phone) : null;
  const amount = Number(body?.amount);
  const dueDate = typeof body?.dueDate === 'string' ? body.dueDate : '';
  const channel = body?.channel;
  const language = body?.language;
  const message = typeof body?.message === 'string' ? body.message.trim() : '';
  const validDate = !dueDate || isValidReminderDate(dueDate);
  if (
    !name ||
    name.length > 120 ||
    !mobile ||
    !Number.isFinite(amount) ||
    amount <= 0 ||
    amount > 1_000_000_000 ||
    !validDate ||
    !['whatsapp', 'sms'].includes(channel) ||
    !['en', 'hi'].includes(language) ||
    !message ||
    message.length > 1000
  ) {
    return { error: 'Provide a valid customer, amount, due date, channel, language, and reminder message.' };
  }
  if (channel === 'whatsapp' && body?.whatsappOptIn !== true) {
    return { error: 'A verified customer opt-in is required before sending WhatsApp reminders.' };
  }
  return {
    value: {
      name,
      mobile,
      amount: Math.round(amount),
      dueDate: dueDate || new Date().toISOString().slice(0, 10),
      channel,
      language,
      message,
      whatsappOptIn: body.whatsappOptIn === true,
    },
  };
};

const sendReminderWithProvider = async (reminder) => {
  if (reminder.channel === 'sms') {
    const templateId = reminder.language === 'hi'
      ? process.env.MSG91_REMINDER_TEMPLATE_HI
      : process.env.MSG91_REMINDER_TEMPLATE_EN;
    if (!process.env.MSG91_AUTH_KEY || !templateId) {
      throw new Error(`SMS reminders are not configured for ${reminder.language === 'hi' ? 'Hindi' : 'English'}.`);
    }
    let response;
    try {
      response = await fetch('https://control.msg91.com/api/v5/flow', {
        method: 'POST',
        headers: {
          authkey: process.env.MSG91_AUTH_KEY,
          accept: 'application/json',
          'content-type': 'application/json',
        },
        signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({
          template_id: templateId,
          short_url: '0',
          realTimeResponse: '1',
          recipients: [{
            mobiles: reminder.mobile,
            VAR1: reminder.name,
            VAR2: String(reminder.amount),
            VAR3: reminder.dueDate,
            VAR4: reminder.message,
          }],
        }),
      });
    } catch {
      throw new Error('Could not reach MSG91 to send the reminder.');
    }
    let result;
    try {
      result = await response.json();
    } catch {
      throw new Error('MSG91 returned an unreadable response; the reminder was not confirmed.');
    }
    if (!response.ok || result?.type !== 'success') {
      throw new Error('MSG91 did not accept the reminder. Check the API key, approved template, and customer number.');
    }
    return { providerMessageId: typeof result.request_id === 'string' ? result.request_id : undefined };
  }

  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const graphVersion = process.env.WHATSAPP_GRAPH_API_VERSION;
  const templateName = reminder.language === 'hi'
    ? process.env.WHATSAPP_TEMPLATE_HI
    : process.env.WHATSAPP_TEMPLATE_EN;
  const templateLanguage = reminder.language === 'hi'
    ? (process.env.WHATSAPP_LANGUAGE_HI ?? 'hi')
    : (process.env.WHATSAPP_LANGUAGE_EN ?? 'en_US');
  if (!accessToken || !phoneNumberId || !templateName || !/^v\d+\.\d+$/.test(graphVersion ?? '')) {
    throw new Error(`WhatsApp Cloud API is not configured for ${reminder.language === 'hi' ? 'Hindi' : 'English'}.`);
  }
  let response;
  try {
    response = await fetch(`https://graph.facebook.com/${graphVersion}/${phoneNumberId}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: reminder.mobile,
        type: 'template',
        template: {
          name: templateName,
          language: { code: templateLanguage },
          components: [{
            type: 'body',
            parameters: [
              reminder.name,
              String(reminder.amount),
              reminder.dueDate,
              reminder.message,
            ].map((text) => ({ type: 'text', text })),
          }],
        },
      }),
    });
  } catch {
    throw new Error('Could not reach the WhatsApp Cloud API to send the reminder.');
  }
  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error('WhatsApp returned an unreadable response; the reminder was not confirmed.');
  }
  const providerMessageId = result?.messages?.[0]?.id;
  if (!response.ok || typeof providerMessageId !== 'string') {
    throw new Error('WhatsApp did not accept the reminder. Check the approved template, opt-in, and customer number.');
  }
  return { providerMessageId };
};

app.get('/health', (_request, response) => {
  response.json({ status: 'ok' });
});

app.get('/', (_request, response) => {
  response.json({
    service: 'PaisaReminder API',
    status: 'ok',
    health: '/health',
  });
});

app.post('/api/ai/reminder-draft', requireAuth, limitAiDraftRequests, async (request, response) => {
  const body = request.body;
  const allowedFields = new Set(['language', 'tone']);
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).some((key) => !allowedFields.has(key)) ||
    !['en', 'hi'].includes(body.language) ||
    !['polite', 'friendly', 'firm'].includes(body.tone)
  ) {
    response.status(400).json({ error: 'Choose a supported reminder language and tone.' });
    return;
  }
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    response.status(503).json({ error: 'AI reminder drafting is not configured on the server yet.' });
    return;
  }

  const language = body.language === 'hi' ? 'Hindi in Devanagari script' : 'English';
  const tone = {
    polite: 'warm and polite',
    friendly: 'friendly and conversational',
    firm: 'clear and direct, but respectful',
  }[body.tone];
  const systemInstruction = [
    `Write one concise payment reminder in ${language}.`,
    `Use a ${tone} tone without pressure, shaming, or threats.`,
    'Include these exact literal placeholders: {name}, {amount}, and {dueDate}.',
    'Do not invent, replace, or add any customer details, amounts, dates, or claims.',
    'Return only the message text, with no quotation marks, labels, or markdown.',
  ].join(' ');

  let upstreamResponse;
  try {
    upstreamResponse = await fetch(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        signal: AbortSignal.timeout(12_000),
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemInstruction }] },
          contents: [{ role: 'user', parts: [{ text: `Language: ${body.language}; tone: ${body.tone}.` }] }],
          generationConfig: { candidateCount: 1, maxOutputTokens: 120, temperature: 0.5 },
        }),
      },
    );
  } catch (error) {
    console.error('Gemini reminder draft request failed:', error?.name ?? 'network error');
    response.status(502).json({ error: 'The AI service could not be reached. Please try again.' });
    return;
  }

  let result;
  try {
    result = await upstreamResponse.json();
  } catch {
    console.error('Gemini returned an unreadable reminder draft response.');
    response.status(502).json({ error: 'The AI service returned an unreadable response. Please try again.' });
    return;
  }
  if (!upstreamResponse.ok) {
    console.error('Gemini reminder draft request was rejected with status:', upstreamResponse.status);
    response.status(upstreamResponse.status === 429 ? 503 : 502).json({
      error: upstreamResponse.status === 429
        ? 'The AI service is busy. Please try again later.'
        : 'The AI service could not create a draft. Check the server AI configuration.',
    });
    return;
  }

  const draft = result?.candidates?.[0]?.content?.parts
    ?.map((part) => (typeof part?.text === 'string' ? part.text : ''))
    .join('')
    .trim();
  if (
    typeof draft !== 'string' ||
    draft.length > 500 ||
    !['{name}', '{amount}', '{dueDate}'].every((placeholder) => draft.includes(placeholder))
  ) {
    console.error('Gemini returned a reminder draft with an invalid shape.');
    response.status(502).json({ error: 'The AI returned an invalid draft. Please try again.' });
    return;
  }

  response.json({ draft });
});

app.post('/api/auth/register', limitAuthAttempts, async (request, response) => {
  const email = normalizeEmail(request.body?.email);
  const password = typeof request.body?.password === 'string' ? request.body.password : '';
  if (
    !isValidEmailAddress(email) ||
    Buffer.byteLength(password, 'utf8') < 10 ||
    Buffer.byteLength(password, 'utf8') > 128
  ) {
    response.status(400).json({
      error: 'Enter a valid email and a password between 10 and 128 bytes.',
    });
    return;
  }
  if (users.has(email)) {
    response.status(409).json({ error: 'An account with this email already exists. Sign in instead.' });
    return;
  }

  try {
    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = (await scrypt(password, salt, 64)).toString('hex');
    if (users.has(email)) {
      response.status(409).json({ error: 'An account with this email already exists. Sign in instead.' });
      return;
    }
    const user = { id: crypto.randomUUID(), email, salt, passwordHash };
    users.set(email, user);
    try {
      persistUsers();
    } catch (error) {
      users.delete(email);
      throw error;
    }
    response.status(201).json({ token: createSession(user), user: publicUser(user) });
  } catch (error) {
    console.error('Account registration failed:', error);
    response.status(500).json({ error: 'Could not create your account. Please try again.' });
  }
});

app.post('/api/auth/login', limitAuthAttempts, async (request, response) => {
  const email = normalizeEmail(request.body?.email);
  const password = typeof request.body?.password === 'string' ? request.body.password : '';
  if (!email || Buffer.byteLength(password, 'utf8') > 128) {
    response.status(401).json({ error: 'Email or password is incorrect.' });
    return;
  }

  try {
    const user = users.get(email);
    const hasPasswordCredentials =
      typeof user?.salt === 'string' && typeof user.passwordHash === 'string';
    const salt = hasPasswordCredentials ? user.salt : 'hisabkitab-invalid-user';
    const expectedHash = hasPasswordCredentials
      ? Buffer.from(user.passwordHash, 'hex')
      : Buffer.alloc(64);
    const actualHash = await scrypt(password, salt, 64);
    if (
      !hasPasswordCredentials ||
      expectedHash.length !== actualHash.length ||
      !crypto.timingSafeEqual(expectedHash, actualHash)
    ) {
      response.status(401).json({ error: 'Email or password is incorrect.' });
      return;
    }
    response.json({ token: createSession(user), user: publicUser(user) });
  } catch (error) {
    console.error('Account sign-in failed:', error);
    response.status(500).json({ error: 'Could not sign in. Please try again.' });
  }
});

app.post('/api/auth/email-otp/request', limitAuthAttempts, async (request, response) => {
  const email = normalizeEmail(request.body?.email);
  if (!isValidEmailAddress(email)) {
    response.status(400).json({ error: 'Enter a valid email address.' });
    return;
  }
  if (!emailTransport || !smtpFrom) {
    response.status(503).json({
      error: 'Email sign-in is not configured. Set the SMTP settings on the server and try again.',
    });
    return;
  }

  const now = Date.now();
  for (const [challengeEmail, challenge] of emailOtpChallenges) {
    if (challenge.expiresAt <= now) emailOtpChallenges.delete(challengeEmail);
  }
  for (const [attemptEmail, attempt] of emailOtpSendAttempts) {
    const timestamps = attempt.timestamps.filter((timestamp) => now - timestamp < emailOtpSendWindowMs);
    if (timestamps.length === 0) emailOtpSendAttempts.delete(attemptEmail);
    else emailOtpSendAttempts.set(attemptEmail, { ...attempt, timestamps });
  }

  const previousAttempt = emailOtpSendAttempts.get(email) ?? { lastSentAt: 0, timestamps: [] };
  if (now - previousAttempt.lastSentAt < emailOtpCooldownMs) {
    response.status(429).json({ error: 'Wait a minute before requesting another email code.' });
    return;
  }
  if (previousAttempt.timestamps.length >= emailOtpMaxSends) {
    response.status(429).json({ error: 'Too many email codes requested. Try again in 15 minutes.' });
    return;
  }

  emailOtpSendAttempts.set(email, {
    lastSentAt: now,
    timestamps: [...previousAttempt.timestamps, now],
  });
  const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
  try {
    await emailTransport.sendMail({
      from: smtpFrom,
      to: email,
      subject: 'Your PaisaReminder sign-in code',
      text: `Your PaisaReminder sign-in code is ${code}. It expires in 10 minutes.`,
    });
  } catch (error) {
    console.error('Email OTP delivery failed:', error?.code ?? 'SMTP error');
    response.status(502).json({ error: 'Could not deliver the sign-in code. Check the SMTP settings and try again.' });
    return;
  }

  emailOtpChallenges.set(email, {
    digest: digestEmailOtp(email, code),
    expiresAt: now + emailOtpLifetimeMs,
    attempts: 0,
  });
  response.json({ message: 'If the email address is valid, a sign-in code has been sent.' });
});

app.post('/api/auth/email-otp/verify', limitAuthAttempts, (request, response) => {
  const email = normalizeEmail(request.body?.email);
  const code = typeof request.body?.code === 'string' ? request.body.code.trim() : '';
  if (!isValidEmailAddress(email) || !/^\d{6}$/.test(code)) {
    response.status(400).json({ error: 'Enter a valid email address and 6-digit code.' });
    return;
  }

  const challenge = emailOtpChallenges.get(email);
  if (!challenge || challenge.expiresAt <= Date.now()) {
    if (challenge) emailOtpChallenges.delete(email);
    response.status(401).json({ error: 'The code is invalid or expired. Request a new one.' });
    return;
  }

  const submittedDigest = digestEmailOtp(email, code);
  challenge.attempts += 1;
  if (!crypto.timingSafeEqual(challenge.digest, submittedDigest)) {
    if (challenge.attempts >= emailOtpMaxAttempts) emailOtpChallenges.delete(email);
    response.status(401).json({ error: 'The code is invalid or expired. Request a new one.' });
    return;
  }
  emailOtpChallenges.delete(email);

  let user = users.get(email);
  if (!user) {
    user = { id: crypto.randomUUID(), email, authProvider: 'email-otp' };
    users.set(email, user);
    try {
      persistUsers();
    } catch (error) {
      users.delete(email);
      console.error('Could not save email OTP account:', error);
      response.status(500).json({ error: 'Could not create your account. Please try again.' });
      return;
    }
  }

  response.json({ token: createSession(user), user: publicUser(user) });
});

app.post('/api/auth/firebase', limitAuthAttempts, async (request, response) => {
  const idToken = typeof request.body?.idToken === 'string' ? request.body.idToken : '';
  if (!idToken || idToken.length > 8192) {
    response.status(400).json({ error: 'A valid Firebase sign-in token is required.' });
    return;
  }
  if (!firebaseAuth) {
    response.status(503).json({
      error: 'Phone sign-in is not configured on the server. Set FIREBASE_PROJECT_ID and server credentials, then restart it.',
    });
    return;
  }

  let decodedToken;
  try {
    decodedToken = await firebaseAuth.verifyIdToken(idToken, true);
  } catch (error) {
    console.error('Firebase phone token verification failed:', error);
    if (typeof error?.code === 'string' && error.code.startsWith('auth/')) {
      response.status(401).json({ error: 'Phone sign-in token is invalid or expired. Please verify your number again.' });
      return;
    }
    response.status(503).json({ error: 'Firebase could not verify the phone sign-in. Check the server credentials and try again.' });
    return;
  }

  if (
    decodedToken.firebase?.sign_in_provider !== 'phone' ||
    typeof decodedToken.phone_number !== 'string'
  ) {
    response.status(401).json({ error: 'A verified phone sign-in is required.' });
    return;
  }

  const userKey = `firebase:${decodedToken.uid}`;
  const existingUser = users.get(userKey);
  const user = existingUser
    ? { ...existingUser, phone: decodedToken.phone_number }
    : {
        id: decodedToken.uid,
        phone: decodedToken.phone_number,
        authProvider: 'firebase-phone',
      };
  users.set(userKey, user);
  try {
    persistUsers();
  } catch (error) {
    if (existingUser) users.set(userKey, existingUser);
    else users.delete(userKey);
    console.error('Could not save Firebase phone account:', error);
    response.status(500).json({ error: 'Could not save your phone account. Please try again.' });
    return;
  }
  response.json({ token: createSession(user), user: publicUser(user) });
});

app.get('/api/auth/me', requireAuth, (request, response) => {
  response.json({ user: publicUser(request.auth.user) });
});

app.patch('/api/auth/profile', requireAuth, (request, response) => {
  const displayName =
    typeof request.body?.displayName === 'string' ? request.body.displayName.trim() : '';
  if (!displayName || displayName.length > 80) {
    response.status(400).json({ error: 'Enter a profile name between 1 and 80 characters.' });
    return;
  }

  const user = request.auth.user;
  const previousDisplayName = user.displayName;
  user.displayName = displayName;
  try {
    persistUsers();
  } catch (error) {
    if (previousDisplayName === undefined) delete user.displayName;
    else user.displayName = previousDisplayName;
    console.error('Could not save account profile:', error);
    response.status(500).json({ error: 'Could not save your profile. Please try again.' });
    return;
  }

  response.json({ user: publicUser(user) });
});

app.post('/api/auth/logout', requireAuth, (request, response) => {
  sessions.delete(request.auth.token);
  response.status(204).end();
});

app.get('/api/reminders', requireAuth, (request, response) => {
  const accountReminders = [...reminders.values()]
    .filter((reminder) => reminder.userId === request.auth.user.id)
    .map((reminder) => ({
      customerId: reminder.customerId,
      channel: reminder.channel,
      reminderAt: reminder.reminderAt,
      status: reminder.status,
      lastAttemptAt: reminder.lastAttemptAt,
      error: reminder.error,
    }));
  response.json({ reminders: accountReminders });
});

app.put('/api/reminders/:customerId', requireAuth, (request, response) => {
  const customerId = request.params.customerId;
  const parsed = parseReminderPayload(request.body);
  const reminderAtValue = request.body?.reminderAt;
  const reminderAt = typeof reminderAtValue === 'string' ? new Date(reminderAtValue) : null;
  if (
    !customerId ||
    customerId.length > 120 ||
    parsed.error ||
    !request.body?.dueDate ||
    !reminderAt ||
    Number.isNaN(reminderAt.getTime())
  ) {
    response.status(400).json({
      error: parsed.error ?? 'Provide a customer ID, due date, and valid reminder time.',
    });
    return;
  }
  const key = reminderKey(request.auth.user.id, customerId);
  const previous = reminders.get(key);
  if (previous?.status === 'sending') {
    response.status(409).json({ error: 'This reminder is already being sent. Try again after the send finishes.' });
    return;
  }
  const accountReminderCount = [...reminders.values()]
    .filter((reminder) => reminder.userId === request.auth.user.id).length;
  if (!previous && accountReminderCount >= 500) {
    response.status(429).json({ error: 'This account has reached the 500 scheduled-reminder limit.' });
    return;
  }
  const record = {
    ...parsed.value,
    userId: request.auth.user.id,
    customerId,
    reminderAt: reminderAt.toISOString(),
    status: 'scheduled',
    attempts: 0,
    createdAt: previous?.createdAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  reminders.set(key, record);
  try {
    persistReminders();
  } catch (error) {
    if (previous) reminders.set(key, previous);
    else reminders.delete(key);
    console.error('Could not persist a scheduled reminder:', error);
    response.status(500).json({ error: 'Could not save the scheduled reminder.' });
    return;
  }
  response.status(previous ? 200 : 201).json({ status: 'scheduled' });
});

app.delete('/api/reminders/:customerId', requireAuth, (request, response) => {
  const key = reminderKey(request.auth.user.id, request.params.customerId);
  const previous = reminders.get(key);
  if (!previous) {
    response.status(204).end();
    return;
  }
  if (previous.status === 'sending') {
    response.status(409).json({ error: 'This reminder is already being sent and cannot be cancelled now.' });
    return;
  }
  reminders.delete(key);
  try {
    persistReminders();
  } catch (error) {
    reminders.set(key, previous);
    console.error('Could not cancel a scheduled reminder:', error);
    response.status(500).json({ error: 'Could not cancel the scheduled reminder.' });
    return;
  }
  response.status(204).end();
});

app.post('/api/reminders/:customerId/send', requireAuth, limitSmsNotifications, async (request, response) => {
  const parsed = parseReminderPayload(request.body);
  if (!request.params.customerId || request.params.customerId.length > 120 || parsed.error) {
    response.status(400).json({ error: parsed.error ?? 'Provide a valid customer ID.' });
    return;
  }
  const key = reminderKey(request.auth.user.id, request.params.customerId);
  const existing = reminders.get(key);
  if (existing?.status === 'sending') {
    response.status(409).json({ error: 'A reminder for this customer is already being sent.' });
    return;
  }
  const cancelScheduledDuplicate = existing?.status === 'scheduled' && existing.channel === parsed.value.channel;
  if (cancelScheduledDuplicate) {
    existing.status = 'sending';
    existing.lastAttemptAt = new Date().toISOString();
    try {
      persistReminders();
    } catch (error) {
      existing.status = 'scheduled';
      console.error('Could not reserve a scheduled reminder for manual sending:', error);
      response.status(500).json({ error: 'Could not safely start the manual reminder.' });
      return;
    }
  }
  try {
    const { providerMessageId } = await sendReminderWithProvider(parsed.value);
    if (cancelScheduledDuplicate && existing) {
      Object.assign(existing, parsed.value, {
        status: 'accepted',
        providerMessageId,
        acceptedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      delete existing.error;
      delete existing.lastManualError;
      try {
        persistReminders();
      } catch (error) {
        console.error('Provider accepted a reminder, but its final status could not be persisted:', error);
      }
    }
    response.json({ accepted: true, providerMessageId });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'The provider could not accept this reminder.';
    if (cancelScheduledDuplicate && existing) {
      existing.status = 'scheduled';
      existing.lastManualError = message;
      try {
        persistReminders();
      } catch (persistError) {
        console.error('Could not restore a scheduled reminder after manual send failed:', persistError);
      }
    }
    response.status(message.includes('not configured') ? 503 : 502).json({ error: message });
  }
});

app.post('/api/notifications/ledger-entry', requireAuth, limitSmsNotifications, async (request, response) => {
  const { phone, entryType, amount, balance } = request.body ?? {};
  const mobile = typeof phone === 'string' ? normalizeMsg91Mobile(phone) : null;
  if (
    !mobile ||
    !['charge', 'payment'].includes(entryType) ||
    !Number.isFinite(amount) ||
    amount <= 0 ||
    amount > 1_000_000_000 ||
    !Number.isFinite(balance) ||
    balance < 0 ||
    balance > 1_000_000_000
  ) {
    response.status(400).json({ error: 'Provide a valid customer phone number and ledger entry.' });
    return;
  }
  if (!process.env.MSG91_AUTH_KEY || !process.env.MSG91_TEMPLATE_ID) {
    response.status(503).json({
      error: 'Customer SMS is not configured. Set MSG91_AUTH_KEY and MSG91_TEMPLATE_ID on the server.',
    });
    return;
  }

  try {
    const providerResponse = await fetch('https://control.msg91.com/api/v5/flow', {
      method: 'POST',
      headers: {
        authkey: process.env.MSG91_AUTH_KEY,
        accept: 'application/json',
        'content-type': 'application/json',
      },
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({
        template_id: process.env.MSG91_TEMPLATE_ID,
        short_url: '0',
        realTimeResponse: '1',
        recipients: [
          {
            mobiles: mobile,
            VAR1: entryType === 'charge' ? 'Charge added' : 'Payment received',
            VAR2: String(Math.round(amount)),
            VAR3: String(Math.round(balance)),
          },
        ],
      }),
    });
    let providerResult;
    try {
      providerResult = await providerResponse.json();
    } catch {
      providerResult = null;
    }
    if (!providerResponse.ok || providerResult?.type !== 'success') {
      console.error('MSG91 rejected a customer SMS:', providerResponse.status);
      response.status(502).json({
        error: 'MSG91 did not accept the SMS. Check the API key, approved template, and customer phone number.',
      });
      return;
    }
    response.json({ accepted: true });
  } catch (error) {
    console.error('MSG91 customer SMS request failed:', error);
    response.status(502).json({ error: 'Could not reach MSG91 to send the customer update.' });
  }
});

let reminderSchedulerRunning = false;
const runReminderScheduler = async () => {
  if (reminderSchedulerRunning) return;
  reminderSchedulerRunning = true;
  try {
    const now = Date.now();
    const dueReminders = [...reminders.values()]
      .filter((reminder) => reminder.status === 'scheduled' && Date.parse(reminder.reminderAt) <= now)
      .sort((left, right) => Date.parse(left.reminderAt) - Date.parse(right.reminderAt));
    for (const reminder of dueReminders) {
      reminder.status = 'sending';
      reminder.lastAttemptAt = new Date().toISOString();
      reminder.attempts = (reminder.attempts ?? 0) + 1;
      try {
        persistReminders();
      } catch (error) {
        reminder.status = 'scheduled';
        console.error('Could not persist reminder delivery state:', error);
        continue;
      }

      try {
        const { providerMessageId } = await sendReminderWithProvider(reminder);
        reminder.status = 'accepted';
        reminder.providerMessageId = providerMessageId;
        reminder.acceptedAt = new Date().toISOString();
        delete reminder.error;
      } catch (error) {
        reminder.status = 'failed';
        reminder.error = error instanceof Error ? error.message : 'The provider could not accept this reminder.';
        console.error('Scheduled reminder was not accepted:', reminder.channel, reminder.error);
      }
      reminder.updatedAt = new Date().toISOString();
      try {
        persistReminders();
      } catch (error) {
        console.error('Could not persist reminder delivery result:', error);
      }
    }
  } finally {
    reminderSchedulerRunning = false;
  }
};

const reminderSchedulerEnabled = process.env.REMINDER_SCHEDULER_ENABLED !== 'false';
app.listen(port, '0.0.0.0', () => {
  console.log(`PaisaReminder API listening on port ${port}`);
  if (reminderSchedulerEnabled) {
    void runReminderScheduler();
    setInterval(() => void runReminderScheduler(), 30_000);
  }
});
