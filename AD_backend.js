"use strict";

require("dotenv").config();

const path = require("path");
const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");

const PORT = Number(process.env.PORT || 3000);
const MONGODB_URI = process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/ad_marketplace";
const JWT_SECRET = process.env.JWT_SECRET || "dev-only-change-me";
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || "7d";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const GROQ_MODEL = process.env.GROQ_MODEL || "llama-3.3-70b-versatile";
const SEED_ON_START = String(process.env.SEED_ON_START || "true") === "true";

const ROLES = { CUSTOMER: "CUSTOMER", SELLER: "SELLER", ADMIN: "ADMIN" };
const ACCOUNT = { ACTIVE: "ACTIVE", HELD: "HELD", SUSPENDED: "SUSPENDED" };
const FULFIL = ["PLACED", "CONFIRMED", "PACKED", "SHIPPED", "DELIVERED", "CANCELLED"];
const EVENT_TYPES = ["impression", "detail_view", "cart_add", "wishlist_add", "purchase"];
const CATEGORIES = ["Electronics", "Home", "Apparel", "Stationery", "Kitchen"];

const PLANS = {
  FREE: {
    id: "FREE",
    label: "Free",
    maxProducts: 6,
    maxVariants: 2,
    maxImages: 2,
    analyticsDays: 7,
    canCompareTrends: false,
  },
  GROWTH: {
    id: "GROWTH",
    label: "Growth",
    maxProducts: 40,
    maxVariants: 8,
    maxImages: 6,
    analyticsDays: 90,
    canCompareTrends: true,
  },
};

const DEMO = {
  customer: { email: "customer@anibros.demo", password: "Customer#Demo1", name: "Asha Rao" },
  seller: { email: "seller@anibros.demo", password: "Seller#Demo1", name: "Vikram Shah" },
  sellerFree: { email: "seller-free@anibros.demo", password: "Seller#Demo1", name: "Meera Iyer" },
  sellerHeld: { email: "seller-held@anibros.demo", password: "Seller#Demo1", name: "Held Goods Co" },
  admin: { email: "admin@anibros.demo", password: "Admin#Demo1", name: "Platform Admin" },
};

const checkoutLocks = new Map();
const aiBuckets = new Map();

function planOf(user) {
  return PLANS[user?.sellerPlan] || PLANS.FREE;
}

function publicUser(u) {
  if (!u) return null;
  return {
    id: String(u._id),
    email: u.email,
    name: u.name,
    role: u.role,
    status: u.status,
    holdReason: u.holdReason || "",
    phone: u.phone || "",
    address: u.address || "",
    sellerPlan: u.sellerPlan || "FREE",
    plan: planOf(u),
    storeId: u.storeId ? String(u.storeId) : null,
    createdAt: u.createdAt,
  };
}

function signToken(user) {
  return jwt.sign({ sub: String(user._id), role: user.role }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
}

function httpError(status, message, extra) {
  const err = new Error(message);
  err.status = status;
  if (extra) err.extra = extra;
  return err;
}

function requireFields(body, fields) {
  for (const f of fields) {
    if (body[f] === undefined || body[f] === null || String(body[f]).trim() === "") {
      throw httpError(400, `Missing field: ${f}`);
    }
  }
}

function validEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || "").toLowerCase());
}

function parseRange(query, maxDays) {
  const now = new Date();
  let to = query.to ? new Date(query.to) : now;
  let from = query.from ? new Date(query.from) : new Date(now.getTime() - 13 * 86400000);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw httpError(400, "Invalid date range");
  if (from > to) [from, to] = [to, from];
  const cap = Number(maxDays || 365);
  const minFrom = new Date(to.getTime() - cap * 86400000);
  if (from < minFrom) from = minFrom;
  to = new Date(to.getTime() + 1);
  return { from, to };
}

function sellerVisibleFilter() {
  return { onHold: false, sellerStatus: ACCOUNT.ACTIVE };
}

async function withUserLock(key, fn) {
  while (checkoutLocks.get(key)) await checkoutLocks.get(key);
  let release;
  const p = new Promise((r) => {
    release = r;
  });
  checkoutLocks.set(key, p);
  try {
    return await fn();
  } finally {
    checkoutLocks.delete(key);
    release();
  }
}

function aiRateOk(id) {
  const now = Date.now();
  const rec = aiBuckets.get(id) || { tokens: 8, at: now };
  const refill = Math.floor((now - rec.at) / 8000);
  rec.tokens = Math.min(8, rec.tokens + refill);
  rec.at = refill ? now : rec.at;
  if (rec.tokens <= 0) {
    aiBuckets.set(id, rec);
    return false;
  }
  rec.tokens -= 1;
  aiBuckets.set(id, rec);
  return true;
}

const userSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    passwordHash: { type: String, required: true },
    name: { type: String, required: true, trim: true },
    role: { type: String, enum: Object.values(ROLES), required: true },
    status: { type: String, enum: Object.values(ACCOUNT), default: ACCOUNT.ACTIVE },
    holdReason: { type: String, default: "" },
    heldAt: Date,
    phone: { type: String, default: "" },
    address: { type: String, default: "" },
    sellerPlan: { type: String, enum: Object.keys(PLANS), default: "FREE" },
    storeId: { type: mongoose.Schema.Types.ObjectId, ref: "Store" },
    wishlist: [{ type: mongoose.Schema.Types.ObjectId, ref: "Product" }],
  },
  { timestamps: true }
);

const storeSchema = new mongoose.Schema(
  {
    ownerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", unique: true, required: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, default: "" },
  },
  { timestamps: true }
);

const variantSchema = new mongoose.Schema({
  sku: { type: String, required: true },
  name: { type: String, required: true },
  price: { type: Number, required: true, min: 0 },
  stock: { type: Number, required: true, min: 0 },
  attributes: { type: Map, of: String, default: {} },
});

const productSchema = new mongoose.Schema(
  {
    sellerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    storeId: { type: mongoose.Schema.Types.ObjectId, ref: "Store", required: true },
    sellerName: String,
    storeName: String,
    sellerStatus: { type: String, default: ACCOUNT.ACTIVE, index: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, default: "" },
    category: { type: String, required: true, index: true },
    images: [{ type: String }],
    specs: { type: mongoose.Schema.Types.Mixed, default: {} },
    variants: [variantSchema],
    onHold: { type: Boolean, default: false, index: true },
    holdReason: { type: String, default: "" },
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);

productSchema.index({ name: "text", description: "text", category: "text" });
productSchema.index({ "variants.sku": 1 }, { unique: true });

const orderItemSchema = new mongoose.Schema({
  productId: { type: mongoose.Schema.Types.ObjectId, ref: "Product", required: true },
  variantId: { type: mongoose.Schema.Types.ObjectId, required: true },
  sellerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  name: String,
  sku: String,
  variantName: String,
  image: String,
  qty: { type: Number, required: true, min: 1 },
  unitPrice: { type: Number, required: true, min: 0 },
  fulfilment: { type: String, enum: FULFIL, default: "PLACED" },
});

const orderSchema = new mongoose.Schema(
  {
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    customerName: String,
    items: [orderItemSchema],
    subtotal: Number,
    total: Number,
    address: String,
    note: String,
    idempotencyKey: { type: String, required: true },
    status: { type: String, default: "PLACED" },
  },
  { timestamps: true }
);
orderSchema.index({ customerId: 1, idempotencyKey: 1 }, { unique: true });

const eventSchema = new mongoose.Schema(
  {
    type: { type: String, enum: EVENT_TYPES, required: true, index: true },
    productId: { type: mongoose.Schema.Types.ObjectId, ref: "Product", index: true },
    sellerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    qty: { type: Number, default: 1 },
    revenue: { type: Number, default: 0 },
    category: String,
  },
  { timestamps: true }
);
eventSchema.index({ createdAt: 1, type: 1 });

const aiLogSchema = new mongoose.Schema(
  {
    provider: { type: String, enum: ["gemini", "groq"], required: true, index: true },
    model: String,
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    success: Boolean,
    statusCode: Number,
    error: String,
    promptTokens: { type: Number, default: 0 },
    completionTokens: { type: Number, default: 0 },
    totalTokens: { type: Number, default: 0 },
    latencyMs: Number,
  },
  { timestamps: true }
);
aiLogSchema.index({ createdAt: 1, provider: 1 });

const User = mongoose.model("User", userSchema);
const Store = mongoose.model("Store", storeSchema);
const Product = mongoose.model("Product", productSchema);
const Order = mongoose.model("Order", orderSchema);
const AnalyticsEvent = mongoose.model("AnalyticsEvent", eventSchema);
const AiLog = mongoose.model("AiLog", aiLogSchema);

function orderStatusFromItems(items) {
  const states = items.map((i) => i.fulfilment);
  if (states.every((s) => s === "CANCELLED")) return "CANCELLED";
  if (states.every((s) => s === "DELIVERED" || s === "CANCELLED")) return "DELIVERED";
  if (states.some((s) => s === "SHIPPED")) return "SHIPPED";
  if (states.some((s) => s === "PACKED")) return "PACKED";
  if (states.some((s) => s === "CONFIRMED")) return "CONFIRMED";
  return "PLACED";
}

function fulfilmentPct(items) {
  const rank = { PLACED: 0, CONFIRMED: 1, PACKED: 2, SHIPPED: 3, DELIVERED: 4, CANCELLED: 4 };
  const live = items.filter((i) => i.fulfilment !== "CANCELLED");
  if (!live.length) return 0;
  const sum = live.reduce((a, i) => a + (rank[i.fulfilment] || 0), 0);
  return Math.round((sum / (live.length * 4)) * 100);
}

async function authOptional(req, _res, next) {
  const h = req.headers.authorization || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : null;
  if (!token) return next();
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    req.user = await User.findById(payload.sub);
  } catch {
    req.user = null;
  }
  next();
}

async function authRequired(req, res, next) {
  await authOptional(req, res, () => {
    if (!req.user) return next(httpError(401, "Sign in required"));
    next();
  });
}

function roleRequired(...roles) {
  return (req, _res, next) => {
    if (!req.user || !roles.includes(req.user.role)) return next(httpError(403, "Insufficient permissions"));
    next();
  };
}

function notHeldCustomer(req, _res, next) {
  if (req.user.status !== ACCOUNT.ACTIVE) {
    return next(httpError(403, "Account is on hold", { holdReason: req.user.holdReason }));
  }
  next();
}

function sellerActionAllowed(req, _res, next) {
  if (req.user.status !== ACCOUNT.ACTIVE) {
    return next(httpError(403, "Seller account is on hold. Restore is required before store actions.", { holdReason: req.user.holdReason }));
  }
  next();
}

async function trackEvent({ type, productId, sellerId, userId, qty, revenue, category, createdAt }) {
  if (!EVENT_TYPES.includes(type)) return;
  await AnalyticsEvent.create({
    type,
    productId: productId || undefined,
    sellerId: sellerId || undefined,
    userId: userId || undefined,
    qty: qty || 1,
    revenue: revenue || 0,
    category: category || "",
    ...(createdAt ? { createdAt } : {}),
  });
}

function shapeProduct(p, { includeHeld } = {}) {
  if (!p) return null;
  const obj = p.toObject ? p.toObject() : p;
  if (!includeHeld && (obj.onHold || obj.sellerStatus !== ACCOUNT.ACTIVE)) return null;
  const variants = (obj.variants || []).map((v) => ({
    id: String(v._id),
    sku: v.sku,
    name: v.name,
    price: v.price,
    stock: v.stock,
    attributes: v.attributes instanceof Map ? Object.fromEntries(v.attributes) : v.attributes || {},
  }));
  const prices = variants.map((v) => v.price);
  const stock = variants.reduce((a, v) => a + v.stock, 0);
  return {
    id: String(obj._id),
    name: obj.name,
    description: obj.description,
    category: obj.category,
    images: obj.images || [],
    specs: obj.specs || {},
    variants,
    minPrice: prices.length ? Math.min(...prices) : 0,
    maxPrice: prices.length ? Math.max(...prices) : 0,
    stock,
    inStock: stock > 0,
    sellerId: String(obj.sellerId),
    storeId: String(obj.storeId),
    sellerName: obj.sellerName,
    storeName: obj.storeName,
    onHold: !!obj.onHold,
    holdReason: obj.holdReason || "",
    sellerStatus: obj.sellerStatus,
    active: obj.active !== false,
    createdAt: obj.createdAt,
  };
}

async function catalogueContext() {
  const products = await Product.find({ ...sellerVisibleFilter(), active: true }).lean();
  return products.map((p) => ({
    id: String(p._id),
    name: p.name,
    category: p.category,
    description: (p.description || "").slice(0, 500),
    specs: p.specs || {},
    seller: p.sellerName,
    store: p.storeName,
    variants: (p.variants || []).map((v) => ({
      sku: v.sku,
      name: v.name,
      price: v.price,
      stock: v.stock,
    })),
  }));
}

async function logAi(doc) {
  try {
    await AiLog.create(doc);
  } catch (e) {
    console.error("AiLog write failed", e.message);
  }
}

async function callGemini(system, history) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw httpError(503, "GEMINI_API_KEY is not configured on the server");
  const contents = history.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: m.content }],
  }));
  const started = Date.now();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents,
      generationConfig: { temperature: 0.2, maxOutputTokens: 900 },
    }),
  });
  const latencyMs = Date.now() - started;
  const json = await res.json().catch(() => ({}));
  const text = json?.candidates?.[0]?.content?.parts?.map((p) => p.text).join("\n") || "";
  const usage = json.usageMetadata || {};
  return {
    ok: res.ok && !!text,
    statusCode: res.status,
    text,
    error: res.ok ? (text ? "" : "Empty model response") : json.error?.message || res.statusText,
    promptTokens: usage.promptTokenCount || 0,
    completionTokens: usage.candidatesTokenCount || 0,
    totalTokens: usage.totalTokenCount || 0,
    latencyMs,
    model: json.modelVersion || GEMINI_MODEL,
    rateLimited: res.status === 429,
  };
}

async function callGroq(system, history) {
  const key = process.env.GROQ_API_KEY;
  if (!key) throw httpError(503, "GROQ_API_KEY is not configured on the server");
  const started = Date.now();
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: GROQ_MODEL,
      temperature: 0.2,
      max_tokens: 900,
      messages: [{ role: "system", content: system }, ...history.map((m) => ({ role: m.role, content: m.content }))],
    }),
  });
  const latencyMs = Date.now() - started;
  const json = await res.json().catch(() => ({}));
  const text = json?.choices?.[0]?.message?.content || "";
  const usage = json.usage || {};
  return {
    ok: res.ok && !!text,
    statusCode: res.status,
    text,
    error: res.ok ? (text ? "" : "Empty model response") : json.error?.message || res.statusText,
    promptTokens: usage.prompt_tokens || 0,
    completionTokens: usage.completion_tokens || 0,
    totalTokens: usage.total_tokens || 0,
    latencyMs,
    model: json.model || GROQ_MODEL,
    rateLimited: res.status === 429,
  };
}

function dayBuckets(from, to) {
  const days = [];
  const start = new Date(from);
  start.setUTCHours(0, 0, 0, 0);
  const end = new Date(to);
  end.setUTCHours(0, 0, 0, 0);
  for (let d = new Date(start); d < end; d.setUTCDate(d.getUTCDate() + 1)) {
    days.push(d.toISOString().slice(0, 10));
  }
  return days;
}

function fillSeries(days, rows, valueKey = "value") {
  const map = Object.fromEntries(rows.map((r) => [r._id, r[valueKey]]));
  return days.map((d) => ({ date: d, value: map[d] || 0 }));
}

async function productMetrics(productIds, from, to) {
  const match = { productId: { $in: productIds }, createdAt: { $gte: from, $lt: to } };
  const grouped = await AnalyticsEvent.aggregate([
    { $match: match },
    {
      $group: {
        _id: { productId: "$productId", type: "$type" },
        count: { $sum: 1 },
        qty: { $sum: "$qty" },
        revenue: { $sum: "$revenue" },
      },
    },
  ]);
  const byPid = {};
  for (const row of grouped) {
    const id = String(row._id.productId);
    byPid[id] ||= { impressions: 0, detail_view: 0, cart_add: 0, wishlist_add: 0, orders: 0, unitsSold: 0, revenue: 0 };
    const t = row._id.type;
    if (t === "purchase") {
      byPid[id].orders += row.count;
      byPid[id].unitsSold += row.qty;
      byPid[id].revenue += row.revenue;
    } else if (byPid[id][t] !== undefined) byPid[id][t] += row.count;
  }
  return byPid;
}

async function hashPassword(pw) {
  return bcrypt.hash(pw, 10);
}

function img(id, w = 900) {
  return `https://picsum.photos/seed/${id}/${w}/700`;
}

async function seed() {
  const password = async (plain) => hashPassword(plain);

  async function upsertUser(demo, extra) {
    const existing = await User.findOne({ email: demo.email });
    if (existing) {
      existing.name = demo.name;
      existing.role = extra.role;
      if (extra.status) existing.status = extra.status;
      if (extra.sellerPlan) existing.sellerPlan = extra.sellerPlan;
      if (extra.holdReason !== undefined) existing.holdReason = extra.holdReason;
      if (extra.phone) existing.phone = extra.phone;
      if (extra.address) existing.address = extra.address;
      await existing.save();
      return existing;
    }
    return User.create({
      email: demo.email,
      passwordHash: await password(demo.password),
      name: demo.name,
      ...extra,
    });
  }

  const admin = await upsertUser(DEMO.admin, { role: ROLES.ADMIN, status: ACCOUNT.ACTIVE, phone: "0800000001" });
  const customer = await upsertUser(DEMO.customer, {
    role: ROLES.CUSTOMER,
    status: ACCOUNT.ACTIVE,
    phone: "9800000002",
    address: "12 MG Road, Bengaluru 560001",
  });
  const seller = await upsertUser(DEMO.seller, {
    role: ROLES.SELLER,
    status: ACCOUNT.ACTIVE,
    sellerPlan: "GROWTH",
    phone: "9800000003",
    address: "Warehouse 4, Peenya",
  });
  const sellerFree = await upsertUser(DEMO.sellerFree, {
    role: ROLES.SELLER,
    status: ACCOUNT.ACTIVE,
    sellerPlan: "FREE",
    phone: "9800000004",
  });
  const sellerHeld = await upsertUser(DEMO.sellerHeld, {
    role: ROLES.SELLER,
    status: ACCOUNT.HELD,
    sellerPlan: "FREE",
    holdReason: "Policy review — sample held seller",
    heldAt: new Date(),
  });

  async function upsertStore(owner, name, description) {
    let store = await Store.findOne({ ownerId: owner._id });
    if (!store) store = await Store.create({ ownerId: owner._id, name, description });
    else {
      store.name = name;
      store.description = description;
      await store.save();
    }
    owner.storeId = store._id;
    await owner.save();
    return store;
  }

  const storeA = await upsertStore(seller, "Northline Goods", "Reliable everyday electronics and home tools.");
  const storeB = await upsertStore(sellerFree, "Paper & Grain", "Stationery and small kitchen staples on the Free plan.");
  const storeH = await upsertStore(sellerHeld, "Held Market Stall", "This store is on hold and must not appear in the catalogue.");

  const catalogue = [
    {
      seller,
      store: storeA,
      skuBase: "NL-NB-01",
      name: "Northline 14-inch Notebook",
      category: "Electronics",
      description: "A compact 14-inch notebook for writing, browsing, and light creative work. Ships with a 65W charger.",
      specs: { Display: "14-inch IPS 1920x1200", Processor: "8-core 2.4 GHz", Memory: "16 GB", Storage: "512 GB SSD", Weight: "1.38 kg", Warranty: "12 months" },
      images: [img("nb-a"), img("nb-b")],
      variants: [
        { sku: "NL-NB-01-SL", name: "Silver / 16 GB", price: 58990, stock: 12, attributes: { Colour: "Silver" } },
        { sku: "NL-NB-01-GR", name: "Graphite / 16 GB", price: 60990, stock: 7, attributes: { Colour: "Graphite" } },
      ],
    },
    {
      seller,
      store: storeA,
      skuBase: "NL-HP-02",
      name: "Northline Over-ear Headset",
      category: "Electronics",
      description: "Wired-wireless headset with a fold-flat frame and replaceable ear cushions. Battery rating is 28 hours on the included specification card.",
      specs: { Driver: "40 mm", Connectivity: "Bluetooth 5.2 + 3.5 mm", Battery: "28 hours (rated)", Mic: "Boom, detachable" },
      images: [img("hs-a")],
      variants: [
        { sku: "NL-HP-02-BK", name: "Black", price: 3490, stock: 40, attributes: { Colour: "Black" } },
        { sku: "NL-HP-02-BL", name: "Blue", price: 3490, stock: 18, attributes: { Colour: "Blue" } },
      ],
    },
    {
      seller,
      store: storeA,
      skuBase: "NL-LM-03",
      name: "Northline Desk Lamp",
      category: "Home",
      description: "Adjustable LED desk lamp with three brightness steps. Colour temperature is listed on the base plate as 4000 K.",
      specs: { Power: "8 W", ColourTemp: "4000 K", Steps: "3", Cable: "1.5 m" },
      images: [img("lamp-a")],
      variants: [{ sku: "NL-LM-03", name: "Matte White", price: 1890, stock: 25, attributes: { Finish: "White" } }],
    },
    {
      seller,
      store: storeA,
      skuBase: "NL-DR-04",
      name: "Northline Cotton Work Shirt",
      category: "Apparel",
      description: "Plain weave cotton shirt with a chest pocket. Sizes follow the size chart sewn into the collar.",
      specs: { Fabric: "100% cotton", Care: "Machine wash cold", Fit: "Regular" },
      images: [img("shirt-a")],
      variants: [
        { sku: "NL-DR-04-M", name: "Size M", price: 1290, stock: 20, attributes: { Size: "M" } },
        { sku: "NL-DR-04-L", name: "Size L", price: 1290, stock: 14, attributes: { Size: "L" } },
        { sku: "NL-DR-04-XL", name: "Size XL", price: 1290, stock: 9, attributes: { Size: "XL" } },
      ],
    },
    {
      seller,
      store: storeA,
      skuBase: "NL-KT-05",
      name: "Northline Steel Kettle 1.7 L",
      category: "Kitchen",
      description: "Cordless kettle with a 1.7 L marked capacity and boil-dry cut-off. Interior water window is in litres.",
      specs: { Capacity: "1.7 L", Power: "1800 W", Body: "Stainless steel", Cutoff: "Boil-dry protection" },
      images: [img("kettle-a")],
      variants: [{ sku: "NL-KT-05", name: "Steel", price: 2190, stock: 30, attributes: {} }],
    },
    {
      seller: sellerFree,
      store: storeB,
      skuBase: "PG-NT-11",
      name: "A5 Ruled Notebook Twin Pack",
      category: "Stationery",
      description: "Two A5 notebooks, 80 gsm ruled paper, 96 pages each. Cover colour is printed on the belly band.",
      specs: { Size: "A5", Pages: "96 per book", Paper: "80 gsm ruled", Pack: "2" },
      images: [img("note-a")],
      variants: [
        { sku: "PG-NT-11-NV", name: "Navy pair", price: 249, stock: 80, attributes: { Colour: "Navy" } },
        { sku: "PG-NT-11-CR", name: "Cream pair", price: 249, stock: 55, attributes: { Colour: "Cream" } },
      ],
    },
    {
      seller: sellerFree,
      store: storeB,
      skuBase: "PG-PN-12",
      name: "Gel Pen Set of 5",
      category: "Stationery",
      description: "0.5 mm gel pens. Ink colours in the set: black, blue, red, green, and grey as listed on the blister card.",
      specs: { Tip: "0.5 mm", Count: "5", Ink: "Gel" },
      images: [img("pen-a")],
      variants: [{ sku: "PG-PN-12", name: "Assorted", price: 179, stock: 120, attributes: {} }],
    },
    {
      seller: sellerFree,
      store: storeB,
      skuBase: "PG-SP-13",
      name: "Spice Jar Trio",
      category: "Kitchen",
      description: "Three 120 ml glass jars with printed lids. Sold empty; no spices are included.",
      specs: { Capacity: "120 ml each", Material: "Glass + metal lid", Count: "3" },
      images: [img("jar-a")],
      variants: [{ sku: "PG-SP-13", name: "Clear glass", price: 499, stock: 40, attributes: {} }],
    },
    {
      seller: sellerHeld,
      store: storeH,
      skuBase: "HD-XX-99",
      name: "Held-only Sample Radio",
      category: "Electronics",
      description: "This listing belongs to a held seller and must stay hidden on the storefront.",
      specs: { Note: "Not for public catalogue" },
      images: [img("held-a")],
      variants: [{ sku: "HD-XX-99", name: "Default", price: 999, stock: 3, attributes: {} }],
      onHold: true,
      holdReason: "Seller account on hold",
    },
  ];

  const productDocs = [];
  for (const row of catalogue) {
    const sellerStatus = row.seller.status;
    const payload = {
      sellerId: row.seller._id,
      storeId: row.store._id,
      sellerName: row.store.name,
      storeName: row.store.name,
      sellerStatus,
      name: row.name,
      description: row.description,
      category: row.category,
      images: row.images,
      specs: row.specs,
      variants: row.variants,
      onHold: !!row.onHold,
      holdReason: row.holdReason || "",
      active: true,
    };
    const skus = row.variants.map((v) => v.sku);
    let doc = await Product.findOne({ "variants.sku": { $in: skus } });
    if (!doc) doc = await Product.create(payload);
    else {
      Object.assign(doc, payload);
      await doc.save();
    }
    productDocs.push(doc);
  }

  const live = productDocs.filter((p) => !p.onHold && p.sellerStatus === ACCOUNT.ACTIVE);
  const existingEvents = await AnalyticsEvent.countDocuments();
  if (existingEvents < 80) {
    const events = [];
    const now = Date.now();
    for (let d = 20; d >= 0; d--) {
      for (const p of live) {
        const day = new Date(now - d * 86400000 - Math.floor(Math.random() * 40000000));
        const impressions = 8 + Math.floor(Math.random() * 18);
        for (let i = 0; i < impressions; i++) {
          events.push({ type: "impression", productId: p._id, sellerId: p.sellerId, category: p.category, createdAt: day, qty: 1 });
        }
        const views = 2 + Math.floor(Math.random() * 6);
        for (let i = 0; i < views; i++) {
          events.push({ type: "detail_view", productId: p._id, sellerId: p.sellerId, userId: customer._id, category: p.category, createdAt: day, qty: 1 });
        }
        if (Math.random() > 0.45) {
          events.push({ type: "cart_add", productId: p._id, sellerId: p.sellerId, userId: customer._id, category: p.category, createdAt: day, qty: 1 });
        }
        if (Math.random() > 0.7) {
          events.push({ type: "wishlist_add", productId: p._id, sellerId: p.sellerId, userId: customer._id, category: p.category, createdAt: day, qty: 1 });
        }
      }
    }
    await AnalyticsEvent.insertMany(events);
  }

  const existingOrders = await Order.countDocuments({ customerId: customer._id });
  if (existingOrders === 0) {
    const p0 = live[0];
    const p1 = live[1];
    const p5 = live.find((p) => String(p.sellerId) === String(sellerFree._id)) || live[5];
    const v0 = p0.variants[0];
    const v1 = p1.variants[0];
    const v5 = p5.variants[0];
    const orders = [
      {
        customerId: customer._id,
        customerName: customer.name,
        idempotencyKey: "seed-order-1",
        address: customer.address,
        items: [
          {
            productId: p0._id,
            variantId: v0._id,
            sellerId: p0.sellerId,
            name: p0.name,
            sku: v0.sku,
            variantName: v0.name,
            image: p0.images[0],
            qty: 1,
            unitPrice: v0.price,
            fulfilment: "DELIVERED",
          },
        ],
        createdAt: new Date(Date.now() - 12 * 86400000),
      },
      {
        customerId: customer._id,
        customerName: customer.name,
        idempotencyKey: "seed-order-2",
        address: customer.address,
        items: [
          {
            productId: p1._id,
            variantId: v1._id,
            sellerId: p1.sellerId,
            name: p1.name,
            sku: v1.sku,
            variantName: v1.name,
            image: p1.images[0],
            qty: 2,
            unitPrice: v1.price,
            fulfilment: "SHIPPED",
          },
          {
            productId: p5._id,
            variantId: v5._id,
            sellerId: p5.sellerId,
            name: p5.name,
            sku: v5.sku,
            variantName: v5.name,
            image: p5.images[0],
            qty: 3,
            unitPrice: v5.price,
            fulfilment: "PACKED",
          },
        ],
        createdAt: new Date(Date.now() - 3 * 86400000),
      },
      {
        customerId: customer._id,
        customerName: customer.name,
        idempotencyKey: "seed-order-3",
        address: customer.address,
        items: [
          {
            productId: live[2]._id,
            variantId: live[2].variants[0]._id,
            sellerId: live[2].sellerId,
            name: live[2].name,
            sku: live[2].variants[0].sku,
            variantName: live[2].variants[0].name,
            image: live[2].images[0],
            qty: 1,
            unitPrice: live[2].variants[0].price,
            fulfilment: "CONFIRMED",
          },
        ],
        createdAt: new Date(Date.now() - 1 * 86400000),
      },
    ];
    for (const o of orders) {
      o.subtotal = o.items.reduce((a, i) => a + i.qty * i.unitPrice, 0);
      o.total = o.subtotal;
      o.status = orderStatusFromItems(o.items);
      const created = await Order.create(o);
      for (const it of created.items) {
        await trackEvent({
          type: "purchase",
          productId: it.productId,
          sellerId: it.sellerId,
          userId: customer._id,
          qty: it.qty,
          revenue: it.qty * it.unitPrice,
          category: (live.find((p) => String(p._id) === String(it.productId)) || {}).category,
          createdAt: created.createdAt,
        });
      }
    }
  }

  const aiCount = await AiLog.countDocuments();
  if (aiCount < 10) {
    const logs = [];
    for (let i = 0; i < 18; i++) {
      const t = new Date(Date.now() - i * 3600000 * 6);
      logs.push({
        provider: i % 2 === 0 ? "gemini" : "groq",
        model: i % 2 === 0 ? GEMINI_MODEL : GROQ_MODEL,
        userId: customer._id,
        success: i % 7 !== 0,
        statusCode: i % 7 === 0 ? 429 : 200,
        error: i % 7 === 0 ? "rate limited (seed)" : "",
        promptTokens: 400 + i * 11,
        completionTokens: 180 + i * 5,
        totalTokens: 580 + i * 16,
        latencyMs: 700 + i * 40,
        createdAt: t,
      });
    }
    await AiLog.insertMany(logs);
  }

  console.log("Seed complete (idempotent). Demo accounts:");
  console.log(`  CUSTOMER  ${DEMO.customer.email}  /  ${DEMO.customer.password}`);
  console.log(`  SELLER    ${DEMO.seller.email}  /  ${DEMO.seller.password}  (Growth)`);
  console.log(`  SELLER    ${DEMO.sellerFree.email}  /  ${DEMO.sellerFree.password}  (Free)`);
  console.log(`  ADMIN     ${DEMO.admin.email}  /  ${DEMO.admin.password}`);
  return { admin: admin.email, seller: seller.email, customer: customer.email };
}

const app = express();
app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(express.static(__dirname));

app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "AD_frontend.html"));
});

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, db: mongoose.connection.readyState === 1, time: new Date().toISOString() });
});

app.get("/api/meta", (_req, res) => {
  res.json({ categories: CATEGORIES, plans: PLANS, fulfilment: FULFIL, roles: ROLES });
});

app.post("/api/auth/register", async (req, res, next) => {
  try {
    const { email, password, name, role, phone, address } = req.body || {};
    requireFields(req.body || {}, ["email", "password", "name", "role"]);
    if (!validEmail(email)) throw httpError(400, "Invalid email");
    if (!["CUSTOMER", "SELLER"].includes(role)) throw httpError(400, "Role must be CUSTOMER or SELLER");
    if (String(password).length < 8) throw httpError(400, "Password must be at least 8 characters");
    const exists = await User.findOne({ email: String(email).toLowerCase() });
    if (exists) throw httpError(409, "Email already registered");
    const user = await User.create({
      email: String(email).toLowerCase(),
      passwordHash: await hashPassword(password),
      name: String(name).trim(),
      role,
      phone: phone || "",
      address: address || "",
      sellerPlan: role === ROLES.SELLER ? "FREE" : undefined,
    });
    if (role === ROLES.SELLER) {
      const store = await Store.create({ ownerId: user._id, name: `${user.name}'s Store`, description: "" });
      user.storeId = store._id;
      await user.save();
    }
    res.status(201).json({ token: signToken(user), user: publicUser(user) });
  } catch (e) {
    next(e);
  }
});

app.post("/api/auth/login", async (req, res, next) => {
  try {
    const { email, password, expectedRole } = req.body || {};
    requireFields(req.body || {}, ["email", "password"]);
    const user = await User.findOne({ email: String(email).toLowerCase() });
    if (!user || !(await bcrypt.compare(password, user.passwordHash))) throw httpError(401, "Invalid email or password");
    if (expectedRole && user.role !== expectedRole) {
      throw httpError(403, `This sign-in is for ${expectedRole} accounts`);
    }
    res.json({ token: signToken(user), user: publicUser(user) });
  } catch (e) {
    next(e);
  }
});

app.get("/api/me", authRequired, async (req, res) => {
  res.json({ user: publicUser(req.user) });
});

app.patch("/api/me", authRequired, async (req, res, next) => {
  try {
    const { name, phone, address } = req.body || {};
    if (name) req.user.name = String(name).trim();
    if (phone !== undefined) req.user.phone = String(phone);
    if (address !== undefined) req.user.address = String(address);
    await req.user.save();
    res.json({ user: publicUser(req.user) });
  } catch (e) {
    next(e);
  }
});

app.get("/api/products", authOptional, async (req, res, next) => {
  try {
    const { q, category, minPrice, maxPrice, inStock, sort, sellerId, page = 1, limit = 24 } = req.query;
    const isAdmin = req.user?.role === ROLES.ADMIN;
    const filter = { active: true };
    if (!isAdmin) Object.assign(filter, sellerVisibleFilter());
    if (category) filter.category = category;
    if (sellerId) filter.sellerId = sellerId;
    if (q) filter.$or = [{ name: new RegExp(q, "i") }, { description: new RegExp(q, "i") }, { category: new RegExp(q, "i") }];
    let items = await Product.find(filter).sort({ createdAt: -1 }).lean();
    let shaped = items.map((p) => shapeProduct(p, { includeHeld: isAdmin })).filter(Boolean);
    if (inStock === "true") shaped = shaped.filter((p) => p.inStock);
    if (inStock === "false") shaped = shaped.filter((p) => !p.inStock);
    const min = minPrice !== undefined && minPrice !== "" ? Number(minPrice) : null;
    const max = maxPrice !== undefined && maxPrice !== "" ? Number(maxPrice) : null;
    if (min !== null && !Number.isNaN(min)) shaped = shaped.filter((p) => p.maxPrice >= min);
    if (max !== null && !Number.isNaN(max)) shaped = shaped.filter((p) => p.minPrice <= max);
    if (sort === "price_asc") shaped.sort((a, b) => a.minPrice - b.minPrice);
    else if (sort === "price_desc") shaped.sort((a, b) => b.minPrice - a.minPrice);
    else if (sort === "name") shaped.sort((a, b) => a.name.localeCompare(b.name));
    else if (sort === "stock") shaped.sort((a, b) => b.stock - a.stock);
    const p = Math.max(1, Number(page) || 1);
    const l = Math.min(60, Math.max(1, Number(limit) || 24));
    const total = shaped.length;
    const slice = shaped.slice((p - 1) * l, p * l);
    res.json({ items: slice, total, page: p, pages: Math.ceil(total / l) || 1, categories: CATEGORIES });
  } catch (e) {
    next(e);
  }
});

app.get("/api/products/:id", authOptional, async (req, res, next) => {
  try {
    const p = await Product.findById(req.params.id);
    if (!p) throw httpError(404, "Product not found");
    const isAdmin = req.user?.role === ROLES.ADMIN;
    const isOwner = req.user && String(req.user._id) === String(p.sellerId);
    if ((p.onHold || p.sellerStatus !== ACCOUNT.ACTIVE) && !isAdmin && !isOwner) {
      throw httpError(404, "Product is unavailable");
    }
    const shaped = shapeProduct(p, { includeHeld: isAdmin || isOwner });
    if (req.user?.role !== ROLES.SELLER && req.user?.role !== ROLES.ADMIN) {
      await trackEvent({ type: "detail_view", productId: p._id, sellerId: p.sellerId, userId: req.user?._id, category: p.category });
    }
    res.json({ product: shaped });
  } catch (e) {
    next(e);
  }
});

app.post("/api/events", authOptional, async (req, res, next) => {
  try {
    const { type, productId } = req.body || {};
    if (!EVENT_TYPES.includes(type) || type === "purchase") throw httpError(400, "Invalid event type");
    const p = await Product.findById(productId);
    if (!p || p.onHold || p.sellerStatus !== ACCOUNT.ACTIVE) return res.json({ ok: true, ignored: true });
    await trackEvent({ type, productId: p._id, sellerId: p.sellerId, userId: req.user?._id, category: p.category });
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

app.get("/api/wishlist", authRequired, roleRequired(ROLES.CUSTOMER), async (req, res, next) => {
  try {
    const products = await Product.find({ _id: { $in: req.user.wishlist || [] }, ...sellerVisibleFilter(), active: true });
    res.json({ items: products.map((p) => shapeProduct(p)).filter(Boolean) });
  } catch (e) {
    next(e);
  }
});

app.post("/api/wishlist/:productId", authRequired, roleRequired(ROLES.CUSTOMER), async (req, res, next) => {
  try {
    const p = await Product.findById(req.params.productId);
    if (!p || p.onHold || p.sellerStatus !== ACCOUNT.ACTIVE) throw httpError(404, "Product unavailable");
    const id = p._id;
    const has = (req.user.wishlist || []).some((w) => String(w) === String(id));
    if (has) req.user.wishlist = req.user.wishlist.filter((w) => String(w) !== String(id));
    else {
      req.user.wishlist.push(id);
      await trackEvent({ type: "wishlist_add", productId: p._id, sellerId: p.sellerId, userId: req.user._id, category: p.category });
    }
    await req.user.save();
    res.json({ wishlist: req.user.wishlist.map(String), added: !has });
  } catch (e) {
    next(e);
  }
});

app.post("/api/checkout", authRequired, roleRequired(ROLES.CUSTOMER), notHeldCustomer, async (req, res, next) => {
  try {
    const { items, address, note, idempotencyKey } = req.body || {};
    if (!Array.isArray(items) || !items.length) throw httpError(400, "Cart is empty");
    if (!address || String(address).trim().length < 8) throw httpError(400, "A delivery address is required");
    const key = String(idempotencyKey || "").trim() || `auto-${req.user._id}-${Date.now()}`;
    const result = await withUserLock(`co-${req.user._id}`, async () => {
      const existing = await Order.findOne({ customerId: req.user._id, idempotencyKey: key });
      if (existing) return { order: existing, replay: true };
      const reserved = [];
      const lines = [];
      try {
        for (const raw of items) {
          const qty = Math.floor(Number(raw.qty));
          if (!raw.productId || !raw.variantId || qty < 1) throw httpError(400, "Invalid cart line");
          const product = await Product.findById(raw.productId);
          if (!product || product.onHold || product.sellerStatus !== ACCOUNT.ACTIVE || product.active === false) {
            throw httpError(409, "A product is no longer available");
          }
          const seller = await User.findById(product.sellerId);
          if (!seller || seller.status !== ACCOUNT.ACTIVE) throw httpError(409, "A seller is currently on hold");
          const updated = await Product.findOneAndUpdate(
            { _id: product._id, onHold: false, sellerStatus: ACCOUNT.ACTIVE, variants: { $elemMatch: { _id: raw.variantId, stock: { $gte: qty } } } },
            { $inc: { "variants.$[v].stock": -qty } },
            { new: true, arrayFilters: [{ "v._id": raw.variantId, "v.stock": { $gte: qty } }] }
          );
          if (!updated) throw httpError(409, "Insufficient stock for one or more items");
          reserved.push({ productId: product._id, variantId: raw.variantId, qty });
          const variant = updated.variants.id(raw.variantId);
          lines.push({
            productId: product._id,
            variantId: variant._id,
            sellerId: product.sellerId,
            name: product.name,
            sku: variant.sku,
            variantName: variant.name,
            image: (product.images || [])[0] || "",
            qty,
            unitPrice: variant.price,
            fulfilment: "PLACED",
          });
        }
        const subtotal = lines.reduce((a, l) => a + l.qty * l.unitPrice, 0);
        const order = await Order.create({
          customerId: req.user._id,
          customerName: req.user.name,
          items: lines,
          subtotal,
          total: subtotal,
          address: String(address).trim(),
          note: note || "",
          idempotencyKey: key,
          status: "PLACED",
        });
        for (const l of lines) {
          const prod = await Product.findById(l.productId);
          await trackEvent({
            type: "purchase",
            productId: l.productId,
            sellerId: l.sellerId,
            userId: req.user._id,
            qty: l.qty,
            revenue: l.qty * l.unitPrice,
            category: prod?.category,
          });
        }
        return { order, replay: false };
      } catch (err) {
        for (const r of reserved.reverse()) {
          await Product.updateOne({ _id: r.productId, "variants._id": r.variantId }, { $inc: { "variants.$.stock": r.qty } });
        }
        throw err;
      }
    });
    res.status(result.replay ? 200 : 201).json({
      order: serializeOrder(result.order),
      replay: result.replay,
    });
  } catch (e) {
    if (e.code === 11000) {
      const existing = await Order.findOne({ customerId: req.user._id, idempotencyKey: req.body.idempotencyKey });
      if (existing) return res.json({ order: serializeOrder(existing), replay: true });
    }
    next(e);
  }
});

function serializeOrder(o) {
  const obj = o.toObject ? o.toObject() : o;
  return {
    id: String(obj._id),
    customerId: String(obj.customerId),
    customerName: obj.customerName,
    items: (obj.items || []).map((i) => ({
      id: String(i._id),
      productId: String(i.productId),
      variantId: String(i.variantId),
      sellerId: String(i.sellerId),
      name: i.name,
      sku: i.sku,
      variantName: i.variantName,
      image: i.image,
      qty: i.qty,
      unitPrice: i.unitPrice,
      fulfilment: i.fulfilment,
    })),
    subtotal: obj.subtotal,
    total: obj.total,
    address: obj.address,
    note: obj.note,
    status: obj.status,
    progress: fulfilmentPct(obj.items || []),
    createdAt: obj.createdAt,
  };
}

app.get("/api/orders", authRequired, roleRequired(ROLES.CUSTOMER), async (req, res, next) => {
  try {
    const orders = await Order.find({ customerId: req.user._id }).sort({ createdAt: -1 });
    res.json({ orders: orders.map(serializeOrder) });
  } catch (e) {
    next(e);
  }
});

app.get("/api/seller/store", authRequired, roleRequired(ROLES.SELLER), async (req, res, next) => {
  try {
    let store = await Store.findOne({ ownerId: req.user._id });
    if (!store) {
      store = await Store.create({ ownerId: req.user._id, name: `${req.user.name}'s Store`, description: "" });
      req.user.storeId = store._id;
      await req.user.save();
    }
    const productCount = await Product.countDocuments({ sellerId: req.user._id });
    res.json({
      store: { id: String(store._id), name: store.name, description: store.description },
      plan: planOf(req.user),
      productCount,
      held: req.user.status !== ACCOUNT.ACTIVE,
      holdReason: req.user.holdReason || "",
    });
  } catch (e) {
    next(e);
  }
});

app.patch("/api/seller/store", authRequired, roleRequired(ROLES.SELLER), sellerActionAllowed, async (req, res, next) => {
  try {
    const store = await Store.findOne({ ownerId: req.user._id });
    if (!store) throw httpError(404, "Store not found");
    if (req.body.name) store.name = String(req.body.name).trim();
    if (req.body.description !== undefined) store.description = String(req.body.description);
    await store.save();
    await Product.updateMany({ sellerId: req.user._id }, { $set: { storeName: store.name, sellerName: store.name } });
    res.json({ store: { id: String(store._id), name: store.name, description: store.description } });
  } catch (e) {
    next(e);
  }
});

app.post("/api/seller/plan", authRequired, roleRequired(ROLES.SELLER), sellerActionAllowed, async (req, res, next) => {
  try {
    const nextPlan = String(req.body.plan || "").toUpperCase();
    if (!PLANS[nextPlan]) throw httpError(400, "Unknown plan");
    const products = await Product.find({ sellerId: req.user._id });
    const limits = PLANS[nextPlan];
    if (products.length > limits.maxProducts) {
      throw httpError(409, `Cannot switch to ${limits.label}: you have ${products.length} products (max ${limits.maxProducts}). Archive extras first.`);
    }
    for (const p of products) {
      if ((p.variants || []).length > limits.maxVariants) {
        throw httpError(409, `Product "${p.name}" has too many variants for ${limits.label}`);
      }
      if ((p.images || []).length > limits.maxImages) {
        throw httpError(409, `Product "${p.name}" has too many images for ${limits.label}`);
      }
    }
    req.user.sellerPlan = nextPlan;
    await req.user.save();
    res.json({ user: publicUser(req.user) });
  } catch (e) {
    next(e);
  }
});

app.get("/api/seller/products", authRequired, roleRequired(ROLES.SELLER), async (req, res, next) => {
  try {
    const products = await Product.find({ sellerId: req.user._id }).sort({ updatedAt: -1 });
    res.json({ items: products.map((p) => shapeProduct(p, { includeHeld: true })), plan: planOf(req.user) });
  } catch (e) {
    next(e);
  }
});

function validateProductBody(body, plan, { isCreate, existing } = {}) {
  requireFields(body, ["name", "category", "description"]);
  if (!CATEGORIES.includes(body.category)) throw httpError(400, "Unknown category");
  const variants = Array.isArray(body.variants) ? body.variants : [];
  if (!variants.length) throw httpError(400, "At least one variant is required");
  if (variants.length > plan.maxVariants) throw httpError(403, `${plan.label} plan allows ${plan.maxVariants} variants per product`);
  const images = Array.isArray(body.images) ? body.images.filter(Boolean) : [];
  if (images.length > plan.maxImages) throw httpError(403, `${plan.label} plan allows ${plan.maxImages} images per product`);
  const cleanVariants = variants.map((v, i) => {
    if (!v.name || v.price === undefined || v.stock === undefined) throw httpError(400, `Variant ${i + 1} needs name, price, and stock`);
    const price = Number(v.price);
    const stock = Math.floor(Number(v.stock));
    if (price < 0 || Number.isNaN(price) || stock < 0 || Number.isNaN(stock)) throw httpError(400, "Invalid price or stock");
    return {
      sku: v.sku || undefined,
      name: String(v.name).trim(),
      price,
      stock,
      attributes: v.attributes || {},
      _id: v.id || v._id,
    };
  });
  return {
    name: String(body.name).trim(),
    category: body.category,
    description: String(body.description),
    images,
    specs: body.specs && typeof body.specs === "object" ? body.specs : {},
    variants: cleanVariants,
    isCreate,
    existing,
  };
}

app.post("/api/seller/products", authRequired, roleRequired(ROLES.SELLER), sellerActionAllowed, async (req, res, next) => {
  try {
    const plan = planOf(req.user);
    const count = await Product.countDocuments({ sellerId: req.user._id });
    if (count >= plan.maxProducts) throw httpError(403, `${plan.label} plan allows ${plan.maxProducts} products`);
    const store = await Store.findOne({ ownerId: req.user._id });
    const data = validateProductBody(req.body || {}, plan, { isCreate: true });
    data.variants.forEach((v, i) => {
      v.sku = v.sku || `SKU-${String(req.user._id).slice(-6)}-${Date.now()}-${i}`;
    });
    const product = await Product.create({
      sellerId: req.user._id,
      storeId: store._id,
      sellerName: store.name,
      storeName: store.name,
      sellerStatus: req.user.status,
      name: data.name,
      category: data.category,
      description: data.description,
      images: data.images.length ? data.images : [img(`p-${Date.now()}`)],
      specs: data.specs,
      variants: data.variants,
      active: true,
    });
    res.status(201).json({ product: shapeProduct(product, { includeHeld: true }) });
  } catch (e) {
    next(e);
  }
});

app.put("/api/seller/products/:id", authRequired, roleRequired(ROLES.SELLER), sellerActionAllowed, async (req, res, next) => {
  try {
    const product = await Product.findOne({ _id: req.params.id, sellerId: req.user._id });
    if (!product) throw httpError(404, "Product not found");
    if (product.onHold) throw httpError(403, "This product is on hold and cannot be edited until restored");
    const plan = planOf(req.user);
    const data = validateProductBody(req.body || {}, plan);
    product.name = data.name;
    product.category = data.category;
    product.description = data.description;
    product.images = data.images.length ? data.images : product.images;
    product.specs = data.specs;
    const nextVars = data.variants.map((v, i) => {
      const prev = v._id ? product.variants.id(v._id) : null;
      return {
        _id: prev?._id,
        sku: v.sku || prev?.sku || `SKU-${String(req.user._id).slice(-6)}-${Date.now()}-${i}`,
        name: v.name,
        price: v.price,
        stock: v.stock,
        attributes: v.attributes,
      };
    });
    product.variants = nextVars;
    await product.save();
    res.json({ product: shapeProduct(product, { includeHeld: true }) });
  } catch (e) {
    next(e);
  }
});

app.get("/api/seller/orders", authRequired, roleRequired(ROLES.SELLER), async (req, res, next) => {
  try {
    const orders = await Order.find({ "items.sellerId": req.user._id }).sort({ createdAt: -1 });
    const sliced = orders.map((o) => {
      const ser = serializeOrder(o);
      ser.items = ser.items.filter((i) => i.sellerId === String(req.user._id));
      ser.total = ser.items.reduce((a, i) => a + i.qty * i.unitPrice, 0);
      ser.progress = fulfilmentPct(ser.items);
      ser.status = orderStatusFromItems(ser.items);
      return ser;
    });
    res.json({ orders: sliced });
  } catch (e) {
    next(e);
  }
});

app.patch("/api/seller/orders/:orderId/items/:itemId", authRequired, roleRequired(ROLES.SELLER), sellerActionAllowed, async (req, res, next) => {
  try {
    const { fulfilment } = req.body || {};
    if (!FULFIL.includes(fulfilment) || fulfilment === "PLACED") throw httpError(400, "Invalid fulfilment state");
    const order = await Order.findOne({ _id: req.params.orderId, "items.sellerId": req.user._id });
    if (!order) throw httpError(404, "Order not found");
    const item = order.items.id(req.params.itemId);
    if (!item || String(item.sellerId) !== String(req.user._id)) throw httpError(404, "Line item not found");
    if (item.fulfilment === "CANCELLED") throw httpError(409, "Cancelled lines cannot be updated");
    const rank = { PLACED: 0, CONFIRMED: 1, PACKED: 2, SHIPPED: 3, DELIVERED: 4, CANCELLED: 5 };
    if (rank[fulfilment] < rank[item.fulfilment] && fulfilment !== "CANCELLED") {
      throw httpError(409, "Fulfilment cannot move backwards");
    }
    item.fulfilment = fulfilment;
    order.status = orderStatusFromItems(order.items);
    await order.save();
    res.json({ order: serializeOrder(order) });
  } catch (e) {
    next(e);
  }
});

app.get("/api/seller/analytics", authRequired, roleRequired(ROLES.SELLER), async (req, res, next) => {
  try {
    const plan = planOf(req.user);
    const { from, to } = parseRange(req.query, plan.analyticsDays);
    const products = await Product.find({ sellerId: req.user._id });
    const ids = products.map((p) => p._id);
    const metricsMap = await productMetrics(ids, from, to);
    const days = dayBuckets(from, to);
    const match = { sellerId: req.user._id, createdAt: { $gte: from, $lt: to } };
    const trend = await AnalyticsEvent.aggregate([
      { $match: { ...match, type: "purchase" } },
      { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } }, revenue: { $sum: "$revenue" }, orders: { $sum: 1 }, units: { $sum: "$qty" } } },
      { $sort: { _id: 1 } },
    ]);
    const interest = await AnalyticsEvent.aggregate([
      { $match: match },
      { $group: { _id: { day: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } }, type: "$type" }, n: { $sum: 1 } } },
    ]);
    const orders = await Order.find({ "items.sellerId": req.user._id, createdAt: { $gte: from, $lt: to } });
    const statusBreak = {};
    for (const o of orders) {
      for (const it of o.items) {
        if (String(it.sellerId) !== String(req.user._id)) continue;
        statusBreak[it.fulfilment] = (statusBreak[it.fulfilment] || 0) + 1;
      }
    }
    const productRows = products.map((p) => {
      const m = metricsMap[String(p._id)] || { impressions: 0, detail_view: 0, cart_add: 0, wishlist_add: 0, orders: 0, unitsSold: 0, revenue: 0 };
      const stock = p.variants.reduce((a, v) => a + v.stock, 0);
      const conv = m.impressions ? +(m.orders / m.impressions * 100).toFixed(2) : 0;
      const viewConv = m.detail_view ? +(m.cart_add / m.detail_view * 100).toFixed(2) : 0;
      return {
        product: shapeProduct(p, { includeHeld: true }),
        ...m,
        stock,
        lowStock: p.variants.filter((v) => v.stock <= 5).map((v) => ({ sku: v.sku, name: v.name, stock: v.stock })),
        conversionPct: conv,
        viewToCartPct: viewConv,
      };
    });
    const totals = productRows.reduce(
      (a, r) => {
        a.impressions += r.impressions;
        a.detail_view += r.detail_view;
        a.cart_add += r.cart_add;
        a.wishlist_add += r.wishlist_add;
        a.orders += r.orders;
        a.unitsSold += r.unitsSold;
        a.revenue += r.revenue;
        return a;
      },
      { impressions: 0, detail_view: 0, cart_add: 0, wishlist_add: 0, orders: 0, unitsSold: 0, revenue: 0 }
    );
    const interestSeries = {};
    for (const t of EVENT_TYPES) {
      const rows = interest.filter((i) => i._id.type === t).map((i) => ({ _id: i._id.day, value: i.n }));
      interestSeries[t] = fillSeries(days, rows);
    }
    res.json({
      range: { from, to: new Date(to.getTime() - 1), maxDays: plan.analyticsDays, plan: plan.id },
      totals,
      conversionPct: totals.impressions ? +(totals.orders / totals.impressions * 100).toFixed(2) : 0,
      statusBreakdown: statusBreak,
      revenueTrend: fillSeries(
        days,
        trend.map((t) => ({ _id: t._id, value: t.revenue }))
      ),
      unitsTrend: fillSeries(
        days,
        trend.map((t) => ({ _id: t._id, value: t.units }))
      ),
      interestSeries,
      products: productRows,
      inventoryAttention: productRows.filter((r) => r.lowStock.length || r.stock === 0),
      usage: { products: products.length, maxProducts: plan.maxProducts, plan: plan.label },
    });
  } catch (e) {
    next(e);
  }
});

app.get("/api/admin/overview", authRequired, roleRequired(ROLES.ADMIN), async (req, res, next) => {
  try {
    const { from, to } = parseRange(req.query, 365);
    const [customers, sellers, heldUsers, products, heldProducts, orders] = await Promise.all([
      User.countDocuments({ role: ROLES.CUSTOMER }),
      User.countDocuments({ role: ROLES.SELLER }),
      User.countDocuments({ status: ACCOUNT.HELD }),
      Product.countDocuments(),
      Product.countDocuments({ onHold: true }),
      Order.countDocuments({ createdAt: { $gte: from, $lt: to } }),
    ]);
    const activeCustomers = await User.countDocuments({ role: ROLES.CUSTOMER, status: ACCOUNT.ACTIVE });
    const activeSellers = await User.countDocuments({ role: ROLES.SELLER, status: ACCOUNT.ACTIVE });
    const heldSellers = await User.countDocuments({ role: ROLES.SELLER, status: ACCOUNT.HELD });
    const days = dayBuckets(from, to);
    const sales = await AnalyticsEvent.aggregate([
      { $match: { type: "purchase", createdAt: { $gte: from, $lt: to } } },
      { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } }, revenue: { $sum: "$revenue" }, orders: { $sum: 1 }, units: { $sum: "$qty" } } },
    ]);
    const byCategory = await AnalyticsEvent.aggregate([
      { $match: { type: "purchase", createdAt: { $gte: from, $lt: to } } },
      { $group: { _id: "$category", revenue: { $sum: "$revenue" }, units: { $sum: "$qty" } } },
      { $sort: { revenue: -1 } },
    ]);
    const bySeller = await AnalyticsEvent.aggregate([
      { $match: { type: "purchase", createdAt: { $gte: from, $lt: to } } },
      { $group: { _id: "$sellerId", revenue: { $sum: "$revenue" }, units: { $sum: "$qty" }, orders: { $sum: 1 } } },
      { $sort: { revenue: -1 } },
      { $limit: 12 },
    ]);
    const sellerIds = bySeller.map((s) => s._id).filter(Boolean);
    const sellerDocs = await User.find({ _id: { $in: sellerIds } });
    const storeDocs = await Store.find({ ownerId: { $in: sellerIds } });
    const sellerName = Object.fromEntries(sellerDocs.map((u) => [String(u._id), u.name]));
    const storeName = Object.fromEntries(storeDocs.map((s) => [String(s.ownerId), s.name]));
    const revenueTotal = sales.reduce((a, s) => a + s.revenue, 0);
    res.json({
      range: { from, to: new Date(to.getTime() - 1) },
      totals: {
        customers,
        sellers,
        activeCustomers,
        activeSellers,
        heldAccounts: heldUsers,
        heldSellers,
        products,
        productsOnHold: heldProducts,
        orders,
        revenue: revenueTotal,
      },
      revenueTrend: fillSeries(
        days,
        sales.map((s) => ({ _id: s._id, value: s.revenue }))
      ),
      orderTrend: fillSeries(
        days,
        sales.map((s) => ({ _id: s._id, value: s.orders }))
      ),
      byCategory,
      bySeller: bySeller.map((s) => ({
        sellerId: String(s._id),
        name: storeName[String(s._id)] || sellerName[String(s._id)] || "Unknown",
        revenue: s.revenue,
        units: s.units,
        orders: s.orders,
      })),
    });
  } catch (e) {
    next(e);
  }
});

app.get("/api/admin/users", authRequired, roleRequired(ROLES.ADMIN), async (req, res, next) => {
  try {
    const role = req.query.role;
    const filter = {};
    if (role) filter.role = role;
    const users = await User.find(filter).sort({ createdAt: -1 }).select("-passwordHash");
    res.json({ users: users.map(publicUser) });
  } catch (e) {
    next(e);
  }
});

app.post("/api/admin/users/:id/hold", authRequired, roleRequired(ROLES.ADMIN), async (req, res, next) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) throw httpError(404, "User not found");
    if (user.role === ROLES.ADMIN) throw httpError(400, "Administrator accounts cannot be held from this screen");
    user.status = ACCOUNT.HELD;
    user.holdReason = String(req.body.reason || "Held by administrator");
    user.heldAt = new Date();
    await user.save();
    if (user.role === ROLES.SELLER) {
      await Product.updateMany({ sellerId: user._id }, { $set: { sellerStatus: ACCOUNT.HELD } });
    }
    res.json({ user: publicUser(user) });
  } catch (e) {
    next(e);
  }
});

app.post("/api/admin/users/:id/restore", authRequired, roleRequired(ROLES.ADMIN), async (req, res, next) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) throw httpError(404, "User not found");
    user.status = ACCOUNT.ACTIVE;
    user.holdReason = "";
    user.heldAt = undefined;
    await user.save();
    if (user.role === ROLES.SELLER) {
      await Product.updateMany({ sellerId: user._id }, { $set: { sellerStatus: ACCOUNT.ACTIVE } });
    }
    res.json({ user: publicUser(user) });
  } catch (e) {
    next(e);
  }
});

app.get("/api/admin/products", authRequired, roleRequired(ROLES.ADMIN), async (req, res, next) => {
  try {
    const products = await Product.find().sort({ updatedAt: -1 });
    res.json({ items: products.map((p) => shapeProduct(p, { includeHeld: true })) });
  } catch (e) {
    next(e);
  }
});

app.post("/api/admin/products/:id/hold", authRequired, roleRequired(ROLES.ADMIN), async (req, res, next) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) throw httpError(404, "Product not found");
    product.onHold = true;
    product.holdReason = String(req.body.reason || "Held by administrator");
    await product.save();
    res.json({ product: shapeProduct(product, { includeHeld: true }) });
  } catch (e) {
    next(e);
  }
});

app.post("/api/admin/products/:id/restore", authRequired, roleRequired(ROLES.ADMIN), async (req, res, next) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) throw httpError(404, "Product not found");
    product.onHold = false;
    product.holdReason = "";
    await product.save();
    res.json({ product: shapeProduct(product, { includeHeld: true }) });
  } catch (e) {
    next(e);
  }
});

app.get("/api/admin/ai-usage", authRequired, roleRequired(ROLES.ADMIN), async (req, res, next) => {
  try {
    const { from, to } = parseRange(req.query, 365);
    const match = { createdAt: { $gte: from, $lt: to } };
    const days = dayBuckets(from, to);
    const totals = await AiLog.aggregate([
      { $match: match },
      {
        $group: {
          _id: { provider: "$provider", success: "$success" },
          count: { $sum: 1 },
          tokens: { $sum: "$totalTokens" },
          latency: { $avg: "$latencyMs" },
        },
      },
    ]);
    const byModel = await AiLog.aggregate([
      { $match: match },
      { $group: { _id: { provider: "$provider", model: "$model" }, count: { $sum: 1 }, tokens: { $sum: "$totalTokens" } } },
    ]);
    const trend = await AiLog.aggregate([
      { $match: match },
      { $group: { _id: { day: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } }, provider: "$provider" }, count: { $sum: 1 } } },
    ]);
    const recent = await AiLog.find(match).sort({ createdAt: -1 }).limit(50).lean();
    const geminiTrend = fillSeries(
      days,
      trend.filter((t) => t._id.provider === "gemini").map((t) => ({ _id: t._id.day, value: t.count }))
    );
    const groqTrend = fillSeries(
      days,
      trend.filter((t) => t._id.provider === "groq").map((t) => ({ _id: t._id.day, value: t.count }))
    );
    res.json({
      range: { from, to: new Date(to.getTime() - 1) },
      totals,
      byModel,
      geminiTrend,
      groqTrend,
      recent: recent.map((r) => ({
        id: String(r._id),
        provider: r.provider,
        model: r.model,
        success: r.success,
        statusCode: r.statusCode,
        error: r.error,
        promptTokens: r.promptTokens,
        completionTokens: r.completionTokens,
        totalTokens: r.totalTokens,
        latencyMs: r.latencyMs,
        createdAt: r.createdAt,
      })),
    });
  } catch (e) {
    next(e);
  }
});

app.post("/api/ai/assistant", authOptional, async (req, res, next) => {
  try {
    const { message, history, provider } = req.body || {};
    if (!message || String(message).trim().length < 2) throw httpError(400, "Enter a product question");
    const who = req.user ? String(req.user._id) : req.ip;
    if (!aiRateOk(who)) throw httpError(429, "Too many assistant requests. Wait a few seconds and try again.");
    const catalogue = await catalogueContext();
    const system = [
      "You are the Anibros Market product assistant.",
      "Answer only from the JSON catalogue below. It already excludes held sellers and held products.",
      "Never invent specifications, prices, stock, colours, or accessories that are not in the catalogue.",
      "If a shopper asks for something not listed, say it is not in the current catalogue.",
      "Support follow-up questions using chat history and compare products only with listed fields.",
      "Keep answers concise and cite product names and variant prices in INR.",
      "CATALOGUE_JSON:",
      JSON.stringify(catalogue),
    ].join("\n");
    const hist = Array.isArray(history) ? history.slice(-8) : [];
    const msgs = hist
      .filter((m) => m && m.content && (m.role === "user" || m.role === "assistant"))
      .map((m) => ({ role: m.role, content: String(m.content).slice(0, 4000) }));
    msgs.push({ role: "user", content: String(message).slice(0, 4000) });

    const preferred = String(provider || "gemini").toLowerCase() === "groq" ? "groq" : "gemini";
    const fallback = preferred === "groq" ? "gemini" : "groq";
    const providers = [preferred, fallback];

    let last = null;
    for (let i = 0; i < providers.length; i++) {
      const use = providers[i];
      let result;
      try {
        result = use === "groq" ? await callGroq(system, msgs) : await callGemini(system, msgs);
      } catch (err) {
        result = {
          ok: false,
          statusCode: err.status || 502,
          text: "",
          error: err.message || "Provider call failed",
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          latencyMs: 0,
          model: use === "groq" ? GROQ_MODEL : GEMINI_MODEL,
          rateLimited: err.status === 429,
        };
      }
      await logAi({
        provider: use,
        model: result.model,
        userId: req.user?._id,
        success: !!result.ok,
        statusCode: result.statusCode,
        error: result.error || "",
        promptTokens: result.promptTokens,
        completionTokens: result.completionTokens,
        totalTokens: result.totalTokens,
        latencyMs: result.latencyMs,
      });
      if (result.ok) {
        return res.json({
          reply: result.text,
          provider: use,
          model: result.model,
          latencyMs: result.latencyMs,
          fallbackUsed: use !== preferred,
        });
      }
      last = { ...result, provider: use };
      // Try fallback on missing key, provider error, or rate limit.
    }

    if (last?.rateLimited) throw httpError(429, `${last.provider} rate limit reached. Try again shortly.`);
    if (last?.statusCode === 503) throw httpError(503, last.error || "AI provider keys are not configured");
    throw httpError(502, last?.error || "Assistant provider failed");
  } catch (e) {
    next(e);
  }
});

app.post("/api/cart/validate", authOptional, async (req, res, next) => {
  try {
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    const lines = [];
    for (const raw of items) {
      const p = await Product.findById(raw.productId);
      if (!p || p.onHold || p.sellerStatus !== ACCOUNT.ACTIVE) {
        lines.push({ ...raw, available: false, reason: "Unavailable" });
        continue;
      }
      const v = p.variants.id(raw.variantId);
      if (!v) {
        lines.push({ ...raw, available: false, reason: "Variant missing" });
        continue;
      }
      const qty = Math.max(1, Math.floor(Number(raw.qty) || 1));
      lines.push({
        productId: String(p._id),
        variantId: String(v._id),
        name: p.name,
        variantName: v.name,
        sku: v.sku,
        image: (p.images || [])[0],
        unitPrice: v.price,
        stock: v.stock,
        qty: Math.min(qty, v.stock),
        available: v.stock > 0,
        reason: v.stock < qty ? "Quantity reduced to stock" : "",
        sellerName: p.storeName,
      });
    }
    res.json({ items: lines });
  } catch (e) {
    next(e);
  }
});

app.use((err, _req, res, _next) => {
  const status = err.status || (err.name === "ValidationError" ? 400 : 500);
  if (status >= 500) console.error(err);
  res.status(status).json({ error: err.message || "Server error", details: err.extra || undefined });
});

async function main() {
  await mongoose.connect(MONGODB_URI);
  console.log("MongoDB connected");
  const forceSeed = process.argv.includes("--seed");
  if (SEED_ON_START || forceSeed) await seed();
  if (forceSeed && !process.argv.includes("--serve")) {
    await mongoose.disconnect();
    return;
  }
  app.listen(PORT, () => {
    console.log(`AD marketplace listening on http://localhost:${PORT}`);
  });
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  app,
  seed,
  PLANS,
  DEMO,
  // Exported for tests / maintenance
  parseRange,
  sellerVisibleFilter,
  shapeProduct,
  orderStatusFromItems,
  fulfilmentPct,
  publicUser,
  planOf,
  validEmail,
  fillSeries,
  dayBuckets,
};
