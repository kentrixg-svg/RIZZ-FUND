// The Rizz Fund — M-Pesa (Safaricom Daraja) STK Push + live totals.
// Deploy with: firebase deploy --only functions
const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret, defineString } = require("firebase-functions/params");
const admin = require("firebase-admin");

admin.initializeApp();
const db = admin.firestore();
const { FieldValue } = admin.firestore;

// ---- Settings (set once: see README) ----
const CONSUMER_KEY = defineSecret("MPESA_CONSUMER_KEY");
const CONSUMER_SECRET = defineSecret("MPESA_CONSUMER_SECRET");
const PASSKEY = defineSecret("MPESA_PASSKEY");
const CALLBACK_TOKEN = defineSecret("MPESA_CALLBACK_TOKEN"); // any long random string
const SHORTCODE = defineString("MPESA_SHORTCODE", { default: "174379" }); // Paybill, or Till store number
const PARTY_B = defineString("MPESA_PARTY_B", { default: "" });          // Till number if using Buy Goods; blank for Paybill
const TXN_TYPE = defineString("MPESA_TXN_TYPE", { default: "CustomerPayBillOnline" }); // or CustomerBuyGoodsOnline
const ENV = defineString("MPESA_ENV", { default: "sandbox" });           // sandbox | production
const CALLBACK_URL = defineString("MPESA_CALLBACK_URL");                 // URL of mpesaCallback below
const REGION = "europe-west1";

const MIN = 50, MAX = 150000;
// Keep in step with TIERS in web/index.html
const TIERS = [
  { name: "Sip", min: 50, rate: 0.10 },
  { name: "Round", min: 2000, rate: 0.15 },
  { name: "Booth", min: 10000, rate: 0.20 },
  { name: "Founder", min: 50000, rate: 0.25 },
];
const tierFor = (t) => [...TIERS].reverse().find((x) => t >= x.min) || null;
const creditFor = (t) => { const x = tierFor(t); return x ? Math.round(t * (1 + x.rate)) : 0; };

const base = () => (ENV.value() === "production" ? "https://api.safaricom.co.ke" : "https://sandbox.safaricom.co.ke");
const normPhone = (p) => {
  p = String(p || "").replace(/\D/g, "");
  if (p.length === 10 && p[0] === "0") p = "254" + p.slice(1);
  else if (p.length === 9 && /^[17]/.test(p)) p = "254" + p;
  return /^254[17]\d{8}$/.test(p) ? p : null;
};
const nairobiStamp = () => {
  const d = new Date(Date.now() + 3 * 3600e3); // EAT, no DST
  const z = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${z(d.getUTCMonth() + 1)}${z(d.getUTCDate())}${z(d.getUTCHours())}${z(d.getUTCMinutes())}${z(d.getUTCSeconds())}`;
};

async function darajaToken() {
  const auth = Buffer.from(`${CONSUMER_KEY.value()}:${CONSUMER_SECRET.value()}`).toString("base64");
  const r = await fetch(`${base()}/oauth/v1/generate?grant_type=client_credentials`, { headers: { Authorization: `Basic ${auth}` } });
  if (!r.ok) throw new HttpsError("unavailable", "Couldn't reach M-Pesa. Try again in a minute.");
  return (await r.json()).access_token;
}

// Called by the website/app: sends the STK prompt to the member's phone.
exports.stkPush = onCall(
  { region: REGION, secrets: [CONSUMER_KEY, CONSUMER_SECRET, PASSKEY, CALLBACK_TOKEN] },
  async (req) => {
    if (!req.auth) throw new HttpsError("unauthenticated", "Sign in first.");
    const amount = Math.round(Number(req.data?.amount));
    if (!(amount >= MIN && amount <= MAX)) throw new HttpsError("invalid-argument", `Amount must be KES ${MIN}–${MAX.toLocaleString()}.`);
    const phone = normPhone(req.data?.phone);
    if (!phone) throw new HttpsError("invalid-argument", "Enter a valid Safaricom number.");

    const user = await db.doc(`users/${req.auth.uid}`).get();
    if (!user.exists) throw new HttpsError("failed-precondition", "Account not set up.");

    const ts = nairobiStamp();
    const short = SHORTCODE.value();
    const body = {
      BusinessShortCode: short,
      Password: Buffer.from(short + PASSKEY.value() + ts).toString("base64"),
      Timestamp: ts,
      TransactionType: TXN_TYPE.value(),
      Amount: amount,
      PartyA: phone,
      PartyB: PARTY_B.value() || short,
      PhoneNumber: phone,
      CallBackURL: `${CALLBACK_URL.value()}?t=${encodeURIComponent(CALLBACK_TOKEN.value())}`,
      AccountReference: "THE RIZZ",
      TransactionDesc: "Rizz Fund",
    };
    const r = await fetch(`${base()}/mpesa/stkpush/v1/processrequest`, {
      method: "POST",
      headers: { Authorization: `Bearer ${await darajaToken()}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    if (j.ResponseCode !== "0") throw new HttpsError("unavailable", j.errorMessage || j.ResponseDescription || "M-Pesa didn't accept the request.");

    await db.collection("contributions").doc(j.CheckoutRequestID).set({
      uid: req.auth.uid, amount, phone, status: "pending",
      merchantRequestId: j.MerchantRequestID, createdAt: FieldValue.serverTimestamp(),
    });
    return { id: j.CheckoutRequestID };
  }
);

// Safaricom calls this when the member approves or cancels the prompt.
exports.mpesaCallback = onRequest({ region: REGION, secrets: [CALLBACK_TOKEN] }, async (req, res) => {
  if (req.query.t !== CALLBACK_TOKEN.value()) return res.status(403).send("forbidden");
  const cb = req.body?.Body?.stkCallback;
  if (!cb?.CheckoutRequestID) return res.json({ ResultCode: 0, ResultDesc: "Ignored" });

  const ref = db.collection("contributions").doc(cb.CheckoutRequestID);
  await db.runTransaction(async (t) => {
    const snap = await t.get(ref);
    if (!snap.exists || snap.get("status") !== "pending") return; // unknown or already handled
    if (Number(cb.ResultCode) !== 0) {
      t.update(ref, { status: "failed", resultDesc: cb.ResultDesc || "Cancelled", updatedAt: FieldValue.serverTimestamp() });
      return;
    }
    const meta = Object.fromEntries((cb.CallbackMetadata?.Item || []).map((i) => [i.Name, i.Value]));
    const paid = Number(meta.Amount || snap.get("amount"));
    const uref = db.doc(`users/${snap.get("uid")}`);
    const sref = db.doc("stats/global");
    const u = await t.get(uref);
    const prev = u.get("total") || 0, total = prev + paid;

    t.update(ref, { status: "success", amount: paid, receipt: meta.MpesaReceiptNumber || null, updatedAt: FieldValue.serverTimestamp() });
    t.set(uref, { total, credit: creditFor(total), tier: tierFor(total)?.name || null, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    t.set(sref, {
      total: FieldValue.increment(paid), count: FieldValue.increment(1),
      contributors: FieldValue.increment(prev === 0 ? 1 : 0), updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    t.set(db.collection("feed").doc(ref.id), {
      name: u.get("anonymous") ? "Anonymous" : String(u.get("name") || "A backer").split(" ")[0],
      amount: paid, createdAt: FieldValue.serverTimestamp(),
    });
  });
  res.json({ ResultCode: 0, ResultDesc: "Accepted" });
});
