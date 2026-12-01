const Razorpay = require('razorpay');

const KEY_ID = process.env.RAZORPAY_KEY_ID || '';
const KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || '';

let client = null;

function getClient() {
  if (!KEY_ID || !KEY_SECRET) return null;
  if (client) return client;
  client = new Razorpay({ key_id: KEY_ID, key_secret: KEY_SECRET });
  return client;
}

function isConfigured() {
  return !!(KEY_ID && KEY_SECRET);
}

async function createOrder(amountPaise, currency, receiptId) {
  const c = getClient();
  if (!c) throw new Error('Razorpay not configured');
  const order = await c.orders.create({
    amount: Math.round(amountPaise),
    currency: currency || 'INR',
    receipt: receiptId,
    payment_capture: 1,
  });
  return order;
}

module.exports = {
  isConfigured, createOrder,
};
