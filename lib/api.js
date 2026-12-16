const express = require("express");

const i18n = require("./i18n");
const { statements, castVote, castCommentVote, fileReport, addComment, postVotesByDevice, commentVotesByDevice } = require("./db");
const storage = require("./storage");
const { sendReportNotification, queueHeldAlert } = require("./mail");
const moderation = require("./moderation");
const ai = require("./ai");
const { getOrigin, getTotalVisits, getDailyUpload, daysSince, toIsoUtc } = require("./util");
const { getClientIp } = require("./ip");
const { createRateLimiter } = require("./rateLimit");
const device = require("./device");
const push = require("./push");
const subscribers = require("./subscribers");
const { serializePost } = require("./serialize");
const { inputPaused } = require("./pause");
const { uploadsPaused, upload, classifyUploadError } = require("./upload");
const donations = require("./donations");
const marketplaceApi = require("./marketplaceApi");
const posts = require("./posts");
const safety = require("./safety");

const { autoWrapAsync } = require("./asyncRoutes");

// Must run before any route is registered on this router.
const router = autoWrapAsync(express.Router());

const DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

/** Route ids, or null when the segment is not a whole positive number.
 *
 * Number("abc") is NaN and Number("1.5") is 1.5, and Postgres rejects both
 * on an integer column - so an id like that reached the database and came
 * back as a 500 rather than a "not found". */
function idFrom(value) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}
const REPORT_REASONS = ["spam", "inappropriate", "harassment", "copyright", "other"];

function getLangParam(req) {
  return req.query.lang === "sl" ? "sl" : "en";
}

/** The caller's device id, or null when absent/malformed. Reads never
 * require it - it only unlocks the my_vote field. */
function getDeviceId(req) {
  const raw = req.headers["x-device-id"];
  return typeof raw === "string" && DEVICE_ID_RE.test(raw) ? raw : null;
}

/** Serializes a list of posts, attaching each one's my_vote in a single
 * batched lookup. Returns plain posts (no my_vote key) when there's no
 * device id to answer for. */
async function serializePosts(rows, origin, deviceId) {
  if (!deviceId) return rows.map((row) => serializePost(row, origin));
  const votes = await postVotesByDevice(rows.map((r) => r.id), deviceId);
  return rows.map((row) => serializePost(row, origin, votes.get(row.id) ?? 0));
}

// CORS + no-cache for the whole API, ahead of every route below.
router.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
  // Authorization is the marketplace's bearer token. Safe beside the
  // wildcard origin because it is never a cookie: a page on another site
  // can't make a browser attach it.
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Device-Id, Authorization");
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// ---------------------------------------------------------------- reads ---

router.get("/feed", async (req, res) => {
  const lang = getLangParam(req);
  const copy = i18n[lang];
  const origin = getOrigin(req);

  const deviceId = getDeviceId(req);
  const latest = await statements.latestUpload.get();
  const posts = await serializePosts(await statements.newestUploads.all(4), origin, deviceId);
  const top = await serializePosts(await statements.topUploadsAllTime.all(3), origin, deviceId);
  const dailyRow = await getDailyUpload();

  res.json({
    stats: {
      visits: await getTotalVisits(),
      uploads: (await statements.totalUploads.get()).count,
      days_since_last: daysSince(latest?.created_at)
    },
    quote: (() => { const q = ai.getQuotes(lang); return q[Math.floor(Math.random() * q.length)]; })(),
    daily: dailyRow ? (await serializePosts([dailyRow], origin, deviceId))[0] : null,
    posts,
    top
  });
});

router.get("/posts", async (req, res) => {
  const origin = getOrigin(req);

  let perPage = Number.parseInt(req.query.per_page, 10);
  if (!Number.isFinite(perPage) || perPage < 1) perPage = 24;
  perPage = Math.min(perPage, 50);

  let page = Number.parseInt(req.query.page, 10);
  if (!Number.isFinite(page) || page < 1) page = 1;
  const offset = (page - 1) * perPage;

  const sort = ["newest", "top", "featured", "pinned"].includes(req.query.sort) ? req.query.sort : "newest";
  const statement = {
    newest: statements.pagedUploadsNewestApi,
    top: statements.pagedUploadsTop,
    featured: statements.pagedUploadsFeatured,
    pinned: statements.pagedUploadsPinned
  }[sort];

  const rows = await statement.all(perPage + 1, offset);
  const hasNext = rows.length > perPage;
  const items = await serializePosts(rows.slice(0, perPage), origin, getDeviceId(req));

  res.json({ items, page, per_page: perPage, has_next: hasNext });
});

router.get("/posts/:id", async (req, res) => {
  const id = idFrom(req.params.id);
  const post = id === null ? null : await statements.uploadByIdPublic.get(id);
  if (!post) return res.status(404).json({ error: "Post not found." });
  res.json((await serializePosts([post], getOrigin(req), getDeviceId(req)))[0]);
});

/** Hands out a server-signed device id. The website calls this once and
 * keeps the result in localStorage; the app can adopt it whenever it
 * ships an update. Rate limited because minting is the one way to get a
 * valid id, so bulk-minting is the obvious way around signing. */
const deviceMintRateLimit = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 10,
  keyFn: (req) => getClientIp(req),
  message: "Too many device registrations from this address."
});

router.post("/device", deviceMintRateLimit, (req, res) => {
  res.json({ device_id: device.mintDeviceId() });
});

// ------------------------------------------------------- notifications ---

const pushRateLimit = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 30,
  keyFn: (req) => getClientIp(req),
  message: "Too many registration attempts from this address."
});

// FCM tokens are long and opaque; this only rejects the obviously wrong.
const PUSH_TOKEN_RE = /^[A-Za-z0-9_:.\-]{32,4096}$/;

/** Registering succeeds even when FCM is not configured yet, so the app
 * can ship before the credentials exist - every install registered in
 * the meantime gets the first notification once they do. */
router.post("/push/register", pushRateLimit, async (req, res) => {
  const token = String(req.body?.token || "");
  if (!PUSH_TOKEN_RE.test(token)) return res.status(400).json({ error: "A valid token is required." });

  await push.registerDevice({
    token,
    platform: req.body?.platform,
    lang: req.body?.lang
  });
  res.json({ ok: true, delivery_enabled: push.isConfigured() });
});

router.post("/push/unregister", pushRateLimit, async (req, res) => {
  const token = String(req.body?.token || "");
  if (!token) return res.status(400).json({ error: "A token is required." });
  await push.unregisterDevice(token);
  res.json({ ok: true });
});

const subscribeRateLimit = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 5,
  keyFn: (req) => getClientIp(req),
  message: "Too many subscription attempts from this address."
});

/** Answers the same way whether the address is new, pending or already
 * confirmed - which of those it is would tell a stranger who is on the
 * list. */
router.post("/subscribe", subscribeRateLimit, async (req, res) => {
  const copy = i18n[getLangParam(req)];
  const result = await subscribers.requestSubscription({
    email: req.body?.email,
    lang: getLangParam(req)
  });

  if (!result.ok) {
    const message =
      result.reason === "invalid" ? copy.subscribeInvalid
      : result.reason === "unconfigured" ? copy.subscribeUnavailable
      : copy.subscribeFailed;
    return res.status(result.reason === "invalid" ? 400 : 503).json({ error: message });
  }
  res.json({ ok: true, message: copy.subscribePending });
});

/** Bowing to the cap. Rate limited like every other public write: it is
 * an unauthenticated counter, and an unauthenticated counter with no limit
 * is a number that means nothing by morning. */
const capRateLimit = createRateLimiter({
  windowMs: 60 * 1000,
  max: 20,
  keyFn: (req) => getClientIp(req),
  message: "The cap is receiving someone else. Wait your turn."
});

router.post("/cap/worship", refuseInputWhilePaused, capRateLimit, async (req, res) => {
  const row = await statements.worshipCap.get();
  res.json({ count: row?.value ?? 0 });
});

router.get("/random-phrase", (req, res) => {
  const phrases = ai.getPhrases(getLangParam(req));
  res.json({ phrase: phrases[Math.floor(Math.random() * phrases.length)] });
});

// --------------------------------------------------------------- upload ---

/** Before multer, so a paused site never even writes the file to disk. */
function refuseWhilePaused(req, res, next) {
  if (!uploadsPaused()) return next();
  const copy = i18n[getLangParam(req)];
  res.status(503).json({ error: inputPaused() ? copy.inputPaused : copy.uploadsPaused, code: "uploads_paused" });
}

/** INPUT_PAUSED: comments, votes and cap worship. See lib/pause.js. */
function refuseInputWhilePaused(req, res, next) {
  if (!inputPaused()) return next();
  res.status(503).json({ error: i18n[getLangParam(req)].inputPaused, code: "input_paused" });
}

/** Before multer, so a device or address that has used its posts for the
 * hour is refused before it sends the file. See lib/posts.js. */
async function reserveUploadSlot(req, res, next) {
  req.sender = safety.who(req, { deviceId: getDeviceId(req) });
  const matchedBan = await safety.bannedKey(req.sender);
  if (matchedBan) {
    await safety.recordRefusal(req.sender, { kind: "post", outcome: "banned", detail: matchedBan });
    return res.status(403).json({ error: i18n[getLangParam(req)].banned, code: "banned" });
  }
  req.uploadKeys = posts.quotaKeys(req, getDeviceId(req));
  const wait = posts.reserveUpload(req.uploadKeys);
  if (!wait) return next();
  await safety.recordRefusal(req.sender, { kind: "post", outcome: "rate_limited", detail: `retry ${wait}s` });
  res.setHeader("Retry-After", String(wait));
  res.status(429).json({ error: posts.quotaMessage(getLangParam(req), wait), code: "rate_limited", retry_after_seconds: wait });
}

router.post("/posts", refuseWhilePaused, reserveUploadSlot, upload.single("image"), async (req, res) => {
  const lang = getLangParam(req);
  const result = await posts.createPost({
    file: req.file,
    title: req.body.title,
    description: req.body.description,
    poster: req.body.poster,
    lang,
    sender: req.sender
  });
  if (!result.counts) posts.releaseUpload(req.uploadKeys);
  if (!result.ok) return res.status(result.status).json({ error: result.message, code: result.code });
  // Saved but not public until the admin approves it: there is no post to
  // show yet, so the app gets a message instead of a post object.
  if (result.held) return res.status(202).json({ status: "held", message: i18n[lang].uploadHeld });
  // Brand new post - the uploader hasn't voted on it yet. Mirrors the
  // comment-create response so both write paths answer the same question.
  const deviceId = getDeviceId(req);
  res.status(201).json(serializePost(result.post, getOrigin(req), deviceId ? 0 : undefined));
});

// ---------------------------------------------------------------- votes ---

/** Shared guard for the two vote endpoints. Returns a response when the
 * device is refused, or null when it may proceed.
 *
 * Two separate questions: is this id one we issued (only asked when
 * REQUIRE_SIGNED_DEVICE_ID is on, so the existing app keeps working), and
 * has this address already voted from too many different devices. */
function checkDevice(req, res, deviceId) {
  if (!device.deviceIdAcceptable(deviceId)) {
    return res.status(400).json({
      error: "This device is not registered. Call POST /api/v1/device to get an id.",
      code: "device_id_unsigned"
    });
  }

  const verdict = device.registerDevice(getClientIp(req), deviceId);
  if (!verdict.ok) {
    res.setHeader("Retry-After", String(verdict.retryAfter));
    return res.status(429).json({
      error: "Too many different devices voting from this address.",
      retry_after_seconds: verdict.retryAfter
    });
  }
  return null;
}

const voteRateLimit = createRateLimiter({
  windowMs: 60 * 1000,
  max: 60,
  keyFn: (req) => getClientIp(req),
  message: "Too many votes from this address. Slow down."
});

router.post("/posts/:id/vote", refuseInputWhilePaused, voteRateLimit, async (req, res) => {
  const postId = idFrom(req.params.id);
  const post = await statements.uploadByIdPublic.get(postId);
  if (!post) return res.status(404).json({ error: "Post not found." });

  const deviceId = req.headers["x-device-id"];
  if (typeof deviceId !== "string" || !DEVICE_ID_RE.test(deviceId)) {
    return res.status(400).json({ error: "Missing or invalid X-Device-Id header." });
  }
  const rejection = checkDevice(req, res, deviceId);
  if (rejection) return rejection;

  const value = req.body?.value;
  if (value !== 1 && value !== -1 && value !== 0) {
    return res.status(400).json({ error: "value must be 1, -1, or 0." });
  }

  await castVote(postId, deviceId, value);
  const updated = await statements.uploadByIdPublic.get(postId);
  // The device is known here by definition, so my_vote is always present -
  // it echoes back exactly what was just stored.
  res.json(serializePost(updated, getOrigin(req), value));
});

// --------------------------------------------------------------- report ---

// Required by Google Play's User Generated Content policy and Apple's
// Guideline 1.2: apps with UGC need an in-app way to flag objectionable
// content. Unlike votes, no X-Device-Id is required - multiple reports
// from the same device are a legitimate stronger signal, not abuse; the
// per-IP rate limit below is what stops actual flooding.
const reportRateLimit = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 20,
  keyFn: (req) => getClientIp(req),
  message: "Too many reports from this address. Try again later."
});

router.post("/posts/:id/report", reportRateLimit, async (req, res) => {
  const postId = idFrom(req.params.id);
  const post = await statements.uploadByIdPublic.get(postId);
  if (!post) return res.status(404).json({ error: "Post not found." });

  const reason = req.body?.reason;
  if (!REPORT_REASONS.includes(reason)) {
    return res.status(400).json({ error: `reason must be one of: ${REPORT_REASONS.join(", ")}.` });
  }

  const details = typeof req.body?.details === "string" ? req.body.details.trim().slice(0, 500) : "";

  await fileReport(postId, reason, details);
  res.status(201).json({ ok: true });

  // Fire-and-forget, after the response is already sent - a slow or
  // misconfigured mail server should never make the reporter wait.
  sendReportNotification({ post, reason, details }).catch(() => {});
});

// -------------------------------------------------------------- comments ---

const commentRateLimit = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 15,
  keyFn: (req) => getClientIp(req),
  message: "Too many comments from this address. Give it a minute."
});

function serializeComment(row, myVote) {
  const comment = {
    id: row.id,
    post_id: row.post_id,
    body: row.body,
    created_at: toIsoUtc(row.created_at),
    upvotes: row.upvotes || 0,
    downvotes: row.downvotes || 0
  };
  // Same contract as posts: omitted, not zeroed, when the caller is anonymous.
  if (myVote !== undefined) comment.my_vote = myVote;
  return comment;
}

router.get("/posts/:id/comments", async (req, res) => {
  const postId = idFrom(req.params.id);
  if (!(await statements.uploadByIdPublic.get(postId))) {
    return res.status(404).json({ error: "Post not found." });
  }

  let perPage = Number.parseInt(req.query.per_page, 10);
  if (!Number.isFinite(perPage) || perPage < 1) perPage = 50;
  perPage = Math.min(perPage, 100);
  let page = Number.parseInt(req.query.page, 10);
  if (!Number.isFinite(page) || page < 1) page = 1;

  // Default stays oldest-first: a comment thread is a conversation, and
  // reading order is the sane default. sort=top is opt-in for long threads.
  const sort = req.query.sort === "top" ? "top" : "oldest";
  const statement = sort === "top" ? statements.commentsForPostTop : statements.commentsForPost;

  const total = (await statements.countCommentsForPost.get(postId)).count;
  const rows = await statement.all(postId, perPage + 1, (page - 1) * perPage);
  const items = rows.slice(0, perPage);

  const deviceId = getDeviceId(req);
  const votes = deviceId ? await commentVotesByDevice(items.map((r) => r.id), deviceId) : null;

  res.json({
    items: items.map((row) => serializeComment(row, votes ? votes.get(row.id) ?? 0 : undefined)),
    page,
    per_page: perPage,
    total,
    sort,
    has_next: rows.length > perPage
  });
});

/** Beside the per-address limit: one phone cannot post more than this by
 * hopping between networks. Clients that send no device id get only the
 * address limit, as before. */
const commentDeviceRateLimit = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 10,
  keyFn: (req) => getDeviceId(req) || `ip:${getClientIp(req)}`,
  message: "Too many comments. Give it a minute."
});

router.post("/posts/:id/comments", refuseInputWhilePaused, commentRateLimit, commentDeviceRateLimit, async (req, res) => {
  const postId = idFrom(req.params.id);
  const post = await statements.uploadByIdPublic.get(postId);
  if (!post) {
    return res.status(404).json({ error: "Post not found." });
  }

  const body = typeof req.body?.body === "string" ? req.body.body.trim() : "";
  if (!body) return res.status(400).json({ error: "Comment body is required." });
  if (body.length > 1000) return res.status(400).json({ error: "Comment is too long (max 1000 characters)." });

  // Optional: used only to let a client recognise its own comments. Not
  // identity, not auth - comments stay anonymous either way.
  const rawDevice = req.headers["x-device-id"];
  const deviceId = typeof rawDevice === "string" && DEVICE_ID_RE.test(rawDevice) ? rawDevice : null;

  const copy = i18n[getLangParam(req)];
  const sender = safety.who(req, { deviceId });
  const matchedBan = await safety.bannedKey(sender);
  if (matchedBan) {
    await safety.recordRefusal(sender, { kind: "comment", outcome: "banned", detail: matchedBan });
    return res.status(403).json({ error: copy.banned, code: "banned" });
  }
  if (await statements.recentSameComment.get(postId, body)) {
    console.warn(`[comment] refused (duplicate on post #${postId}) | ${safety.describeSender(sender)}`);
    await safety.record(sender, { kind: "comment", outcome: "duplicate" });
    return res.status(409).json({ error: copy.commentDuplicate, code: "duplicate" });
  }

  const scan = await moderation.scanComment({ body, postTitle: post.title });
  const held = scan.verdict === "hold";
  const created = await addComment(postId, body, deviceId, { moderation: held ? scan.reason : null });
  await safety.record(sender, { kind: "comment", targetId: created.id, outcome: held ? "held" : "published" });
  if (held) {
    console.warn(`[comments] held comment ${created.id} for review: ${scan.reason}`);
    queueHeldAlert({ kind: "comment", id: created.id, title: body, reason: scan.reason });
    return res.status(202).json({ status: "held", message: copy.commentHeld });
  }
  // Brand new comment - the author necessarily hasn't voted on it yet.
  res.status(201).json(serializeComment(created, deviceId ? 0 : undefined));
});

router.post("/comments/:id/vote", refuseInputWhilePaused, voteRateLimit, async (req, res) => {
  const commentId = idFrom(req.params.id);
  const comment = await statements.commentById.get(commentId);
  if (!comment || comment.hidden) return res.status(404).json({ error: "Comment not found." });

  const deviceId = req.headers["x-device-id"];
  if (typeof deviceId !== "string" || !DEVICE_ID_RE.test(deviceId)) {
    return res.status(400).json({ error: "Missing or invalid X-Device-Id header." });
  }
  const rejection = checkDevice(req, res, deviceId);
  if (rejection) return rejection;

  const value = req.body?.value;
  if (value !== 1 && value !== -1 && value !== 0) {
    return res.status(400).json({ error: "value must be 1, -1, or 0." });
  }

  res.json(serializeComment(await castCommentVote(commentId, deviceId, value), value));
});

router.post("/comments/:id/report", reportRateLimit, async (req, res) => {
  const commentId = idFrom(req.params.id);
  const comment = await statements.commentById.get(commentId);
  if (!comment || comment.hidden) return res.status(404).json({ error: "Comment not found." });

  const reason = req.body?.reason;
  if (!REPORT_REASONS.includes(reason)) {
    return res.status(400).json({ error: `reason must be one of: ${REPORT_REASONS.join(", ")}.` });
  }
  const details = typeof req.body?.details === "string" ? req.body.details.trim().slice(0, 500) : "";

  // Counted against the parent post, so a thread full of reported
  // comments still surfaces in the admin's reported filter.
  await fileReport(comment.post_id, reason, details, commentId);
  res.status(201).json({ ok: true });

  const post = await statements.uploadByIdAny.get(comment.post_id);
  if (post) {
    sendReportNotification({
      post,
      reason,
      details: `[comment #${commentId}] ${comment.body.slice(0, 200)}${details ? ` - ${details}` : ""}`
    }).catch(() => {});
  }
});

// ------------------------------------------------------------ donations ---

router.post("/donations/stripe/session", async (req, res, next) => {
  try {
    const tierId = req.body?.tier_id;
    const url = await donations.createStripeCheckoutSession(tierId, getOrigin(req));
    res.json({ url });
  } catch (err) {
    next(err);
  }
});

router.post("/donations/apple/verify", async (req, res, next) => {
  try {
    await donations.verifyAppleReceipt({ productId: req.body?.product_id, token: req.body?.token });
    res.sendStatus(200);
  } catch (err) {
    next(err);
  }
});

router.post("/donations/google/verify", async (req, res, next) => {
  try {
    await donations.verifyGoogleReceipt({ productId: req.body?.product_id, token: req.body?.token });
    res.sendStatus(200);
  } catch (err) {
    next(err);
  }
});

// Note: POST /api/v1/webhooks/stripe is mounted directly on the app, ahead
// of express.json(), because Stripe's signature check needs the raw body -
// see server.js.

// ---------------------------------------------------------- marketplace ---

// Last among the routes, so nothing above can be shadowed by it.
router.use(marketplaceApi);

/** Unknown API paths used to fall through to the website's 404 redirect,
 * which handed an API client an HTML page. The app reads "not JSON" as
 * "this server has no marketplace yet", so a JSON 404 here is also what
 * keeps that check honest. */
router.use((req, res) => {
  res.status(404).json({ error: i18n[getLangParam(req)].apiErrNotFound, code: "not_found" });
});

// ---------------------------------------------------------- error tail ---

/** Only errors we raised deliberately carry a status, and only those are
 * safe to describe to the client.
 *
 * This used to default to 400 and echo err.message verbatim, which had
 * three consequences: a database failure was reported as if the caller had
 * made a bad request, the raw message leaked internals (a bad post id
 * answered with `invalid input syntax for type integer: "NaN"`, naming the
 * engine and the column type), and because 400 is under the logging
 * threshold those errors were never written to the log at all - the one
 * class of failure most worth seeing. */
router.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  // multer rejects the request from inside upload.single(), so this router
  // handler is what an app actually hits when a file is too big or the
  // wrong type. Without this it got 500 "Something went wrong" and no way
  // to tell the user which limit they broke.
  // A failed upload does not use up one of the hour's posts.
  if (req.uploadKeys) posts.releaseUpload(req.uploadKeys);
  const upload = classifyUploadError(err, i18n[getLangParam(req)]);
  if (upload) {
    storage.discardTemp(req.file);
    safety.recordRefusal(req.sender || safety.who(req), {
      kind: "post",
      outcome: upload.code || "upload_error",
      detail: upload.detail || ""
    }).catch(() => {});
    return res.status(upload.status).json({ error: upload.message });
  }
  const intentional = Number.isInteger(err.status) && err.status >= 400 && err.status < 500;
  const status = intentional ? err.status : 500;
  if (!intentional) console.error(err);
  res.status(status).json({ error: intentional ? err.message : "Something went wrong." });
});

module.exports = router;
