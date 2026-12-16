# PaisaReminder

A mobile-first money collection app built on the existing HisabKitab Expo project. Track customer balances, due dates, partial payments and payment history; create Hindi or English reminders; and open WhatsApp or the SMS app with a pre-filled message.

## Run locally

```sh
npm install
cp .env.example .env
npm run server
```

In a second terminal:

```sh
npx expo start
```

The API defaults to `http://localhost:3001`, which works in an iOS simulator. For a physical phone, set `EXPO_PUBLIC_API_URL` in `.env` to the computer's LAN address, such as `http://192.168.1.20:3001`, before starting Expo. Keep the API reachable from the device.

For browser clients, localhost origins are allowed for development. If the web app is served from another origin, add its exact URL to the server's comma-separated `CORS_ORIGINS` setting.

## Customers and payments

Add a customer with their mobile number, optional opening balance and due date. Use **Charge** to add debt, **Payment** to record full or partial payments, and **Edit customer & reminder** to update contact details, due date, reminder channel, language or custom message. Customer history and ledger data are stored on the device. Existing HisabKitab AsyncStorage keys and account identity are retained so existing ledgers remain available after the visible rebrand.

Search works by name or phone number; the dashboard shows total outstanding balances. WhatsApp and SMS app actions open the selected app with a pre-filled reminder. The user must review and send messages opened in those apps.

## Automatic reminders and notifications

Choose WhatsApp API or SMS for a customer and enter a due date. The app schedules the message for 9:00 AM on the selected date, using the device's local time zone. The server persists schedules in `server/data/reminders.json` by default, with private directory/file permissions. Set `REMINDER_STORE_PATH` to use another persistent path. The server must remain running at the scheduled time; use a continuously available worker and durable database in production. Delivery is attempted once. Failed sends are recorded and are not silently retried.

On iOS and Android, PaisaReminder also requests permission to schedule a local owner notification. If notification permission is denied, automatic server messaging can still run. Local notifications are not available in the web build. Rebuild the native app after adding or changing the notifications config plugin.

The reminder status **accepted** means the provider accepted the request; it does not confirm delivery. Provider failures are reported as not sent.

## WhatsApp Business Cloud API

1. Configure a WhatsApp Business Cloud API phone number and approved utility templates in Meta Business Manager.
2. Set `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_GRAPH_API_VERSION`, and the English/Hindi template names and language codes in the server's `.env`.
3. Each approved template must have four body placeholders in this order: customer name, amount, due date, custom reminder message. Set template names in `WHATSAPP_TEMPLATE_EN` and `WHATSAPP_TEMPLATE_HI`; language codes can be overridden with `WHATSAPP_LANGUAGE_EN` and `WHATSAPP_LANGUAGE_HI`.
4. Record the customer's explicit opt-in before scheduling or sending WhatsApp reminders.

Scheduled reminders use approved template messages, as free-form messages are only permitted during an open WhatsApp customer-service window. WhatsApp Cloud API tokens and IDs are read only by the server; never put them in app code or `EXPO_PUBLIC_*` variables.

## SMS gateway

Configure `MSG91_AUTH_KEY` and create approved English and Hindi reminder templates. Set their IDs in `MSG91_REMINDER_TEMPLATE_EN` and `MSG91_REMINDER_TEMPLATE_HI`. Each template must accept four variables, in order: customer name, amount, due date and custom message. For Indian numbers, register the text and template with the DLT provider. Transaction update SMS uses the separate `MSG91_TEMPLATE_ID`.

Provider fees and mobile-carrier delivery delays may apply. PaisaReminder only reports provider acceptance, never guaranteed delivery.

## AI reminder drafts

The optional **Draft with AI** action uses Gemini to suggest a polite Hindi or English message template. Set `GEMINI_API_KEY` as a secret in the API host (Render Environment settings); never expose it in the app or an `EXPO_PUBLIC_*` variable. The API accepts only the selected language and tone, so customer names, phone numbers, balances and ledger details are not sent to Gemini. Review and edit each generated draft before using it.

## Sign-in and secrets

The app uses email and password sign-in. Email OTP requires SMTP settings (`SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_FROM`, and optionally `SMTP_USER` and `SMTP_PASSWORD`). Copy `.env.example` to `.env`; keep `.env`, Firebase service-account keys and all provider credentials private and out of source control. Do not expose credentials to the client or paste them into chat.

Session tokens expire after seven days or when the server restarts. The app keeps customer ledgers locally per account and device; they are not synchronized between devices. The API's JSON authentication and reminder stores are suitable for local development, not public production hosting. Production deployment needs HTTPS, a managed database, backups, durable scheduling and operational monitoring.

## Deploy on Render

The repository includes [render.yaml](./render.yaml), a Render Blueprint for the API and Expo web frontend.

1. Push the repository to GitHub.
2. In Render, choose **New > Blueprint** and select the repository.
3. Render deploys the API and the web frontend. The frontend is served at `https://paisa-reminder-web.onrender.com`; its API URL is configured in the Blueprint.
4. The API allows requests from the deployed frontend and local Expo web development. It exposes `/health` for health checks.
5. Add provider credentials (`SMTP_*`, `MSG91_*`, or `WHATSAPP_*`) in Render's environment settings only. Do not put them in the app or commit them.
6. Rebuild the Expo Android app after changing `EXPO_PUBLIC_API_URL`.

The included Blueprint uses `/tmp` JSON stores, which are not persistent across Render restarts or deploys. It is suitable for deployment verification only. Before using it publicly, replace the JSON files with a managed database and attach a persistent disk or durable queue for reminder scheduling.

## Android build

The EAS `preview` profile creates an installable APK. Set `EXPO_PUBLIC_API_URL` in the EAS `preview` environment; do not commit a machine-specific LAN address in `eas.json`. For local phone testing, use the computer's current LAN address, keep the phone on the same Wi-Fi, and keep the API server running. When the address changes, update the EAS environment variable and rebuild. For use away from the development network, deploy the API over HTTPS and set that public URL instead.

```sh
npx eas-cli@latest build --platform android --profile preview
```

Open the completed EAS build link on the Android phone to download and install the APK.

Run `npm test`, `npm run typecheck`, and `npm run lint` to validate the API and app.
