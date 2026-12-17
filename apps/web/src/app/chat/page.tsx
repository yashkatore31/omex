"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { io, type Socket } from "socket.io-client";
import { REPORT_REASONS, type ClientToServerEvents, type MatchFoundPayload, type ReportReason, type ServerToClientEvents, type WebRTCSignalPayload } from "@repo/shared";
import { createClient } from "@/lib/supabase/client";

type Sock = Socket<ServerToClientEvents, ClientToServerEvents>;
type Status = "idle" | "searching" | "matched";
const SIGNALING = process.env.NEXT_PUBLIC_SIGNALING_URL!;

export default function Chat() {
  const router = useRouter();
  const socketRef = useRef<Sock | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const dcRef = useRef<RTCDataChannel | null>(null);
  const localRef = useRef<MediaStream | null>(null);
  const iceRef = useRef<RTCIceServer[]>([{ urls: "stun:stun.cloudflare.com:3478" }]);
  const roomRef = useRef<string | null>(null);
  const neg = useRef({ making: false, ignore: false, polite: false });
  const localVideo = useRef<HTMLVideoElement>(null);
  const remoteVideo = useRef<HTMLVideoElement>(null);

  const [status, setStatus] = useState<Status>("idle");
  const [peer, setPeer] = useState("");
  const [online, setOnline] = useState(0);
  const [notice, setNotice] = useState("");
  const [waking, setWaking] = useState(true);
  const [msgs, setMsgs] = useState<{ me: boolean; text: string }[]>([]);
  const [text, setText] = useState("");
  const [muted, setMuted] = useState(false);
  const [camOff, setCamOff] = useState(false);
  const [reason, setReason] = useState<ReportReason>("harassment");

  const teardown = useCallback(() => {
    dcRef.current?.close(); pcRef.current?.close();
    dcRef.current = null; pcRef.current = null; roomRef.current = null;
    if (remoteVideo.current) remoteVideo.current.srcObject = null;
    setMsgs([]); setPeer("");
  }, []);

  const startCall = useCallback((m: MatchFoundPayload) => {
    const socket = socketRef.current!, local = localRef.current!;
    teardown();
    const pc = new RTCPeerConnection({ iceServers: iceRef.current });
    pcRef.current = pc; roomRef.current = m.roomId;
    neg.current = { making: false, ignore: false, polite: m.polite };
    setPeer(m.peerDisplayName); setStatus("matched");

    local.getTracks().forEach((t) => pc.addTrack(t, local));
    pc.ontrack = (e) => { if (remoteVideo.current) remoteVideo.current.srcObject = e.streams[0]; };
    pc.onicecandidate = (e) => { if (e.candidate) socket.emit("webrtc:signal", { roomId: m.roomId, candidate: e.candidate.toJSON() as WebRTCSignalPayload["candidate"] }); };
    pc.onnegotiationneeded = async () => {
      try {
        neg.current.making = true;
        await pc.setLocalDescription();
        socket.emit("webrtc:signal", { roomId: m.roomId, description: pc.localDescription!.toJSON() as WebRTCSignalPayload["description"] });
      } finally { neg.current.making = false; }
    };
    pc.onconnectionstatechange = () => { if (pc.connectionState === "failed") pc.restartIce(); };

    const bind = (ch: RTCDataChannel) => { dcRef.current = ch; ch.onmessage = (e) => setMsgs((x) => [...x, { me: false, text: String(e.data) }]); };
    if (m.polite) pc.ondatachannel = (e) => bind(e.channel); else bind(pc.createDataChannel("chat"));
  }, [teardown]);

  const onSignal = useCallback(async ({ description, candidate }: WebRTCSignalPayload) => {
    const pc = pcRef.current, socket = socketRef.current, n = neg.current;
    if (!pc || !socket || !roomRef.current) return;
    try {
      if (description) {
        const collision = description.type === "offer" && (n.making || pc.signalingState !== "stable");
        n.ignore = !n.polite && collision;
        if (n.ignore) return;
        await pc.setRemoteDescription(description as RTCSessionDescriptionInit);
        if (description.type === "offer") {
          await pc.setLocalDescription();
          socket.emit("webrtc:signal", { roomId: roomRef.current, description: pc.localDescription!.toJSON() as WebRTCSignalPayload["description"] });
        }
      } else if (candidate) {
        try { await pc.addIceCandidate(candidate as RTCIceCandidateInit); } catch (e) { if (!n.ignore) throw e; }
      }
    } catch (e) { console.error(e); }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const slow = setTimeout(() => setWaking(true), 3000);
    (async () => {
      const { data } = await createClient().auth.getSession();
      const token = data.session?.access_token;
      if (!token) return router.push("/login");
      try {
        localRef.current = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 24, max: 30 } }, audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
        if (localVideo.current) localVideo.current.srcObject = localRef.current;
      } catch { return setNotice("Camera and microphone access is required. Allow it in your browser and reload."); }
      try {
        const r = await fetch(`${SIGNALING}/api/ice-servers`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
        if (r.ok) iceRef.current = (await r.json()).iceServers;
      } catch { /* falls back to STUN */ }
      if (cancelled) return;

      const socket: Sock = io(SIGNALING, { auth: { token } });
      socketRef.current = socket;
      socket.on("connect", () => { clearTimeout(slow); setWaking(false); setNotice(""); });
      socket.on("connect_error", (e) => { if (e.message === "USER_BANNED") router.push("/banned"); else setWaking(true); });
      socket.on("disconnect", () => { teardown(); setStatus("idle"); setWaking(true); });
      socket.on("presence:online", setOnline);
      socket.on("match:searching", () => setStatus("searching"));
      socket.on("match:found", startCall);
      socket.on("webrtc:signal", onSignal);
      socket.on("chat:message", (m) => setMsgs((x) => [...x, { me: false, text: m.text }]));
      socket.on("match:ended", ({ reason }) => { teardown(); setStatus("idle"); setNotice(reason === "peer_left" ? "Your partner left." : "Chat ended."); });
      socket.on("error:notice", (n) => setNotice(n.message));
    })();
    return () => { cancelled = true; clearTimeout(slow); teardown(); socketRef.current?.disconnect(); localRef.current?.getTracks().forEach((t) => t.stop()); };
  }, [router, startCall, onSignal, teardown]);

  const find = () => { setNotice(""); socketRef.current?.emit("match:find"); };
  const stop = () => { socketRef.current?.emit("match:cancel"); setStatus("idle"); };
  const skip = () => { socketRef.current?.emit("match:skip"); teardown(); setStatus("idle"); setTimeout(find, 1300); };
  const send = (e: React.FormEvent) => {
    e.preventDefault();
    const t = text.trim(); if (!t || !roomRef.current) return;
    if (dcRef.current?.readyState === "open") dcRef.current.send(t);
    else socketRef.current?.emit("chat:message", { roomId: roomRef.current, id: crypto.randomUUID(), text: t, sentAt: Date.now() });
    setMsgs((x) => [...x, { me: true, text: t }]); setText("");
  };
  const toggle = (kind: "audio" | "video") => {
    const tracks = kind === "audio" ? localRef.current?.getAudioTracks() : localRef.current?.getVideoTracks();
    tracks?.forEach((t) => (t.enabled = !t.enabled));
    if (kind === "audio") setMuted((v) => !v); else setCamOff((v) => !v);
  };
  const report = () => { if (roomRef.current) socketRef.current?.emit("user:report", { roomId: roomRef.current, reason }); };
  const block = () => socketRef.current?.emit("user:block");

  return (
    <main className="room">
      <div className="bar"><span>{peer ? `Talking with ${peer}` : "Hello Stranger"}</span><span>{online} online</span></div>
      {waking && <div className="banner" role="status">Connecting to the server. The first connection can take up to a minute.</div>}
      <div className="stage">
        <div className="tiles">
          <video ref={remoteVideo} className="tile" autoPlay playsInline />
          <video ref={localVideo} className="self" autoPlay playsInline muted />
          <div className="status">{status === "searching" ? "Looking for someone…" : status === "idle" ? (notice || "Press Start to meet someone.") : ""}</div>
        </div>
        <aside className="chat">
          <div className="msgs" aria-live="polite">{msgs.map((m, i) => <div key={i} className={`msg${m.me ? " me" : ""}`}>{m.text}</div>)}</div>
          <form onSubmit={send}><input value={text} onChange={(e) => setText(e.target.value)} maxLength={500} placeholder="Type a message" aria-label="Message" disabled={status !== "matched"} /><button className="btn" disabled={status !== "matched"}>Send</button></form>
        </aside>
      </div>
      <div className="controls">
        {status === "idle" && <button className="btn" onClick={find} disabled={waking}>Start</button>}
        {status === "searching" && <button className="btn alt" onClick={stop}>Cancel</button>}
        {status === "matched" && <>
          <button className="btn" onClick={skip}>Next</button>
          <button className="btn alt" onClick={() => toggle("audio")}>{muted ? "Unmute" : "Mute"}</button>
          <button className="btn alt" onClick={() => toggle("video")}>{camOff ? "Camera on" : "Camera off"}</button>
          <select value={reason} onChange={(e) => setReason(e.target.value as ReportReason)} aria-label="Report reason">{REPORT_REASONS.map((r) => <option key={r}>{r}</option>)}</select>
          <button className="btn warn" onClick={report}>Report</button>
          <button className="btn alt" onClick={block}>Block</button>
        </>}
      </div>
    </main>
  );
}
