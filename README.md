# The Rizz Fund: website, Android app and M-Pesa backend

```
web/                  Landing page + member dashboard (one file: web/index.html)
functions/            M-Pesa STK Push + callback (Firebase Cloud Functions)
firestore.rules       Who can read/write what
capacitor.config.json Wraps web/ into the Android app
assets/               App icon + splash (Rizz glass)
.github/workflows/    Builds the APK on GitHub automatically
```

The site runs in **preview mode** (sample numbers, simulated M-Pesa) until you add your Firebase config. After that, every payment is real, and the total updates on every screen and in the app the moment Safaricom confirms it.

## What you need first
1. **M-Pesa Paybill or Till**, and a **Daraja account** at developer.safaricom.co.ke. Create an app for *Lipa Na M-Pesa Online* to get a Consumer Key, Consumer Secret and Passkey. Use the sandbox keys while testing (sandbox shortcode `174379`). Go live through Safaricom's "Go Live" process.
2. **Firebase project** (console.firebase.google.com) on the **Blaze** (pay-as-you-go) plan, which Cloud Functions need. Turn on:
   - Authentication → Email/Password (members sign in with phone + PIN, which is stored as `<phone>@members.therizz.app`)
   - Firestore Database (production mode)
3. Node 20 and the Firebase CLI: `npm i -g firebase-tools`, then `firebase login`.

## 1. Connect the website
In Firebase → Project settings → Your apps → add a **Web app**, then copy its config object into `web/index.html`:

```js
firebase: { apiKey: "...", authDomain: "...", projectId: "...", appId: "..." },
```
In the same `CONFIG` block, set your `goal`. To change tiers or bonuses, edit `TIERS` in **both** `web/index.html` and `functions/index.js` so the two match.

## 2. Deploy
```bash
firebase use --add                       # pick your project
firebase functions:secrets:set MPESA_CONSUMER_KEY
firebase functions:secrets:set MPESA_CONSUMER_SECRET
firebase functions:secrets:set MPESA_PASSKEY
firebase functions:secrets:set MPESA_CALLBACK_TOKEN   # type any long random string
firebase deploy
```
On the first deploy the CLI asks for these values. They're saved in `functions/.env.<project>`:
- `MPESA_SHORTCODE`: your Paybill number, or your Till's *store number*
- `MPESA_PARTY_B`: leave blank for Paybill; your *Till number* for Buy Goods
- `MPESA_TXN_TYPE`: `CustomerPayBillOnline` (Paybill) or `CustomerBuyGoodsOnline` (Till)
- `MPESA_ENV`: `sandbox` while testing, `production` when live
- `MPESA_CALLBACK_URL`: the URL of the `mpesaCallback` function, printed after deploy (for example `https://europe-west1-<project>.cloudfunctions.net/mpesaCallback`). If you don't know it yet, deploy once, then set it and deploy again.

Your site is then live at `https://<project>.web.app`. You can add your own domain under Hosting.

## 3. Build the Android app (APK)
1. Push this folder to a GitHub repo on the `main` branch.
2. GitHub → **Actions** → "Build Android APK" runs automatically and takes about 5 minutes.
3. Open the finished run and download **the-rizz-apk** (it's inside a zip). Install it on Android; the phone will ask you to allow apps from this source.

The app uses the same `web/` files, so the site and the app always match. Push again after any change to get a new APK. This is a debug-signed APK, which is fine for sharing directly. For the Play Store you'd need a signed release build.

## How the money flows
1. A member taps Contribute, and `stkPush` asks Safaricom to send the PIN prompt to their phone. A `pending` record is saved.
2. The member enters their PIN. Safaricom calls `mpesaCallback`, which checks the secret token and the pending record, then in one transaction:
   marks the payment `success` with the M-Pesa receipt, adds the amount to the member's total, recalculates their credit and tier, raises the global total, and posts to the public feed.
3. Screens are subscribed to Firestore, so the total, the feed and the member's dashboard update immediately.

Members can only read their own account and payments. Totals, credit and the feed can only be written by the server.

## Before launch
- Test the full flow in sandbox with the Daraja test number, then switch `MPESA_ENV` to `production`.
- Redeeming at the bar: staff can look up a member code in Firebase → Firestore → `users`. A staff screen that deducts spend is the next thing to build.
- A forgotten PIN can't be reset yet. You can delete the user in Firebase Auth so they can sign up again; their Firestore record keeps their total.
- Prepaid credit you've already collected is money you owe customers in drinks. Check with your accountant how to record it and whether it needs refund terms.
