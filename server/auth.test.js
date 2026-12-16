/* global __dirname */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'hisabkitab-auth-'));
const usersFile = path.join(temporaryDirectory, 'users.json');
const remindersFile = path.join(temporaryDirectory, 'reminders.json');
let server;
let baseUrl;
let smtpServer;
const smtpMessages = [];

before(async () => {
  smtpServer = net.createServer((socket) => {
    socket.setEncoding('utf8');
    socket.write('220 localhost ESMTP\r\n');
    let buffer = '';
    let receivingMessage = false;
    let message = '';
    socket.on('data', (chunk) => {
      buffer += chunk;
      let lineEnd = buffer.indexOf('\r\n');
      while (lineEnd >= 0) {
        const line = buffer.slice(0, lineEnd);
        buffer = buffer.slice(lineEnd + 2);
        if (receivingMessage) {
          if (line === '.') {
            receivingMessage = false;
            smtpMessages.push(message);
            message = '';
            socket.write('250 Message accepted\r\n');
          } else {
            message += `${line}\r\n`;
          }
        } else {
          const command = line.split(' ')[0].toUpperCase();
          if (command === 'EHLO') socket.write('250-localhost\r\n250 SIZE 35882577\r\n');
          else if (command === 'HELO') socket.write('250 localhost\r\n');
          else if (command === 'MAIL' || command === 'RCPT' || command === 'RSET' || command === 'NOOP') {
            socket.write('250 OK\r\n');
          } else if (command === 'DATA') {
            receivingMessage = true;
            socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
          } else if (command === 'QUIT') {
            socket.write('221 Bye\r\n');
            socket.end();
          } else {
            socket.write('500 Unsupported SMTP command\r\n');
          }
        }
        lineEnd = buffer.indexOf('\r\n');
      }
    });
  });
  const smtpPort = await new Promise((resolve, reject) => {
    smtpServer.once('error', reject);
    smtpServer.listen(0, '127.0.0.1', () => resolve(smtpServer.address().port));
  });

  const port = await new Promise((resolve, reject) => {
    const listener = net.createServer();
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', () => {
      const { port: availablePort } = listener.address();
      listener.close((error) => (error ? reject(error) : resolve(availablePort)));
    });
  });
  baseUrl = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [path.join(__dirname, 'index.js')], {
    env: {
      ...process.env,
      PORT: String(port),
      AUTH_STORE_PATH: usersFile,
      REMINDER_STORE_PATH: remindersFile,
      REMINDER_SCHEDULER_ENABLED: 'false',
      FIREBASE_PROJECT_ID: '',
      GOOGLE_APPLICATION_CREDENTIALS: '',
      MSG91_AUTH_KEY: '',
      MSG91_TEMPLATE_ID: '',
      MSG91_REMINDER_TEMPLATE_EN: '',
      MSG91_REMINDER_TEMPLATE_HI: '',
      WHATSAPP_ACCESS_TOKEN: '',
      WHATSAPP_PHONE_NUMBER_ID: '',
      WHATSAPP_GRAPH_API_VERSION: '',
      WHATSAPP_TEMPLATE_EN: '',
      WHATSAPP_TEMPLATE_HI: '',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(smtpPort),
      SMTP_SECURE: 'false',
      SMTP_USER: '',
      SMTP_PASSWORD: '',
      SMTP_FROM: 'HisabKitab <no-reply@example.test>',
      GEMINI_API_KEY: '',
    },
    stdio: 'ignore',
  });

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`API server exited with ${server.exitCode}`);
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error('API server did not start in time.');
});

after(async () => {
  if (server && server.exitCode === null) server.kill();
  if (smtpServer?.listening) await new Promise((resolve) => smtpServer.close(resolve));
  fs.rmSync(temporaryDirectory, { recursive: true, force: true });
});

test('registers accounts, rejects invalid credentials, and protects signed-in routes', async () => {
  const rootResponse = await fetch(baseUrl);
  assert.equal(rootResponse.status, 200);
  assert.deepEqual(await rootResponse.json(), {
    service: 'PaisaReminder API',
    status: 'ok',
    health: '/health',
  });

  const preflightResponse = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'http://localhost:8093',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization,content-type',
    },
  });
  assert.equal(preflightResponse.status, 204);
  assert.equal(preflightResponse.headers.get('access-control-allow-origin'), 'http://localhost:8093');
  const allowedMethods = preflightResponse.headers.get('access-control-allow-methods');
  for (const method of ['PUT', 'DELETE']) {
    const reminderPreflightResponse = await fetch(`${baseUrl}/api/reminders/customer-1`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:8093',
        'Access-Control-Request-Method': method,
        'Access-Control-Request-Headers': 'authorization,content-type',
      },
    });
    assert.equal(reminderPreflightResponse.status, 204);
    assert.match(allowedMethods, new RegExp(`\\b${method}\\b`));
  }

  const rejectedOriginResponse = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://untrusted.example',
      'Access-Control-Request-Method': 'POST',
    },
  });
  assert.equal(rejectedOriginResponse.status, 403);

  const registerResponse = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'Shop@Example.com', password: 'correct horse battery' }),
  });
  assert.equal(registerResponse.status, 201);
  const registered = await registerResponse.json();
  assert.match(registered.token, /^[A-Za-z0-9_-]{40,}$/);
  assert.equal(registered.user.email, 'shop@example.com');

  const unauthenticatedAiDraft = await fetch(`${baseUrl}/api/ai/reminder-draft`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ language: 'en', tone: 'polite' }),
  });
  assert.equal(unauthenticatedAiDraft.status, 401);

  const aiDraftWithCustomerData = await fetch(`${baseUrl}/api/ai/reminder-draft`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${registered.token}`,
    },
    body: JSON.stringify({
      language: 'en',
      tone: 'polite',
      customerName: 'Rohan',
    }),
  });
  assert.equal(aiDraftWithCustomerData.status, 400);

  const unconfiguredAiDraft = await fetch(`${baseUrl}/api/ai/reminder-draft`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${registered.token}`,
    },
    body: JSON.stringify({ language: 'hi', tone: 'polite' }),
  });
  assert.equal(unconfiguredAiDraft.status, 503);
  assert.match((await unconfiguredAiDraft.json()).error, /not configured/);

  const storedUsers = JSON.parse(fs.readFileSync(usersFile, 'utf8'));
  assert.equal(storedUsers.length, 1);
  assert.equal(storedUsers[0].password, undefined);
  assert.notEqual(storedUsers[0].passwordHash, 'correct horse battery');

  const duplicateResponse = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'shop@example.com', password: 'another strong password' }),
  });
  assert.equal(duplicateResponse.status, 409);

  const validLoginResponse = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'shop@example.com', password: 'correct horse battery' }),
  });
  assert.equal(validLoginResponse.status, 200);
  assert.equal((await validLoginResponse.json()).user.id, registered.user.id);

  const invalidLoginResponse = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'shop@example.com', password: 'wrong password' }),
  });
  assert.equal(invalidLoginResponse.status, 401);

  const removedInsightsResponse = await fetch(`${baseUrl}/api/insights`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ totalDue: 0, customersCount: 0, customersWithBalance: 0 }),
  });
  assert.equal(removedInsightsResponse.status, 404);

  const meResponse = await fetch(`${baseUrl}/api/auth/me`, {
    headers: { Authorization: `Bearer ${registered.token}` },
  });
  assert.equal(meResponse.status, 200);
  assert.deepEqual((await meResponse.json()).user, registered.user);

  const unauthenticatedProfileResponse = await fetch(`${baseUrl}/api/auth/profile`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ displayName: 'Shop owner' }),
  });
  assert.equal(unauthenticatedProfileResponse.status, 401);

  const invalidProfileResponse = await fetch(`${baseUrl}/api/auth/profile`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${registered.token}`,
    },
    body: JSON.stringify({ displayName: ' ' }),
  });
  assert.equal(invalidProfileResponse.status, 400);

  const updateProfileResponse = await fetch(`${baseUrl}/api/auth/profile`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${registered.token}`,
    },
    body: JSON.stringify({ displayName: 'Shop owner' }),
  });
  assert.equal(updateProfileResponse.status, 200);
  assert.equal((await updateProfileResponse.json()).user.displayName, 'Shop owner');
  assert.equal(JSON.parse(fs.readFileSync(usersFile, 'utf8'))[0].displayName, 'Shop owner');

  const firebaseAuthResponse = await fetch(`${baseUrl}/api/auth/firebase`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: 'firebase-id-token' }),
  });
  assert.equal(firebaseAuthResponse.status, 503);
  assert.match((await firebaseAuthResponse.json()).error, /Phone sign-in is not configured/);

  const emailOtpRequest = await fetch(`${baseUrl}/api/auth/email-otp/request`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'Otp@Example.com' }),
  });
  assert.equal(emailOtpRequest.status, 200);
  assert.deepEqual(await emailOtpRequest.json(), {
    message: 'If the email address is valid, a sign-in code has been sent.',
  });
  assert.equal(smtpMessages.length, 1);
  const emailedCode = smtpMessages[0].match(/sign-in code is (\d{6})/i)?.[1];
  assert.ok(emailedCode, 'SMTP message contains a 6-digit email code');

  const emailOtpCooldown = await fetch(`${baseUrl}/api/auth/email-otp/request`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'otp@example.com' }),
  });
  assert.equal(emailOtpCooldown.status, 429);

  const invalidEmailOtp = await fetch(`${baseUrl}/api/auth/email-otp/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'otp@example.com', code: '000000' }),
  });
  assert.equal(invalidEmailOtp.status, 401);

  const emailOtpVerification = await fetch(`${baseUrl}/api/auth/email-otp/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'otp@example.com', code: emailedCode }),
  });
  assert.equal(emailOtpVerification.status, 200);
  const emailOtpSession = await emailOtpVerification.json();
  assert.equal(emailOtpSession.user.email, 'otp@example.com');
  assert.match(emailOtpSession.token, /^[A-Za-z0-9_-]{40,}$/);
  const storedOtpUser = JSON.parse(fs.readFileSync(usersFile, 'utf8'))
    .find((user) => user.email === 'otp@example.com');
  assert.equal(storedOtpUser.authProvider, 'email-otp');
  assert.equal(storedOtpUser.passwordHash, undefined);

  const passwordForOtpOnlyAccount = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'otp@example.com', password: 'some password' }),
  });
  assert.equal(passwordForOtpOnlyAccount.status, 401);

  const unauthenticatedSmsResponse = await fetch(`${baseUrl}/api/notifications/ledger-entry`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '+919876543210', entryType: 'charge', amount: 100, balance: 100 }),
  });
  assert.equal(unauthenticatedSmsResponse.status, 401);

  const smsConfigurationResponse = await fetch(`${baseUrl}/api/notifications/ledger-entry`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${registered.token}`,
    },
    body: JSON.stringify({ phone: '+919876543210', entryType: 'charge', amount: 100, balance: 100 }),
  });
  assert.equal(smsConfigurationResponse.status, 503);
  assert.match((await smsConfigurationResponse.json()).error, /Customer SMS is not configured/);

  const unauthenticatedRemindersResponse = await fetch(`${baseUrl}/api/reminders`);
  assert.equal(unauthenticatedRemindersResponse.status, 401);

  const scheduleReminderResponse = await fetch(`${baseUrl}/api/reminders/customer-1`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${registered.token}`,
    },
    body: JSON.stringify({
      name: 'Rohan Kumar',
      phone: '+919876543210',
      amount: 1250,
      dueDate: '2099-12-31',
      reminderAt: '2099-12-31T03:30:00.000Z',
      channel: 'sms',
      language: 'en',
      message: 'Hi Rohan, your payment is due.',
    }),
  });
  assert.equal(scheduleReminderResponse.status, 201);
  assert.deepEqual(await scheduleReminderResponse.json(), { status: 'scheduled' });
  assert.equal(JSON.parse(fs.readFileSync(remindersFile, 'utf8')).length, 1);

  const scheduledRemindersResponse = await fetch(`${baseUrl}/api/reminders`, {
    headers: { Authorization: `Bearer ${registered.token}` },
  });
  assert.equal(scheduledRemindersResponse.status, 200);
  assert.deepEqual((await scheduledRemindersResponse.json()).reminders.map(({ customerId, status, channel }) => ({
    customerId,
    status,
    channel,
  })), [{ customerId: 'customer-1', status: 'scheduled', channel: 'sms' }]);

  const secondAccountReminders = await fetch(`${baseUrl}/api/reminders`, {
    headers: { Authorization: `Bearer ${emailOtpSession.token}` },
  });
  assert.deepEqual((await secondAccountReminders.json()).reminders, []);
  const crossAccountDelete = await fetch(`${baseUrl}/api/reminders/customer-1`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${emailOtpSession.token}` },
  });
  assert.equal(crossAccountDelete.status, 204);
  assert.equal(JSON.parse(fs.readFileSync(remindersFile, 'utf8')).length, 1);

  const invalidReminderResponse = await fetch(`${baseUrl}/api/reminders/customer-2`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${registered.token}`,
    },
    body: JSON.stringify({
      name: 'Rohan Kumar',
      phone: '+919876543210',
      amount: 100,
      dueDate: '2026-99-99',
      reminderAt: 'not-a-date',
      channel: 'sms',
      language: 'en',
      message: 'Reminder',
    }),
  });
  assert.equal(invalidReminderResponse.status, 400);

  const missingWhatsAppConsentResponse = await fetch(`${baseUrl}/api/reminders/customer-2`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${registered.token}`,
    },
    body: JSON.stringify({
      name: 'Rohan Kumar',
      phone: '+919876543210',
      amount: 100,
      dueDate: '2099-12-31',
      reminderAt: '2099-12-31T03:30:00.000Z',
      channel: 'whatsapp',
      language: 'en',
      message: 'Reminder',
    }),
  });
  assert.equal(missingWhatsAppConsentResponse.status, 400);
  assert.match((await missingWhatsAppConsentResponse.json()).error, /opt-in/);

  const unconfiguredReminderSendResponse = await fetch(`${baseUrl}/api/reminders/customer-1/send`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${registered.token}`,
    },
    body: JSON.stringify({
      name: 'Rohan Kumar',
      phone: '+919876543210',
      amount: 1250,
      dueDate: '2099-12-31',
      channel: 'sms',
      language: 'en',
      message: 'Hi Rohan, your payment is due.',
    }),
  });
  assert.equal(unconfiguredReminderSendResponse.status, 503);
  assert.equal((await unconfiguredReminderSendResponse.json()).accepted, undefined);
  const reminderAfterRejectedManualSend = await fetch(`${baseUrl}/api/reminders`, {
    headers: { Authorization: `Bearer ${registered.token}` },
  });
  assert.equal((await reminderAfterRejectedManualSend.json()).reminders[0].status, 'scheduled');

  const deleteReminderResponse = await fetch(`${baseUrl}/api/reminders/customer-1`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${registered.token}` },
  });
  assert.equal(deleteReminderResponse.status, 204);
  assert.deepEqual(JSON.parse(fs.readFileSync(remindersFile, 'utf8')), []);

  const logoutResponse = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${registered.token}` },
  });
  assert.equal(logoutResponse.status, 204);
  const expiredSessionResponse = await fetch(`${baseUrl}/api/auth/me`, {
    headers: { Authorization: `Bearer ${registered.token}` },
  });
  assert.equal(expiredSessionResponse.status, 401);
});
