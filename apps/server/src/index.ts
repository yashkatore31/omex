import express from "express";
import cors from "cors";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { Server, type Socket } from "socket.io";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { createClient } from "@supabase/supabase-js";
import {
  chatSchema,
  reportSchema,
  signalSchema,
  type ClientToServerEvents,
  type ServerToClientEvents,
  type MatchState,
} from "@repo/shared";

interface SocketData {
  userId: string;
  displayName: string;
  roomId: string | null;
  state: MatchState;
  recent: string[];
  blocked: Set<string>;
  joinedAt: number;
  last: Record<string, number>;
}
type S = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  Record<string, never>,
  SocketData
>;

const PORT = Number(process.env.PORT ?? 4000);
const SUPABASE_URL = process.env.SUPABASE_URL!;
const origins = (process.env.ALLOWED_ORIGINS ?? "http://localhost:3000")
  .split(",")
  .map((s) => s.trim().replace(/\/+$/, ""))
  .filter(Boolean);

const issuer = `${SUPABASE_URL}/auth/v1`;
const JWKS = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`));
const db = createClient(SUPABASE_URL, process.env.SUPABASE_SECRET_KEY!, {
  auth: { persistSession: false },
});

async function verify(token: string): Promise<string> {
  const { payload } = await jwtVerify(token, JWKS, { issuer });
  if (!payload.sub) throw new Error("NO_SUB");
  return payload.sub;
}

// ---- profile + ban cache (60s TTL) keeps DB reads low
const profileCache = new Map<
  string,
  { banned: boolean; name: string; exp: number }
>();
async function getProfile(id: string) {
  const hit = profileCache.get(id);
  if (hit && hit.exp > Date.now()) return hit;
  const { data } = await db
    .from("profiles")
    .select("display_name,is_banned,banned_until")
    .eq("id", id)
    .maybeSingle();
  const banned =
    !!data?.is_banned &&
    (!data.banned_until || new Date(data.banned_until) > new Date());
  const entry = {
    banned,
    name: data?.display_name ?? "Stranger",
    exp: Date.now() + 60_000,
  };
  profileCache.set(id, entry);
  return entry;
}

const corsOptions: cors.CorsOptions = {
  origin(origin, callback) {
    if (!origin) return callback(null, true);
    const cleaned = origin.replace(/\/+$/, "");
    if (origins.includes(cleaned)) return callback(null, true);
    return callback(new Error(`Blocked by CORS: ${origin}`));
  },
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
  credentials: true,
};

// ---- HTTP
const app = express();
app.use(cors(corsOptions));
app.options("/{*path}", cors(corsOptions));

const httpServer = createServer(app);
const io = new Server<
  ClientToServerEvents,
  ServerToClientEvents,
  Record<string, never>,
  SocketData
>(httpServer, {
  cors: {
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      const cleaned = origin.replace(/\/+$/, "");
      if (origins.includes(cleaned)) return callback(null, true);
      return callback(new Error(`Blocked by Socket.io CORS: ${origin}`));
    },
    methods: ["GET", "POST"],
    credentials: true,
  },
  maxHttpBufferSize: 32 * 1024,
});

app.get("/health", (_req, res) =>
  res.json({
    status: "ok",
    onlineCount: io.engine.clientsCount,
    uptime: process.uptime(),
  })
);

app.post("/api/ice-servers", async (req, res) => {
  const stun = { iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }] };
  try {
    const userId = await verify(
      (req.headers.authorization ?? "").replace(/^Bearer /, "")
    );
    const keyId = process.env.CLOUDFLARE_TURN_KEY_ID;
    const token = process.env.CLOUDFLARE_TURN_API_TOKEN;
    if (!keyId || !token) return res.json(stun);
    const r = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${keyId}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          ttl: 3600,
          customIdentifier: userId.replace(/-/g, "").slice(0, 32),
        }),
      }
    );
    return res.json(r.ok ? await r.json() : stun);
  } catch {
    return res.status(401).json({ error: "unauthorized" });
  }
});

// ---- matchmaking state (single instance, in memory)
const queue: string[] = [];
const rooms = new Map<string, [string, string]>();
const userSocket = new Map<string, string>();
const sock = (id: string) => io.sockets.sockets.get(id) as S | undefined;

function throttle(s: S, key: string, ms: number) {
  const now = Date.now();
  if (now - (s.data.last[key] ?? 0) < ms) return false;
  s.data.last[key] = now;
  return true;
}

io.use(async (socket, next) => {
  try {
    const userId = await verify(String(socket.handshake.auth?.token ?? ""));
    const profile = await getProfile(userId);
    if (profile.banned) return next(new Error("USER_BANNED"));
    const { data } = await db
      .from("user_blocks")
      .select("blocker_id,blocked_id")
      .or(`blocker_id.eq.${userId},blocked_id.eq.${userId}`);
    const blocked = new Set<string>(
      (data ?? []).map((r) =>
        r.blocker_id === userId ? r.blocked_id : r.blocker_id
      )
    );
    Object.assign(socket.data, {
      userId,
      displayName: profile.name,
      roomId: null,
      state: "idle",
      recent: [],
      blocked,
      joinedAt: 0,
      last: {},
    });
    next();
  } catch {
    next(new Error("UNAUTHORIZED"));
  }
});

function compatible(a: S, b: S) {
  if (a.data.userId === b.data.userId) return false;
  if (a.data.blocked.has(b.data.userId) || b.data.blocked.has(a.data.userId))
    return false;
  if (
    a.data.recent.includes(b.data.userId) ||
    b.data.recent.includes(a.data.userId)
  ) {
    const now = Date.now(); // allow rematch only after both waited 8s (tiny user pools)
    return now - a.data.joinedAt > 8000 && now - b.data.joinedAt > 8000;
  }
  return true;
}

function startRoom(a: S, b: S) {
  const roomId = randomUUID();
  rooms.set(roomId, [a.id, b.id]);
  for (const s of [a, b]) {
    s.join(roomId);
    s.data.roomId = roomId;
    s.data.state = "matched";
  }
  a.emit("match:found", {
    roomId,
    peerDisplayName: b.data.displayName,
    polite: true,
  });
  b.emit("match:found", {
    roomId,
    peerDisplayName: a.data.displayName,
    polite: false,
  });
}

function pairAll() {
  for (let i = 0; i < queue.length; i++) {
    const a = sock(queue[i]);
    if (!a || a.data.state !== "searching") {
      queue.splice(i--, 1);
      continue;
    }
    for (let j = i + 1; j < queue.length; j++) {
      const b = sock(queue[j]);
      if (!b || b.data.state !== "searching") {
        queue.splice(j--, 1);
        continue;
      }
      if (compatible(a, b)) {
        queue.splice(j, 1);
        queue.splice(i--, 1);
        startRoom(a, b);
        break;
      }
    }
  }
}
setInterval(pairAll, 3000);
setInterval(() => io.emit("presence:online", io.engine.clientsCount), 5000);

function dequeue(id: string) {
  const i = queue.indexOf(id);
  if (i >= 0) queue.splice(i, 1);
}

function endRoom(
  roomId: string,
  reason: "skipped" | "peer_left" | "reported" | "blocked",
  initiatorId: string
) {
  const pair = rooms.get(roomId);
  if (!pair) return;
  rooms.delete(roomId);
  const [x, y] = pair.map(sock);
  for (const [me, other] of [
    [x, y],
    [y, x],
  ] as const) {
    if (!me) continue;
    me.leave(roomId);
    me.data.roomId = null;
    me.data.state = "idle";
    if (other) me.data.recent = [...me.data.recent, other.data.userId].slice(-3);
    if (me.id !== initiatorId) me.emit("match:ended", { roomId, reason });
  }
}

io.on("connection", (socket: S) => {
  const { userId } = socket.data;
  const old = userSocket.get(userId);
  if (old && old !== socket.id) {
    const o = sock(old);
    o?.emit("error:notice", {
      code: "SESSION_REPLACED",
      message: "Opened in another tab.",
    });
    o?.disconnect(true);
  }
  userSocket.set(userId, socket.id);
  socket.emit("presence:online", io.engine.clientsCount);

  socket.on("match:find", () => {
    if (!throttle(socket, "find", 1200) || socket.data.state !== "idle") return;
    socket.data.state = "searching";
    socket.data.joinedAt = Date.now();
    queue.push(socket.id);
    socket.emit("match:searching");
    pairAll();
  });
  socket.on("match:cancel", () => {
    if (socket.data.state === "searching") {
      dequeue(socket.id);
      socket.data.state = "idle";
    }
  });
  socket.on("match:skip", () => {
    if (!throttle(socket, "skip", 1200)) return;
    if (socket.data.roomId) endRoom(socket.data.roomId, "skipped", socket.id);
  });
  socket.on("webrtc:signal", (raw) => {
    const p = signalSchema.safeParse(raw);
    if (p.success && p.data.roomId === socket.data.roomId)
      socket.to(p.data.roomId).emit("webrtc:signal", p.data);
  });
  socket.on("chat:message", (raw) => {
    const p = chatSchema.safeParse(raw);
    if (
      !p.success ||
      p.data.roomId !== socket.data.roomId ||
      !throttle(socket, "chat", 600)
    )
      return;
    socket.to(p.data.roomId).emit("chat:message", p.data);
  });

  const peerOf = () => {
    const pair = socket.data.roomId ? rooms.get(socket.data.roomId) : undefined;
    const pid = pair?.find((id) => id !== socket.id);
    return pid ? sock(pid) : undefined;
  };
  socket.on("user:report", async (raw) => {
    const p = reportSchema.safeParse(raw);
    const peer = peerOf();
    if (!p.success || !peer || p.data.roomId !== socket.data.roomId) return;
    await db.from("moderation_reports").insert({
      reporter_id: userId,
      reported_id: peer.data.userId,
      room_id: p.data.roomId,
      reason: p.data.reason,
      details: p.data.details,
    });
    endRoom(p.data.roomId, "reported", socket.id);
  });
  socket.on("user:block", async () => {
    const peer = peerOf();
    if (!peer || !socket.data.roomId) return;
    await db
      .from("user_blocks")
      .upsert({ blocker_id: userId, blocked_id: peer.data.userId });
    socket.data.blocked.add(peer.data.userId);
    endRoom(socket.data.roomId, "blocked", socket.id);
  });

  socket.on("disconnect", () => {
    dequeue(socket.id);
    if (userSocket.get(userId) === socket.id) userSocket.delete(userId);
    if (socket.data.roomId) endRoom(socket.data.roomId, "peer_left", socket.id);
  });
});

httpServer.listen(PORT, () => console.log(`signaling server on :${PORT}`));

process.on("SIGTERM", () => {
  io.emit("error:notice", {
    code: "SERVER_RESTART",
    message: "Server restarting. Reconnecting…",
  });
  io.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
});
