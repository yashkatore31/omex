import { z } from "zod";

export type MatchState = "idle" | "searching" | "matched";
export const REPORT_REASONS = ["nudity", "harassment", "spam", "underage", "other"] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

export const signalSchema = z.object({
  roomId: z.string().uuid(),
  description: z.object({ type: z.enum(["offer", "answer", "pranswer", "rollback"]), sdp: z.string().max(20000).optional() }).optional(),
  candidate: z.object({
    candidate: z.string().max(2000),
    sdpMid: z.string().nullish(),
    sdpMLineIndex: z.number().nullish(),
    usernameFragment: z.string().nullish(),
  }).optional(),
});
export const chatSchema = z.object({
  roomId: z.string().uuid(), id: z.string().max(64),
  text: z.string().min(1).max(500), sentAt: z.number(),
});
export const reportSchema = z.object({
  roomId: z.string().uuid(), reason: z.enum(REPORT_REASONS), details: z.string().max(500).optional(),
});

export type WebRTCSignalPayload = z.infer<typeof signalSchema>;
export type ChatMessagePayload = z.infer<typeof chatSchema>;
export type ReportPayload = z.infer<typeof reportSchema>;

export interface MatchFoundPayload { roomId: string; peerDisplayName: string; polite: boolean }

export interface ClientToServerEvents {
  "match:find": () => void;
  "match:cancel": () => void;
  "match:skip": () => void;
  "webrtc:signal": (p: WebRTCSignalPayload) => void;
  "chat:message": (p: ChatMessagePayload) => void;
  "user:report": (p: ReportPayload) => void;
  "user:block": () => void;
}
export interface ServerToClientEvents {
  "presence:online": (count: number) => void;
  "match:searching": () => void;
  "match:found": (p: MatchFoundPayload) => void;
  "match:ended": (p: { roomId: string; reason: "skipped" | "peer_left" | "reported" | "blocked" }) => void;
  "webrtc:signal": (p: WebRTCSignalPayload) => void;
  "chat:message": (p: ChatMessagePayload) => void;
  "error:notice": (p: { code: string; message: string }) => void;
}
