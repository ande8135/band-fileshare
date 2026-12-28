import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand, QueryCommand, BatchGetCommand, ScanCommand,
} from "@aws-sdk/lib-dynamodb";
import { S3Client, HeadObjectCommand, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  CognitoIdentityProviderClient, AdminCreateUserCommand, ListUsersCommand,
  AdminDisableUserCommand, AdminEnableUserCommand, AdminUserGlobalSignOutCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { randomUUID } from "node:crypto";

const NODES = process.env.NODES_TABLE;
const VERSIONS = process.env.VERSIONS_TABLE;
const COMMENTS = process.env.COMMENTS_TABLE;
const PROFILES = process.env.PROFILES_TABLE;
const USERS = process.env.USERS_TABLE;
const META = process.env.META_TABLE;
const BUCKET = process.env.FILES_BUCKET;
const POOL = process.env.USER_POOL_ID;
// Owners: permanent administrators from Terraform (admin_emails). They can't be demoted or removed in the app.
const OWNERS = (process.env.ADMIN_EMAILS || "").split(",").filter(Boolean);
const cognito = new CognitoIdentityProviderClient({});
const EXPIRY = Number(process.env.PRESIGN_EXPIRY || 900);
const GiB = 1024 ** 3;
// Deployment defaults (Terraform). An admin can override them in the app (see getLimits()), except
// the total when it is locked: then only a redeploy changes it.
const TOTAL_LOCKED = process.env.TOTAL_LIMIT_LOCKED === "true";
const DEFAULT_MAX_FILE_BYTES = Number(process.env.MAX_FILE_BYTES || GiB); // largest single file
const DEFAULT_TOTAL_BYTES = Number(process.env.MAX_TOTAL_BYTES || 200 * GiB); // whole account
const S3_SINGLE_PUT_MAX = 5 * GiB; // uploads are one presigned PUT, which S3 caps at 5 GB
const PENDING_TTL_MS = 60 * 60 * 1000; // an upload that never completes stops counting after an hour

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
// WHEN_REQUIRED keeps newer SDKs from baking CRC32 checksum params into presigned PUTs.
const s3 = new S3Client({ requestChecksumCalculation: "WHEN_REQUIRED" });

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const json = (status, body) => ({
  statusCode: status,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
  body: JSON.stringify(body),
});

// NOTE: this service never performs a hard delete. "Deleting" marks rows status=deleted /
// deletedAt, S3 objects are kept, and the Lambda role has no delete permissions at all.

// ---------- helpers ----------
function cleanName(raw) {
  const name = String(raw ?? "").trim();
  if (!name || name.length > 255) throw new HttpError(400, "Name must be 1-255 characters");
  if (/[\/\\\u0000-\u001f]/.test(name)) throw new HttpError(400, "Name contains invalid characters");
  if (name === "." || name === "..") throw new HttpError(400, "Invalid name");
  return name;
}

function parseBody(event) {
  if (!event.body) return {};
  const raw = event.isBase64Encoded ? Buffer.from(event.body, "base64").toString() : event.body;
  try { return JSON.parse(raw); } catch { throw new HttpError(400, "Invalid JSON body"); }
}

function userFrom(event) {
  const c = event.requestContext?.authorizer?.jwt?.claims ?? {};
  const email = c.email ?? "";
  return { id: c.sub, email, name: c.name || email || c.sub, verified: String(c.email_verified) === "true", isAdmin: false };
}

// ---------- access control ----------
// The users table is the source of truth for who may use the app and with which role. It is
// checked on every request, so removing someone takes effect immediately (not when their token expires).
function normEmail(raw) {
  const email = String(raw ?? "").trim().toLowerCase();
  if (!/^[^\s@"\\]+@[^\s@"\\]+\.[^\s@"\\]+$/.test(email) || email.length > 254) throw new HttpError(400, "Invalid email");
  return email;
}

const cognitoUsersByEmail = async (email) =>
  (await cognito.send(new ListUsersCommand({ UserPoolId: POOL, Filter: `email = "${email}"`, Limit: 10 }))).Users ?? [];

async function getUserRec(email) {
  return (await ddb.send(new GetCommand({ TableName: USERS, Key: { email } }))).Item;
}

// People invited before the users table existed only exist in Cognito; adopt them as members.
async function adoptFromCognito(email) {
  const native = (await cognitoUsersByEmail(email)).find((u) => u.UserStatus !== "EXTERNAL_PROVIDER");
  if (!native) return undefined;
  const rec = {
    email, role: "member", status: native.Enabled ? "active" : "disabled",
    invitedBy: "migrated", invitedAt: new Date().toISOString(),
  };
  try {
    await ddb.send(new PutCommand({ TableName: USERS, Item: rec, ConditionExpression: "attribute_not_exists(email)" }));
    return rec;
  } catch (e) {
    if (e.name === "ConditionalCheckFailedException") return getUserRec(email);
    throw e;
  }
}

async function authorize(user) {
  const email = user.email.toLowerCase();
  if (!email || !user.verified) throw new HttpError(403, "Your email address is not verified");
  user.owner = OWNERS.includes(email);
  if (user.owner) { user.role = "admin"; user.isAdmin = true; return; }
  const rec = (await getUserRec(email)) ?? (await adoptFromCognito(email));
  if (!rec) throw new HttpError(403, "You haven't been invited. Ask an administrator for an invitation.");
  if (rec.status !== "active") throw new HttpError(403, "Your access has been removed. Ask an administrator to restore it.");
  user.role = rec.role;
  user.isAdmin = rec.role === "admin";
}

async function setCognitoEnabled(email, enabled) {
  // Best effort: the users table already blocks the API; this also stops new logins and ends sessions.
  try {
    for (const u of await cognitoUsersByEmail(email)) {
      if (enabled) {
        await cognito.send(new AdminEnableUserCommand({ UserPoolId: POOL, Username: u.Username }));
      } else {
        await cognito.send(new AdminUserGlobalSignOutCommand({ UserPoolId: POOL, Username: u.Username }));
        await cognito.send(new AdminDisableUserCommand({ UserPoolId: POOL, Username: u.Username }));
      }
    }
  } catch (e) { console.error("cognito sync failed", e); }
}

async function getNode(id) {
  const { Item } = await ddb.send(new GetCommand({ TableName: NODES, Key: { id } }));
  return Item;
}

async function getFile(id) {
  const n = await getNode(id);
  if (!n || n.type !== "file" || n.status === "deleted") throw new HttpError(404, "File not found");
  return n;
}

const emailOf = (user) => (user.email || user.id).toLowerCase();

// Display names live in the profiles table (keyed by lowercase email) and are resolved at read
// time, so a name change shows up on everything the person ever did.
const nameCache = new Map(); // email -> { name, at }; display names change rarely
const NAME_TTL_MS = 60_000;

async function displayNames(emails) {
  const names = {};
  const now = Date.now();
  const uniq = [];
  for (const e of new Set(emails.filter(Boolean).map((x) => String(x).toLowerCase()))) {
    const hit = nameCache.get(e);
    if (hit && now - hit.at < NAME_TTL_MS) { if (hit.name) names[e] = hit.name; } else uniq.push(e);
  }
  for (const e of uniq) nameCache.set(e, { name: undefined, at: now });
  for (let i = 0; i < uniq.length; i += 100) {
    let req = { [PROFILES]: { Keys: uniq.slice(i, i + 100).map((email) => ({ email })) } };
    for (let attempt = 0; attempt < 3 && Object.keys(req).length; attempt++) {
      const r = await ddb.send(new BatchGetCommand({ RequestItems: req }));
      for (const p of r.Responses?.[PROFILES] ?? []) { names[p.email] = p.displayName; nameCache.set(p.email, { name: p.displayName, at: now }); }
      req = r.UnprocessedKeys ?? {};
    }
  }
  return names;
}

// pairs: [[emailField, nameField], ...] -> sets item[nameField] when the person has a display name.
async function decorate(items, pairs) {
  const names = await displayNames(items.flatMap((i) => pairs.map(([f]) => i[f])));
  for (const i of items) {
    for (const [f, n] of pairs) {
      const dn = names[String(i[f] ?? "").toLowerCase()];
      if (dn) i[n] = dn;
    }
  }
  return items;
}

async function queryAll(params) {
  const items = [];
  let key;
  do {
    const r = await ddb.send(new QueryCommand({ ...params, ExclusiveStartKey: key }));
    items.push(...(r.Items ?? []));
    key = r.LastEvaluatedKey;
  } while (key);
  return items;
}

const childrenOf = (parentId, filter = true) =>
  queryAll({
    TableName: NODES,
    IndexName: "by-parent",
    KeyConditionExpression: "parentId = :p",
    ...(filter && {
      FilterExpression: "#s = :a",
      ExpressionAttributeNames: { "#s": "status" },
    }),
    ExpressionAttributeValues: { ":p": parentId, ...(filter && { ":a": "active" }) },
  });

async function resolveParent(parentId) {
  if (!parentId || parentId === "root") return { id: "root", ancestors: [] };
  const p = await getNode(parentId);
  if (!p || p.type !== "folder" || p.status !== "active") throw new HttpError(404, "Parent folder not found");
  return { id: p.id, ancestors: [...p.ancestors, { id: p.id, name: p.name }] };
}

async function assertNameFree(parentId, name, type) {
  const siblings = await childrenOf(parentId);
  const clash = siblings.find((s) => s.nameLower === name.toLowerCase());
  if (clash) {
    throw new HttpError(
      409,
      clash.type === "file" && type === "file"
        ? `A file named "${name}" already exists here. Upload it as a new version instead.`
        : `"${name}" already exists in this folder`,
    );
  }
}

const s3Key = (fileId, version) => `files/${fileId}/${version}`;

async function presignPut(fileId, version, contentType, size) {
  // ContentLength is part of the signature, so S3 rejects an upload whose real size differs from
  // the size we reserved quota for. That is what makes the size limits enforceable.
  return getSignedUrl(
    s3,
    new PutObjectCommand({ Bucket: BUCKET, Key: s3Key(fileId, version), ContentType: contentType, ContentLength: size }),
    { expiresIn: EXPIRY, signableHeaders: new Set(["content-length"]) },
  );
}

function contentTypeOf(body) {
  const ct = String(body.contentType || "application/octet-stream");
  if (ct.length > 200 || /[\r\n]/.test(ct)) throw new HttpError(400, "Invalid contentType");
  return ct;
}

// ---------- storage quota ----------
// One counter (META "storage".used) holds the bytes of every stored version plus uploads in flight.
// Nothing is ever deleted from S3, so trashing a file does not give space back.
const fmtBytes = (n) => (n >= GiB ? `${+(n / GiB).toFixed(1)} GB` : `${+(n / 1024 ** 2).toFixed(1)} MB`);

/**
 * The limits in force right now: whatever an admin saved in the app (META "settings"), falling
 * back to the Terraform defaults. Read on every upload so a change applies immediately.
 * A locked total always comes from Terraform, ignoring anything saved earlier.
 */
async function getLimits() {
  const { Item } = await ddb.send(new GetCommand({ TableName: META, Key: { key: "settings" } }));
  return {
    maxFileBytes: Item?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
    totalBytes: TOTAL_LOCKED ? DEFAULT_TOTAL_BYTES : Item?.totalBytes ?? DEFAULT_TOTAL_BYTES,
    updatedAt: Item?.updatedAt,
    updatedBy: Item?.updatedBy,
  };
}

function parseSize(body, limits) {
  const size = Number(body.size);
  if (!Number.isSafeInteger(size) || size < 0) throw new HttpError(400, "The file size is required");
  if (size > limits.maxFileBytes) {
    throw new HttpError(413, `Files can be at most ${fmtBytes(limits.maxFileBytes)}. This one is ${fmtBytes(size)}.`);
  }
  return size;
}

// Rebuilds the counter from the versions table: finished versions count in full, uploads still in
// flight count what they reserved, and uploads that never finished are marked abandoned.
async function reconcileUsage() {
  let total = 0;
  let key;
  do {
    const r = await ddb.send(new ScanCommand({
      TableName: VERSIONS,
      ProjectionExpression: "fileId, version, #s, #z, declaredSize, uploadedAt",
      ExpressionAttributeNames: { "#s": "status", "#z": "size" },
      ExclusiveStartKey: key,
    }));
    for (const v of r.Items ?? []) {
      if (v.status === "complete" || v.status === "rejected") total += v.size ?? 0;
      else if (v.status === "pending") {
        if (Date.now() - Date.parse(v.uploadedAt) < PENDING_TTL_MS) total += v.declaredSize ?? 0;
        else {
          await ddb.send(new UpdateCommand({
            TableName: VERSIONS,
            Key: { fileId: v.fileId, version: v.version },
            ConditionExpression: "#s = :p",
            UpdateExpression: "SET #s = :ab",
            ExpressionAttributeNames: { "#s": "status" },
            ExpressionAttributeValues: { ":p": "pending", ":ab": "abandoned" },
          })).catch((e) => { if (e.name !== "ConditionalCheckFailedException") throw e; });
        }
      }
    }
    key = r.LastEvaluatedKey;
  } while (key);
  await ddb.send(new PutCommand({ TableName: META, Item: { key: "storage", used: total, reconciledAt: new Date().toISOString() } }));
  return total;
}

const getMetaItem = async () => (await ddb.send(new GetCommand({ TableName: META, Key: { key: "storage" } }))).Item;

async function usedBytes() {
  return (await getMetaItem())?.used ?? reconcileUsage();
}

/** Atomically claims `n` bytes of the account quota, or throws 507 when they don't fit. */
async function reserveBytes(n, totalBytes) {
  if (n <= 0) return;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await ddb.send(new UpdateCommand({
        TableName: META,
        Key: { key: "storage" },
        ConditionExpression: "attribute_exists(used) AND used <= :room",
        UpdateExpression: "ADD used :n",
        ExpressionAttributeValues: { ":n": n, ":room": totalBytes - n },
      }));
      return;
    } catch (e) {
      if (e.name !== "ConditionalCheckFailedException") throw e;
      // Either the counter doesn't exist yet or it says we're full. Rebuild it once (unless that
      // just happened) in case abandoned uploads or drift are holding space, then try again.
      const meta = await getMetaItem();
      const justRebuilt = meta?.reconciledAt && Date.now() - Date.parse(meta.reconciledAt) < 30_000;
      if (attempt === 1 || justRebuilt) break;
      await reconcileUsage();
    }
  }
  const used = (await getMetaItem())?.used ?? 0;
  throw new HttpError(507, `The ${fmtBytes(totalBytes)} storage limit has been reached (${fmtBytes(used)} used). Trashed files still count, because nothing is ever permanently deleted.`);
}

/** Adds (or with a negative number, returns) bytes. Best effort: the counter self-heals on rebuild. */
async function adjustBytes(delta) {
  if (!delta) return;
  await ddb.send(new UpdateCommand({
    TableName: META,
    Key: { key: "storage" },
    ConditionExpression: "attribute_exists(used)",
    UpdateExpression: "ADD used :d",
    ExpressionAttributeValues: { ":d": delta },
  })).catch((e) => { if (e.name !== "ConditionalCheckFailedException") console.error("usage adjust failed", e); });
}

/** Reserves quota, runs fn, and gives the quota back if fn fails. */
async function withReservation(size, limits, fn) {
  await reserveBytes(size, limits.totalBytes);
  try { return await fn(); } catch (e) { await adjustBytes(-size); throw e; }
}

async function getUsage() {
  const [used, limits] = await Promise.all([usedBytes(), getLimits()]);
  const out = { usedBytes: used, limitBytes: limits.totalBytes, maxFileBytes: limits.maxFileBytes, totalLocked: TOTAL_LOCKED, updatedAt: limits.updatedAt, updatedBy: limits.updatedBy };
  await decorate([out], [["updatedBy", "updatedByName"]]);
  return json(200, out);
}

// Admins set both limits in GB (1 GB = 1024^3 bytes, as the app shows them). Either can be sent alone.
async function setStorageSettings(body, user) {
  requireAdmin(user);
  const gb = (v, what) => {
    const n = Number(v);
    if (v === "" || v === null || !Number.isFinite(n) || n <= 0) throw new HttpError(400, `${what} must be a number greater than 0`);
    return Math.round(n * GiB);
  };
  if (body.totalStorageGb === undefined && body.maxFileSizeGb === undefined) throw new HttpError(400, "Nothing to change");
  if (TOTAL_LOCKED && body.totalStorageGb !== undefined) {
    throw new HttpError(403, "The total storage limit is set by the site owner and can't be changed here");
  }
  const current = await getLimits();
  const next = {
    totalBytes: body.totalStorageGb === undefined ? current.totalBytes : gb(body.totalStorageGb, "Total storage"),
    maxFileBytes: body.maxFileSizeGb === undefined ? current.maxFileBytes : gb(body.maxFileSizeGb, "Maximum file size"),
  };
  if (next.maxFileBytes > S3_SINGLE_PUT_MAX) {
    throw new HttpError(400, `Maximum file size can't exceed ${fmtBytes(S3_SINGLE_PUT_MAX)}: uploads are sent to S3 in a single request, which S3 caps at 5 GB.`);
  }
  if (next.totalBytes > 1024 * 1024 * GiB) throw new HttpError(400, "Total storage can't exceed 1,048,576 GB (1 PB)");
  const now = new Date().toISOString();
  await ddb.send(new UpdateCommand({
    TableName: META,
    Key: { key: "settings" },
    // Earlier values are kept in `history`, like names and comments: nothing is destroyed.
    UpdateExpression: "SET maxFileBytes = :m, totalBytes = :t, updatedAt = :now, updatedBy = :u, history = list_append(if_not_exists(history, :empty), :prev)",
    ExpressionAttributeValues: {
      ":m": next.maxFileBytes, ":t": next.totalBytes, ":now": now, ":u": user.email || user.id, ":empty": [],
      ":prev": [{ maxFileBytes: current.maxFileBytes, totalBytes: current.totalBytes, until: now, changedBy: user.email || user.id }],
    },
  }));
  return getUsage();
}

// Allocates the next version number and records it as pending until the upload is confirmed.
// The caller has already validated `size` (parseSize) and reserved it (withReservation).
async function startVersion(file, user, { contentType, size, note, fileName }) {
  const { Attributes } = await ddb.send(new UpdateCommand({
    TableName: NODES,
    Key: { id: file.id },
    UpdateExpression: "ADD versionCounter :one",
    ExpressionAttributeValues: { ":one": 1 },
    ReturnValues: "UPDATED_NEW",
  }));
  const version = Attributes.versionCounter;
  await ddb.send(new PutCommand({
    TableName: VERSIONS,
    Item: {
      fileId: file.id, version, status: "pending", s3Key: s3Key(file.id, version), originalName: fileName,
      contentType, declaredSize: size, note: note ? String(note).slice(0, 500) : undefined,
      uploadedBy: user.email || user.id, uploadedByName: user.name, uploadedAt: new Date().toISOString(),
    },
  }));
  return { version, uploadUrl: await presignPut(file.id, version, contentType, size), contentType };
}

// ---------- handlers ----------
async function listFolder(id) {
  // Folder lookup and child query don't depend on each other, so run them together.
  const [folder, children] = await Promise.all([id === "root" ? null : getNode(id), childrenOf(id)]);
  if (id !== "root" && (!folder || folder.type !== "folder" || folder.status !== "active")) throw new HttpError(404, "Folder not found");
  const items = await decorate(children, [["createdBy", "createdByName"], ["updatedBy", "updatedByName"]]);
  return {
    folder,
    breadcrumbs: folder ? [...folder.ancestors, { id: folder.id, name: folder.name }] : [],
    folders: items.filter((i) => i.type === "folder").sort((a, b) => a.nameLower.localeCompare(b.nameLower)),
    files: items.filter((i) => i.type === "file").sort((a, b) => a.nameLower.localeCompare(b.nameLower)),
  };
}

async function createFolder(body, user) {
  const name = cleanName(body.name);
  const parent = await resolveParent(body.parentId);
  await assertNameFree(parent.id, name, "folder");
  const now = new Date().toISOString();
  const item = {
    id: randomUUID(), type: "folder", status: "active", name, nameLower: name.toLowerCase(),
    parentId: parent.id, ancestors: parent.ancestors, createdBy: user.email || user.id, createdAt: now,
  };
  await ddb.send(new PutCommand({ TableName: NODES, Item: item }));
  return json(201, item);
}

const markDeleted = (id, user) => ddb.send(new UpdateCommand({
  TableName: NODES,
  Key: { id },
  ConditionExpression: "#s = :a",
  UpdateExpression: "SET #s = :d, deletedAt = :t, deletedBy = :u",
  ExpressionAttributeNames: { "#s": "status" },
  ExpressionAttributeValues: { ":a": "active", ":d": "deleted", ":t": new Date().toISOString(), ":u": user.email || user.id },
}));

async function trashFile(id, user) {
  await getActiveNode(id, "file");
  await markDeleted(id, user);
  return json(200, { ok: true });
}

/**
 * Deleting a folder is only allowed when no file lives anywhere beneath it. Empty subfolders go
 * with it. Deleted folders aren't listed in the trash: if a file that was trashed from one is
 * restored later, the folders are brought back (see reestablishPath).
 */
async function deleteFolder(id, user) {
  const folder = await getActiveNode(id, "folder");
  const folders = [folder];
  let frontier = [id];
  while (frontier.length) {
    const kids = (await Promise.all(frontier.map((f) => childrenOf(f)))).flat(); // active items only
    const file = kids.find((k) => k.type === "file");
    if (file) {
      throw new HttpError(409, `“${folder.name}” still contains files, including “${file.name}”. Move or trash every file inside it first.`);
    }
    frontier = kids.map((k) => k.id);
    folders.push(...kids);
    if (folders.length > MAX_TREE) throw new HttpError(413, `This folder holds more than ${MAX_TREE} subfolders; too many to delete in one step.`);
  }
  for (let i = 0; i < folders.length; i += 25) {
    await Promise.all(folders.slice(i, i + 25).map((f) => markDeleted(f.id, user).catch((e) => {
      if (e.name !== "ConditionalCheckFailedException") throw e; // already deleted by someone else
    })));
  }
  return json(200, { ok: true, deletedFolders: folders.length });
}

/**
 * Works out where a trashed file's folder path stands today and makes it exist again: deleted
 * folders are re-activated, and if a new folder has since taken a deleted folder's name, that
 * folder is reused instead. Returns the folder to put the file in. With fileName, throws 409 if
 * that name is already taken in an existing destination folder (before anything is changed).
 */
async function reestablishPath(ancestors, user, fileName) {
  const plan = [];
  let parentId = "root";
  let fresh = false; // once a folder has to be revived/created, everything below it is new and empty
  for (const a of ancestors) {
    const node = await getNode(a.id);
    const isFolder = node?.type === "folder";
    if (isFolder && node.status === "active") { plan.push({ use: node }); parentId = node.id; continue; }
    const name = isFolder ? node.name : a.name;
    if (!fresh) {
      const twin = (await childrenOf(parentId)).find((c) => c.type === "folder" && c.nameLower === name.toLowerCase());
      if (twin) { plan.push({ use: twin }); parentId = twin.id; continue; }
    }
    fresh = true;
    const folderId = isFolder ? node.id : randomUUID();
    plan.push({ revive: { id: folderId, name, existed: isFolder } });
    parentId = folderId;
  }
  if (fileName && !fresh) await assertNameFree(parentId, fileName, "file");

  const chain = [];
  let pid = "root";
  const now = new Date().toISOString();
  for (const step of plan) {
    if (step.use) {
      chain.push({ id: step.use.id, name: step.use.name });
      pid = step.use.id;
      continue;
    }
    const { id, name, existed } = step.revive;
    if (existed) {
      await ddb.send(new UpdateCommand({
        TableName: NODES,
        Key: { id },
        ConditionExpression: "#s = :d",
        UpdateExpression: "SET #s = :a, parentId = :p, ancestors = :anc, restoredAt = :t, restoredBy = :u REMOVE deletedAt, deletedBy",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":a": "active", ":d": "deleted", ":p": pid, ":anc": [...chain], ":t": now, ":u": user.email || user.id },
      })).catch((e) => { if (e.name !== "ConditionalCheckFailedException") throw e; }); // someone else got there first
    } else {
      await ddb.send(new PutCommand({
        TableName: NODES,
        Item: {
          id, type: "folder", status: "active", name, nameLower: name.toLowerCase(), parentId: pid,
          ancestors: [...chain], createdBy: user.email || user.id, createdAt: now,
        },
      }));
    }
    chain.push({ id, name });
    pid = id;
  }
  return { parentId: pid, ancestors: chain };
}

async function restoreFile(id, user) {
  const file = await getNode(id);
  if (!file || file.type !== "file" || file.status !== "deleted") throw new HttpError(404, "Nothing to restore");
  const path = await reestablishPath(file.ancestors ?? [], user, file.name);
  await ddb.send(new UpdateCommand({
    TableName: NODES,
    Key: { id },
    ConditionExpression: "#s = :d",
    UpdateExpression: "SET #s = :a, parentId = :p, ancestors = :anc, restoredAt = :t, restoredBy = :u REMOVE deletedAt, deletedBy",
    ExpressionAttributeNames: { "#s": "status" },
    ExpressionAttributeValues: {
      ":a": "active", ":d": "deleted", ":p": path.parentId, ":anc": path.ancestors,
      ":t": new Date().toISOString(), ":u": user.email || user.id,
    },
  }));
  return json(200, { ok: true, parentId: path.parentId });
}

// Only files are listed. Deleted folders are never shown (they can only be deleted when empty of files).
async function listTrash() {
  const items = await queryAll({
    TableName: NODES,
    IndexName: "by-status",
    KeyConditionExpression: "#s = :d",
    FilterExpression: "#t = :file",
    ExpressionAttributeNames: { "#s": "status", "#t": "type" },
    ExpressionAttributeValues: { ":d": "deleted", ":file": "file" },
    ScanIndexForward: false,
  });
  await decorate(items, [["deletedBy", "deletedByName"]]);
  return json(200, { items });
}

async function createFile(body, user) {
  const name = cleanName(body.name);
  const contentType = contentTypeOf(body);
  const limits = await getLimits();
  const size = parseSize(body, limits);
  const parent = await resolveParent(body.parentId);
  await assertNameFree(parent.id, name, "file");
  const now = new Date().toISOString();
  const file = {
    id: randomUUID(), type: "file", status: "pending", name, nameLower: name.toLowerCase(),
    parentId: parent.id, ancestors: parent.ancestors, createdBy: user.email || user.id, createdAt: now,
    updatedAt: now, updatedBy: user.email || user.id, contentType, size: 0, versionCounter: 0,
  };
  const v = await withReservation(size, limits, async () => {
    await ddb.send(new PutCommand({ TableName: NODES, Item: file }));
    return startVersion(file, user, { contentType, size, note: body.note, fileName: name });
  });
  return json(201, { file, ...v });
}

// ---------- rename / move (files and folders) ----------
async function getActiveNode(id, type) {
  const n = await getNode(id);
  if (!n || n.type !== type || n.status !== "active") {
    throw new HttpError(404, `${type === "file" ? "File" : "Folder"} not found`);
  }
  return n;
}

const MAX_TREE = 5000;

// Everything under a folder, at any depth and in any state (including trashed items, whose
// stored path is shown in Trash and must stay correct).
async function descendantsOf(folderId) {
  const out = [];
  let frontier = [folderId];
  while (frontier.length) {
    const kids = (await Promise.all(frontier.map((id) => childrenOf(id, false)))).flat();
    out.push(...kids);
    if (out.length > MAX_TREE) throw new HttpError(413, `This folder holds more than ${MAX_TREE} items; it's too large to rename or move in one step.`);
    frontier = kids.filter((k) => k.type === "folder").map((k) => k.id);
  }
  return out;
}

// Each item stores its folder path (ancestors) for breadcrumbs. After a folder is renamed or
// moved, rewrite that path on everything beneath it. Idempotent, so a retry repairs a partial run.
async function rewritePaths(folder, descendants) {
  const prefix = [...folder.ancestors, { id: folder.id, name: folder.name }];
  for (let i = 0; i < descendants.length; i += 25) {
    await Promise.all(descendants.slice(i, i + 25).map((d) => {
      const k = (d.ancestors ?? []).findIndex((a) => a.id === folder.id);
      if (k < 0) return null;
      return ddb.send(new UpdateCommand({
        TableName: NODES,
        Key: { id: d.id },
        UpdateExpression: "SET ancestors = :a",
        ExpressionAttributeValues: { ":a": [...prefix, ...d.ancestors.slice(k + 1)] },
      }));
    }));
  }
}

const conflict = (what) => (e) => {
  if (e.name === "ConditionalCheckFailedException") throw new HttpError(409, `The ${what} changed meanwhile. Refresh and try again.`);
  throw e;
};

async function renameNode(type, id, body, user) {
  const node = await getActiveNode(id, type);
  const name = cleanName(body.name);
  if (name === node.name) return json(200, node);
  // A case-only change ("song.gp" -> "Song.gp") can't clash with anything but itself.
  if (name.toLowerCase() !== node.nameLower) await assertNameFree(node.parentId, name, type);
  const descendants = type === "folder" ? await descendantsOf(id) : [];
  const now = new Date().toISOString();
  const { Attributes } = await ddb.send(new UpdateCommand({
    TableName: NODES,
    Key: { id },
    ConditionExpression: "#s = :a AND #n = :old",
    // Previous names are kept, in line with "nothing is ever destroyed".
    UpdateExpression: "SET #n = :n, nameLower = :nl, renamedAt = :t, renamedBy = :u, nameHistory = list_append(if_not_exists(nameHistory, :empty), :prev)",
    ExpressionAttributeNames: { "#s": "status", "#n": "name" },
    ExpressionAttributeValues: {
      ":a": "active", ":old": node.name, ":n": name, ":nl": name.toLowerCase(), ":t": now,
      ":u": user.email || user.id, ":empty": [], ":prev": [{ name: node.name, until: now }],
    },
    ReturnValues: "ALL_NEW",
  })).catch(conflict(type));
  if (type === "folder") await rewritePaths(Attributes, descendants);
  return json(200, Attributes);
}

async function moveNode(type, id, body, user) {
  const node = await getActiveNode(id, type);
  const parent = await resolveParent(body.parentId);
  // parent.ancestors includes the target itself, so this also catches "move into itself".
  if (type === "folder" && parent.ancestors.some((a) => a.id === id)) {
    throw new HttpError(400, "A folder can't be moved into itself or one of its subfolders");
  }
  if (parent.id === node.parentId) throw new HttpError(400, `${type === "file" ? "File" : "Folder"} is already in that folder`);
  await assertNameFree(parent.id, node.name, type);
  const descendants = type === "folder" ? await descendantsOf(id) : [];
  const { Attributes } = await ddb.send(new UpdateCommand({
    TableName: NODES,
    Key: { id },
    ConditionExpression: "#s = :a AND parentId = :old",
    UpdateExpression: "SET parentId = :p, ancestors = :anc, movedAt = :t, movedBy = :u",
    ExpressionAttributeNames: { "#s": "status" },
    ExpressionAttributeValues: {
      ":a": "active", ":old": node.parentId, ":p": parent.id, ":anc": parent.ancestors,
      ":t": new Date().toISOString(), ":u": user.email || user.id,
    },
    ReturnValues: "ALL_NEW",
  })).catch(conflict(type));
  if (type === "folder") await rewritePaths(Attributes, descendants);
  return json(200, Attributes);
}

const queryComments = (id) => queryAll({
  TableName: COMMENTS,
  KeyConditionExpression: "fileId = :f",
  FilterExpression: "attribute_not_exists(deletedAt)",
  ExpressionAttributeValues: { ":f": id },
});

// ?include=comments returns the comments too, so the details panel needs one request instead of two.
async function getFileDetail(id, withComments) {
  const [file, versions, comments] = await Promise.all([
    getFile(id),
    queryAll({
      TableName: VERSIONS,
      KeyConditionExpression: "fileId = :f",
      FilterExpression: "#s = :c",
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues: { ":f": id, ":c": "complete" },
      ScanIndexForward: false,
    }),
    withComments ? queryComments(id) : null,
  ]);
  await decorate([...versions, ...(comments ?? [])], [["uploadedBy", "uploadedByName"], ["author", "authorName"]]);
  for (const c of comments ?? []) delete c.history;
  return json(200, { file, versions, breadcrumbs: file.ancestors, ...(comments && { comments }) });
}

async function newVersion(id, body, user) {
  const file = await getFile(id);
  const limits = await getLimits();
  const size = parseSize(body, limits);
  const v = await withReservation(size, limits, () => startVersion(file, user, {
    contentType: contentTypeOf(body), size, note: body.note,
    fileName: body.fileName ? cleanName(body.fileName) : file.name,
  }));
  return json(201, v);
}

async function completeVersion(id, version, user) {
  const file = await getFile(id);
  const { Item: ver } = await ddb.send(new GetCommand({ TableName: VERSIONS, Key: { fileId: id, version } }));
  if (!ver) throw new HttpError(404, "Version not found");
  if (ver.status === "complete") return json(200, { ok: true });
  if (ver.status === "abandoned") throw new HttpError(409, "This upload took too long and expired. Please upload the file again.");
  const limits = await getLimits();
  if (ver.status === "rejected") throw new HttpError(413, `Files can be at most ${fmtBytes(limits.maxFileBytes)}.`);

  let head;
  try {
    head = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: ver.s3Key }));
  } catch {
    throw new HttpError(400, "Upload not found in storage; upload the file first");
  }
  const actual = head.ContentLength;
  const now = new Date().toISOString();

  // The signed upload URL pins the size, so actual normally equals what was reserved. If it ever
  // doesn't, the counter is corrected to what is really stored.
  // An upload accepted under an earlier, higher limit isn't rejected because an admin lowered the limit
  // while it was in flight, so the bar is the larger of the current limit and what was declared.
  const maxAllowed = Math.max(limits.maxFileBytes, ver.declaredSize ?? 0);
  const tooBig = actual > maxAllowed;
  try {
    await ddb.send(new UpdateCommand({
      TableName: VERSIONS,
      Key: { fileId: id, version },
      ConditionExpression: "#s = :p",
      UpdateExpression: "SET #s = :c, #z = :z, completedAt = :t",
      ExpressionAttributeNames: { "#s": "status", "#z": "size" },
      ExpressionAttributeValues: { ":p": "pending", ":c": tooBig ? "rejected" : "complete", ":z": actual, ":t": now },
    }));
  } catch (e) {
    if (e.name === "ConditionalCheckFailedException") return json(200, { ok: true }); // finished by a concurrent call
    throw e;
  }
  await adjustBytes(actual - (ver.declaredSize ?? 0));
  if (tooBig) throw new HttpError(413, `Files can be at most ${fmtBytes(maxAllowed)}. This one is ${fmtBytes(actual)}.`);

  // A first upload whose folder was deleted while it was in flight brings the folder path back.
  const path = file.status === "pending" ? await reestablishPath(file.ancestors ?? [], user) : null;
  const moved = path && path.parentId !== file.parentId;
  try {
    // Only move "current" forward, so out-of-order completions can't regress it.
    await ddb.send(new UpdateCommand({
      TableName: NODES,
      Key: { id },
      ConditionExpression: "(attribute_not_exists(currentVersion) OR currentVersion < :v) AND #s <> :del",
      UpdateExpression:
        `SET currentVersion = :v, #z = :z, contentType = :ct, #s = :a, updatedAt = :t, updatedBy = :u${moved ? ", parentId = :pid, ancestors = :anc" : ""}`,
      ExpressionAttributeNames: { "#z": "size", "#s": "status" },
      ExpressionAttributeValues: {
        ":v": version, ":z": actual, ":ct": ver.contentType, ":a": "active", ":del": "deleted",
        ":t": now, ":u": user.email || user.id,
        ...(moved && { ":pid": path.parentId, ":anc": path.ancestors }),
      },
    }));
  } catch (e) {
    if (e.name !== "ConditionalCheckFailedException") throw e;
  }
  return json(200, { ok: true, version, size: actual, name: file.name });
}

async function downloadUrl(id, version) {
  const file = await getFile(id);
  const { Item: ver } = await ddb.send(new GetCommand({ TableName: VERSIONS, Key: { fileId: id, version } }));
  if (!ver || ver.status !== "complete") throw new HttpError(404, "Version not found");
  const url = await getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: BUCKET,
      Key: ver.s3Key,
      ResponseContentType: ver.contentType,
      ResponseContentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())}`,
    }),
    { expiresIn: EXPIRY },
  );
  return json(200, { url });
}

async function listComments(id) {
  const [, comments] = await Promise.all([getFile(id), queryComments(id)]);
  await decorate(comments, [["author", "authorName"]]);
  for (const c of comments) delete c.history;
  return json(200, { comments });
}

async function addComment(id, body, user) {
  await getFile(id);
  const text = String(body.text ?? "").trim();
  if (!text || text.length > 4000) throw new HttpError(400, "Comment must be 1-4000 characters");
  let version;
  if (body.version !== undefined && body.version !== null && body.version !== "") {
    version = Number(body.version);
    const { Item } = await ddb.send(new GetCommand({ TableName: VERSIONS, Key: { fileId: id, version } }));
    if (!Item || Item.status !== "complete") throw new HttpError(400, "Unknown version");
  }
  const now = new Date().toISOString();
  const cid = randomUUID();
  const item = {
    fileId: id, sk: `${now}#${cid}`, id: cid, text, version,
    author: user.email || user.id, authorName: user.name, createdAt: now,
  };
  await ddb.send(new PutCommand({ TableName: COMMENTS, Item: item }));
  return json(201, item);
}

function requireAdmin(user) {
  if (!user.isAdmin) throw new HttpError(403, "Administrators only");
}

const ROLES = ["admin", "member"];

async function invite(body, user) {
  requireAdmin(user);
  const email = normEmail(body.email);
  const role = body.role ?? "member";
  if (!ROLES.includes(role)) throw new HttpError(400, "Invalid role");
  if (OWNERS.includes(email) || (await getUserRec(email))) {
    throw new HttpError(409, `${email} already has an account. Use the user list to change their role or restore access.`);
  }
  try {
    await cognito.send(new AdminCreateUserCommand({
      UserPoolId: POOL,
      Username: email,
      UserAttributes: [{ Name: "email", Value: email }, { Name: "email_verified", Value: "true" }],
      DesiredDeliveryMediums: ["EMAIL"],
    }));
  } catch (e) {
    if (e.name !== "UsernameExistsException") throw e; // already has a password account: just grant access
  }
  await ddb.send(new PutCommand({
    TableName: USERS,
    Item: { email, role, status: "active", invitedBy: user.email, invitedAt: new Date().toISOString() },
    ConditionExpression: "attribute_not_exists(email)",
  }));
  return json(201, { ok: true, email });
}

async function listUsers(user) {
  requireAdmin(user);
  const users = [];
  let key;
  do {
    const r = await ddb.send(new ScanCommand({ TableName: USERS, ExclusiveStartKey: key }));
    users.push(...(r.Items ?? []));
    key = r.LastEvaluatedKey;
  } while (key);
  for (const o of OWNERS) {
    if (!users.some((u) => u.email === o)) users.push({ email: o, role: "admin", status: "active" });
  }
  for (const u of users) if (OWNERS.includes(u.email)) { u.owner = true; u.role = "admin"; u.status = "active"; }
  await decorate(users, [["email", "displayName"]]);
  users.sort((a, b) => a.email.localeCompare(b.email));
  return json(200, { users });
}

async function updateUser(rawEmail, body, user) {
  requireAdmin(user);
  const email = normEmail(rawEmail);
  if (OWNERS.includes(email)) throw new HttpError(409, "Owners are managed in Terraform (admin_emails)");
  if (email === user.email.toLowerCase()) throw new HttpError(409, "You can't change your own access");
  const { role, status } = body;
  if (role === undefined && status === undefined) throw new HttpError(400, "Nothing to change");
  if (role !== undefined && !ROLES.includes(role)) throw new HttpError(400, "Invalid role");
  if (status !== undefined && !["active", "disabled"].includes(status)) throw new HttpError(400, "Invalid status");
  const rec = await getUserRec(email);
  if (!rec) throw new HttpError(404, "User not found");

  const sets = ["updatedAt = :t", "updatedBy = :u"];
  const names = {};
  const vals = { ":t": new Date().toISOString(), ":u": user.email };
  if (role !== undefined) { sets.push("#r = :r"); names["#r"] = "role"; vals[":r"] = role; }
  if (status !== undefined) {
    sets.push("#s = :s"); names["#s"] = "status"; vals[":s"] = status;
    if (status === "disabled") { sets.push("disabledAt = :t"); }
  }
  const { Attributes } = await ddb.send(new UpdateCommand({
    TableName: USERS,
    Key: { email },
    UpdateExpression: `SET ${sets.join(", ")}${status === "active" ? " REMOVE disabledAt" : ""}`,
    ExpressionAttributeNames: Object.keys(names).length ? names : undefined,
    ExpressionAttributeValues: vals,
    ReturnValues: "ALL_NEW",
  }));
  if (status !== undefined && status !== rec.status) await setCognitoEnabled(email, status === "active");
  return json(200, Attributes);
}

async function deleteComment(id, sk, user) {
  await getFile(id);
  const { Item } = await ddb.send(new GetCommand({ TableName: COMMENTS, Key: { fileId: id, sk } }));
  if (!Item || Item.deletedAt) throw new HttpError(404, "Comment not found");
  if (String(Item.author).toLowerCase() !== emailOf(user)) throw new HttpError(403, "You can only delete your own comments");
  await ddb.send(new UpdateCommand({
    TableName: COMMENTS,
    Key: { fileId: id, sk },
    UpdateExpression: "SET deletedAt = :t, deletedBy = :u",
    ExpressionAttributeValues: { ":t": new Date().toISOString(), ":u": user.email || user.id },
  }));
  return json(200, { ok: true });
}

async function editComment(id, sk, body, user) {
  await getFile(id);
  const { Item } = await ddb.send(new GetCommand({ TableName: COMMENTS, Key: { fileId: id, sk } }));
  if (!Item || Item.deletedAt) throw new HttpError(404, "Comment not found");
  if (String(Item.author).toLowerCase() !== emailOf(user)) throw new HttpError(403, "You can only edit your own comments");
  const text = String(body.text ?? "").trim();
  if (!text || text.length > 4000) throw new HttpError(400, "Comment must be 1-4000 characters");
  if (text === Item.text) return json(200, Item);
  const now = new Date().toISOString();
  // The previous text is kept in `history`, so edits never destroy anything.
  const { Attributes } = await ddb.send(new UpdateCommand({
    TableName: COMMENTS,
    Key: { fileId: id, sk },
    ConditionExpression: "attribute_not_exists(deletedAt) AND #t = :old",
    UpdateExpression: "SET #t = :t, editedAt = :now, history = list_append(if_not_exists(history, :empty), :prev)",
    ExpressionAttributeNames: { "#t": "text" },
    ExpressionAttributeValues: { ":t": text, ":old": Item.text, ":now": now, ":empty": [], ":prev": [{ text: Item.text, at: Item.editedAt ?? Item.createdAt }] },
    ReturnValues: "ALL_NEW",
  })).catch((e) => {
    if (e.name === "ConditionalCheckFailedException") throw new HttpError(409, "The comment changed. Refresh and try again.");
    throw e;
  });
  const { history, ...out } = Attributes;
  return json(200, out);
}

async function getMe(user) {
  const { Item } = await ddb.send(new GetCommand({ TableName: PROFILES, Key: { email: emailOf(user) } }));
  return json(200, { email: user.email, name: user.name, displayName: Item?.displayName, isAdmin: user.isAdmin, role: user.role, owner: user.owner });
}

async function setProfile(body, user) {
  const displayName = String(body.displayName ?? "").trim();
  if (!user.email) throw new HttpError(400, "Your account has no email address");
  if (!displayName || displayName.length > 60 || /[\u0000-\u001f<>]/.test(displayName)) {
    throw new HttpError(400, "Display name must be 1-60 characters and can't contain < or >");
  }
  await ddb.send(new PutCommand({
    TableName: PROFILES,
    Item: { email: emailOf(user), displayName, updatedAt: new Date().toISOString() },
  }));
  nameCache.set(emailOf(user), { name: displayName, at: Date.now() });
  return json(200, { displayName });
}

// ---------- router ----------
const routes = [
  ["GET", /^\/me$/, (_, e, u) => getMe(u)],
  ["PUT", /^\/me$/, (_, e, u) => setProfile(parseBody(e), u)],
  ["GET", /^\/trash$/, () => listTrash()],
  ["GET", /^\/usage$/, () => getUsage()],
  ["PUT", /^\/settings\/storage$/, (_, e, u) => setStorageSettings(parseBody(e), u)],
  ["POST", /^\/files\/([^/]+)\/restore$/, ([id], e, u) => restoreFile(id, u)],
  ["PUT", /^\/files\/([^/]+)\/comments\/([^/]+)$/, ([id, sk], e, u) => editComment(id, sk, parseBody(e), u)],
  ["DELETE", /^\/files\/([^/]+)\/comments\/([^/]+)$/, ([id, sk], e, u) => deleteComment(id, sk, u)],
  ["POST", /^\/invites$/, (_, e, u) => invite(parseBody(e), u)],
  ["GET", /^\/users$/, (_, e, u) => listUsers(u)],
  ["PUT", /^\/users\/([^/]+)$/, ([email], e, u) => updateUser(email, parseBody(e), u)],
  ["GET", /^\/folders\/([^/]+)\/contents$/, ([id]) => listFolder(id)],
  ["POST", /^\/folders$/, (_, e, u) => createFolder(parseBody(e), u)],
  ["DELETE", /^\/folders\/([^/]+)$/, ([id], e, u) => deleteFolder(id, u)],
  ["POST", /^\/files$/, (_, e, u) => createFile(parseBody(e), u)],
  ["GET", /^\/files\/([^/]+)$/, ([id], e) => getFileDetail(id, e.queryStringParameters?.include === "comments")],
  ["DELETE", /^\/files\/([^/]+)$/, ([id], e, u) => trashFile(id, u)],
  ["POST", /^\/(files|folders)\/([^/]+)\/rename$/, ([kind, id], e, u) => renameNode(kind === "files" ? "file" : "folder", id, parseBody(e), u)],
  ["POST", /^\/(files|folders)\/([^/]+)\/move$/, ([kind, id], e, u) => moveNode(kind === "files" ? "file" : "folder", id, parseBody(e), u)],
  ["POST", /^\/files\/([^/]+)\/versions$/, ([id], e, u) => newVersion(id, parseBody(e), u)],
  ["POST", /^\/files\/([^/]+)\/versions\/(\d+)\/complete$/, ([id, v], e, u) => completeVersion(id, Number(v), u)],
  ["GET", /^\/files\/([^/]+)\/versions\/(\d+)\/download$/, ([id, v]) => downloadUrl(id, Number(v))],
  ["GET", /^\/files\/([^/]+)\/comments$/, ([id]) => listComments(id)],
  ["POST", /^\/files\/([^/]+)\/comments$/, ([id], e, u) => addComment(id, parseBody(e), u)],
];

// Normally API Gateway answers preflights itself from its CORS config; this is a safety net
// in case an OPTIONS request is ever routed to the function.
function preflight(event) {
  const origin = event.headers?.origin;
  const allowed = (process.env.ALLOWED_ORIGINS || "").split(",");
  if (!origin || !allowed.includes(origin)) return { statusCode: 403, body: "" };
  return {
    statusCode: 204,
    headers: {
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS",
      "access-control-allow-headers": "authorization,content-type",
      "access-control-max-age": "3600",
    },
  };
}

export async function handler(event) {
  try {
    const method = event.requestContext.http.method;
    if (method === "OPTIONS") return preflight(event);
    const path = event.rawPath.replace(/\/+$/, "") || "/";
    const user = userFrom(event);
    if (!user.id) throw new HttpError(401, "Unauthorized");
    await authorize(user);
    for (const [m, re, fn] of routes) {
      const match = m === method && re.exec(path);
      if (match) return await fn(match.slice(1).map(decodeURIComponent), event, user);
    }
    throw new HttpError(404, "Not found");
  } catch (e) {
    if (e instanceof HttpError) return json(e.status, { error: e.message });
    console.error(e);
    return json(500, { error: "Internal error" });
  }
}
